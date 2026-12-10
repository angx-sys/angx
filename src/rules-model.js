// The rules model (Task 12, step 12.2; D132, D133, D134; rewritten in step 15.2, D161 (1) and D166). A pure function
// over plain in-memory facts: no files, no network, no Hypercore, no entry format. It answers which nodes sit in
// which hall, which lines stand, which base a reader reaches and in how many steps, whether a witness counts, and
// whether an act (a signal, a proposal, an acceptance, a withdrawal, a cut) was valid when it was made. Later steps
// may build any trust indicator only from these answers (D38, Safety 6); this file itself shows nothing to anyone.
//
// ORDER (D166 (1)). There is no global sequence. A fact has a log, derived from its kind: signal -> node:<witness>;
// home -> node:<node>; proposal and accept -> partners:<receiving base>; withdraw and cut -> partners:<`at`, or the
// base of the signer>; added, removed, retired -> collection:<base>. Inside one log the order is the order of `seq`
// (the log's numbers). Across logs one fact is before another only if it is cited: `after` (a list of seqs) and the
// fields that name entries (`real`, `entry`, `of`, `cite_entries`, `own`, `hall_entry`, `accept`, `proposal`,
// `proposer_real`, `evidence`), and the first `collection_length` entries of the base's own collection log. `seq` is
// otherwise only a name. Facts with no log (steward, node, base, checkin, copy, receipt, learning, built-from) have no
// moment: a visit counts while the base holds it (D133 (1)), a receipt and a check-in are carried by the entry that
// uses them. Every
// judgment uses only the facts before it (its past), so the answers do not change under any reordering that keeps
// each log's order and the citations. No date and no clock is ever read.
//
// The facts, each with a whole unique `seq` and a `kind`:
//   steward {id}                   node {id, steward}                 base {id}
//   checkin {session, node, base}  the same session id at the same base is "at the same moment" (A1, A2, Q13)
//   copy {node, base, session}     the steward of `node` left a copy of its log in the room of `base`, in person (A3)
//   receipt {id, base, session, witness, observed}   the base's "these two nodes were connected to me" (B1)
//   signal {witness, observed, observedKind: 'node'|'base', word: 'real'|'not-real'|'taken-back', receipt?, stamp?,
//          hall_entry?}
//   (D195: `stamp` is the check-in session at the base that stamped the word, made while the witness was connected; a
//   "not real" and a "real" about a base need one, a "real" about a node needs a receipt; a stamp is never a copy)
//   proposal {by, from, to, session, cites: [node, node], cite_entries?, own?, proposer_real, replaces?}
//   (D190: `replaces` is the seq of the acceptance of the earlier line between the same two bases
//   that this proposal remakes)
//   accept {proposal, by, session, copy_assumed?}
//   (D196 decision 4 (B): `copy_assumed` is set on an acceptance read from an entry, whose slip proves a visit only; it
//   gives the accepter no place and no hall seat, and without it the accepter needs a real copy in the proposer's base)
//   (D168: `proposer_real` is the seq of the proposer's own "real" on one of the two cited nodes)
//   withdraw {accept, by, session, reason?}
//   cut {by, session, between: [base, base], reason, evidence: [seq, seq], reach?}
//   (D195 (5): a cut names the session in which its cutter was checked in at his own home base)
//   (D167: `reach` is the seq of one accepted line that gives the second witness's circle its reach)
//   added {base, node, real: [seq, seq], partners_length}   removed {base, node, of}   retired {base, partners_length}
//   home {node, base, entry}      learning {node, cites}  and  built-from {node, from}       (B5, B6: no weight)
//   accept, withdraw and cut may carry `collection_length`: how many entries the base's own collection log held
//   (D166 K8); no word means none.
// D139: at a base with partners one counting "real" comes from a peer of that base (a node that named that base as
// its home and sits in its hall now) with that base's receipt, written after its `home` entry (D166 OD5); a witness's
// "real" is kept per stamping base and a "not real" or taking back cancels them all; any of the four signers of a line
// (D214 (8)) may withdraw it. Hall membership is never input: the model derives it. Home halls are the node's first
// `home` entry (D132 C3 is replaced).

const KINDS = new Set([
  'steward', 'node', 'base', 'checkin', 'copy', 'receipt', 'signal', 'proposal', 'accept', 'withdraw', 'cut',
  'learning', 'built-from', 'added', 'removed', 'home', 'retired',
]);
const WORDS = new Set(['real', 'not-real', 'taken-back']);
const MAX_REASON = 120; // D3: a withdrawal's reason, in characters

const OK = Object.freeze({ ok: true, failed: Object.freeze([]) });
const verdict = (failed) => (failed.length === 0 ? OK : { ok: false, failed: [...new Set(failed)].sort() });
const key2 = (a, b) => `${a}\u0000${b}`;
const latestKey = (witness, observed, kind) => `${witness}\u0000${observed}\u0000${kind}`;
const samePair = (a, b, x, y) => (a === x && b === y) || (a === y && b === x);

function validate(input) {
  if (!Array.isArray(input)) throw new TypeError('buildModel needs a list of facts');
  const seen = new Set();
  for (const fact of input) {
    if (fact === null || typeof fact !== 'object') throw new TypeError('every fact must be an object');
    if (!Number.isInteger(fact.seq) || fact.seq < 1) {
      throw new TypeError('every fact needs a whole sequence number of 1 or more');
    }
    if (seen.has(fact.seq)) throw new TypeError(`two facts share the sequence number ${fact.seq}`);
    seen.add(fact.seq);
    if (!KINDS.has(fact.kind)) throw new TypeError(`unknown kind of fact: ${String(fact.kind)}`);
    if (fact.kind === 'signal' && !WORDS.has(fact.word)) {
      throw new TypeError(`unknown word in a signal: ${String(fact.word)}`);
    }
  }
}

// ---------- the state of a set of facts ----------

const emptyState = () => ({
  halls: new Map(), // base -> Set of nodes
  lines: [], // standing lines: {seq, a, b, to, cites, citeEntries}
  adj: new Map(), // base -> Set of bases, over the standing lines
});

// Steps from the nearest of `sources` along the standing lines; a source itself is 0 steps. Each base is counted once.
function reachFrom(state, sources) {
  const steps = new Map();
  let frontier = [];
  for (const source of sources) {
    if (!steps.has(source)) {
      steps.set(source, 0);
      frontier.push(source);
    }
  }
  while (frontier.length > 0) {
    const next = [];
    for (const base of frontier) {
      for (const other of state.adj.get(base) ?? []) {
        if (!steps.has(other)) {
          steps.set(other, steps.get(base) + 1);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return steps;
}

const sits = (state, node, base) => state.halls.get(base)?.has(node) === true;
const partnerless = (state, base) => (state.adj.get(base)?.size ?? 0) === 0;
const standing = (state, a, b) => state.lines.some((line) => samePair(line.a, line.b, a, b));

// ---------- what a set of facts holds ----------

function emptyPrefix(judged, cutEnds) {
  return {
    judged, // seq -> verdict, for every fact judged so far (a fact's verdict depends on its own past only)
    cutEnds, // cut seq -> the accept seqs that cut ended (the lines standing in its past)
    bases: new Set(),
    stewardOf: new Map(), // node -> steward
    sessions: new Map(), // id -> {base, nodes: Set}
    copies: [], // valid copies {seq, node, base}
    receiptFacts: [], // every receipt fact, valid or not
    receipts: new Map(), // key2(base, id) -> receipt fact: valid ones
    receiptsById: new Map(), // id -> every valid receipt fact with that id, one per base
    receiptOf: new Map(), // seq of a valid "real" -> the receipt it rests on
    signals: [], // every signal fact, in order
    signalBySeq: new Map(),
    latest: new Map(), // latestKey(witness, observed, kind) -> the latest valid signal (by the witness's own log order)
    // latestKey(witness, observed, 'node') -> Map(stamping base -> the latest valid "real" there) in force (D139 (6))
    reals: new Map(),
    proposals: new Map(), // seq -> proposal fact judged ok
    accepts: [], // accept facts judged ok
    withdrawn: new Set(), // accept seqs withdrawn by a valid withdrawal
    cuts: [], // cut facts judged ok
    partners: new Map(), // base -> the entries (accept, withdraw, cut) of its partner log, in order, valid or not
    collection: new Map(), // base -> the entries (added, removed, retired) of its collection log, in order
    collIndex: new Map(), // seq -> the entry's place in its collection log
    addedBySeq: new Map(),
    addedByNodeBase: new Map(), // key2(node, base) -> added entries
    removedOf: new Set(), // seqs of added entries that a `removed` took out
    removedAt: new Map(), // seq of an added entry -> the place in the collection log of the `removed` that took it out
    homes: new Map(), // node -> its first home fact
    retired: new Map(), // base -> {fact, idx}
    consentRequired: new Set(), // nodes whose register entry says consent-required (D171 K11)
  };
}

function receiptValid(prefix, receipt, witness, observed) {
  if (!receipt) return false;
  const session = prefix.sessions.get(receipt.session);
  return (
    session !== undefined &&
    session.base === receipt.base &&
    receipt.witness === witness &&
    receipt.observed === observed &&
    witness !== observed &&
    session.nodes.has(witness) &&
    session.nodes.has(observed)
  );
}

// The receipt a "real" rests on: among the valid receipts with its id (one per base), the one valid for its witness
// and node. More than one valid candidate is ambiguous and counts as none (D136).
function receiptFor(prefix, signal) {
  const found = (prefix.receiptsById.get(signal.receipt) ?? []).filter((receipt) => {
    return receiptValid(prefix, receipt, signal.witness, signal.observed);
  });
  return found.length === 1 ? found[0] : undefined;
}

// D136 (S6): a node with no steward fact is its own steward, so unknown nodes are never taken for one steward
const stewardOfNode = (prefix, node) => prefix.stewardOf.get(node) ?? node;

// A3, A4: the bases where a steward left a copy in person, or witnessed (which leaves the witness's log in that room).
function placesOf(prefix, steward) {
  const places = new Set();
  for (const copy of prefix.copies) {
    if (stewardOfNode(prefix, copy.node) === steward) places.add(copy.base);
  }
  for (const receipt of prefix.receipts.values()) {
    if (stewardOfNode(prefix, receipt.witness) !== steward) continue;
    if (receiptValid(prefix, receipt, receipt.witness, receipt.observed)) places.add(receipt.base);
  }
  // D195 (1): a stamp is a visit, not a copy. A "not real" makes no place by itself; posting asks to leave a copy, and
  // the place comes from that copy (the `copy` fact above), which stays when the word is taken back.
  return places;
}

// D166 OD9, OD10, D195 (1): a "not-real" about a node counts as a warning or as evidence only if its
// `hall_entry` is the observed node's `added` entry in the base that stamped it (the stamp's base is that hall's
// base). Without one, or with a false one, it is still his own word and cancels his own "real".
function hallCited(prefix, signal) {
  if (signal.observedKind === 'base') return true; // no hall entry is needed for the identity of a base
  if (signal.hall_entry === undefined) return false;
  const added = prefix.addedBySeq.get(signal.hall_entry);
  const session = prefix.sessions.get(signal.stamp);
  return added !== undefined && session !== undefined && added.node === signal.observed && added.base === session.base;
}

// the node's first `home` entry counts (D165 (3), D166 (3)); it names a base and cites that node's `added` entry there
function homeOf(prefix, node) {
  const home = prefix.homes.get(node);
  if (!home) return null;
  const added = prefix.addedBySeq.get(home.entry);
  if (!added || added.node !== node || added.base !== home.base) return null;
  return { base: home.base, entry: home.entry, seq: home.seq };
}

// the number of lines a base's own partner log shows standing among its first `length` entries (D166 K5; joined has
// no effect)
function linesAt(prefix, base, length, addedIdx) {
  const lines = new Set();
  for (const entry of (prefix.partners.get(base) ?? []).slice(0, length)) {
    if (!prefix.judged.get(entry.seq)?.ok) continue;
    if (entry.kind === 'accept' && !afterRetirement(prefix, base, entry)) {
      // a line whose cited entry the collection log had already removed before this entry ended by fact (D166 K10)
      const cited = prefix.proposals.get(entry.proposal)?.cite_entries;
      const gone = Array.isArray(cited) && cited.some((e) => (prefix.removedAt.get(e) ?? Infinity) < addedIdx);
      if (!gone) lines.add(entry.seq);
    }
    else if (entry.kind === 'withdraw') lines.delete(entry.accept);
    else if (entry.kind === 'cut') for (const seq of prefix.cutEnds.get(entry.seq) ?? []) lines.delete(seq);
  }
  return lines.size;
}

// ---------- judging an act against its own past ----------

// D1, D2: a node acts for a base only if that base is its home hall (D166 (3)) and it sits in that hall; for the
// base's own peer, the base's declared collection word also shows its entry not yet removed (D166 K8).
function homeProblem(prefix, state, node, base) {
  const home = homeOf(prefix, node);
  if (!home || home.base !== base) return 'home-not-base';
  if (!sits(state, node, base) || removedNow(prefix, node, base)) return 'not-sitting-in-home-hall';
  return null;
}

// the node's latest `added` entry at the base was taken out by a `removed` (a node that came back has a newer entry)
function removedNow(prefix, node, base) {
  const entries = prefix.addedByNodeBase.get(key2(node, base)) ?? [];
  const latest = entries[entries.length - 1];
  return latest === undefined || prefix.removedOf.has(latest.seq);
}

const checkedInAt = (prefix, sessionId, base, node) => {
  const session = prefix.sessions.get(sessionId);
  return session !== undefined && session.base === base && session.nodes.has(node);
};

function judgeSignal(fact, prefix, failed) {
  if (fact.word === 'taken-back') return; // B4: taking back your own yes needs no presence
  if (fact.word === 'real' && fact.observedKind === 'node') {
    if (fact.receipt === undefined) failed.push('no-receipt');
    else if (receiptFor(prefix, fact) === undefined) failed.push('receipt-invalid');
    return;
  }
  // "not real", and a word about a base (D195 (1), (3)): the writer's own stamp, made while he was connected to a
  // base. The stamp's node is the writer (he is checked in in that session); for a word about a base the stamp's
  // base is that base. D166 OD9, OD10: whether the node sits in the stamping base's hall is shown by `hall_entry`;
  // without it, or with a false one, the word is still his own and cancels his "real", but it is neither a warning
  // nor cut evidence (see hallCited).
  // D136 (S3): never about a node of the witness's own steward
  if (fact.observedKind === 'node' && stewardOfNode(prefix, fact.observed) === stewardOfNode(prefix, fact.witness)) {
    failed.push('own-node');
  }
  const session = fact.stamp === undefined || fact.stamp === null ? undefined : prefix.sessions.get(fact.stamp);
  if (fact.stamp === undefined || fact.stamp === null) failed.push('no-stamp');
  else if (!session || !session.nodes.has(fact.witness)) failed.push('stamp-invalid');
  else if (fact.observedKind === 'base' && fact.observed !== session.base) failed.push('stamp-invalid');
}

// D213 (1), S9 of D206: two peers per side. The second peer of a proposal is a peer of the proposer's home base, the
// second peer of an acceptance a peer of the receiving base; each signed in person, checked in at that base, in a
// session of their own (the acceptance's second need not face the proposer). Two different nodes count as two
// peers; the guard against one seed signing twice is the client's, not the model's (D206 owner answer 2).
function judgeSecond(fact, prefix, state, failed, base) {
  const second = fact.second;
  if (!second || typeof second.by !== 'string') {
    failed.push('second-peer-missing');
    return;
  }
  if (second.by === fact.by) failed.push('second-same-node');
  const problem = homeProblem(prefix, state, second.by, base);
  if (problem) failed.push(`second-${problem}`);
  if (!checkedInAt(prefix, second.session, base, second.by)) failed.push('second-not-checked-in');
}

function judgeProposal(fact, prefix, state, failed) {
  if (fact.from === fact.to) failed.push('same-base');
  judgeSecond(fact, prefix, state, failed, fact.from);
  if (standing(state, fact.from, fact.to)) failed.push('line-exists'); // D136 (F1): within what this proposal can see
  // D130 (b), C2, D134 (14): the proposer's own base has two nodes in its hall, shown by two cited `added` entries of
  // two different nodes of that base (D166 K7)
  const own = (Array.isArray(fact.own) ? fact.own : []).map((seq) => prefix.addedBySeq.get(seq));
  const ownOk = own.length === 2 && own.every((a) => a && a.base === fact.from) && own[0].node !== own[1].node;
  if (!ownOk) failed.push('own-hall-too-small');
  const problem = homeProblem(prefix, state, fact.by, fact.from);
  if (problem) failed.push(problem);
  if (!checkedInAt(prefix, fact.session, fact.to, fact.by)) failed.push('not-checked-in');
  if (!placesOf(prefix, stewardOfNode(prefix, fact.by)).has(fact.to)) failed.push('no-copy');
  const cites = Array.isArray(fact.cites) ? fact.cites : [];
  if (cites.length !== 2 || cites[0] === cites[1]) failed.push('cites-not-two');
  else if (!cites.every((node) => sits(state, node, fact.to))) failed.push('cited-not-in-hall');
  // D136 (S2): a cited entry is never a node of the proposer's own steward
  if (cites.some((node) => stewardOfNode(prefix, node) === stewardOfNode(prefix, fact.by))) {
    failed.push('cites-own-node');
  }
  // D168 (2): the proposer has said "real" on one of the two cited nodes: his own valid "real", cited by the proposal,
  // judged in the proposal's own past (a later taking back is not in it, OD3 A); a "real" about a base is no hall entry
  const real = prefix.signalBySeq.get(fact.proposer_real);
  // "still his latest word": no later valid "not real" or taking back of his on that node is in the proposal's past
  const replaced = real !== undefined && prefix.signals.some((o) => {
    return o.witness === real.witness && o.observed === real.observed && o.seq > real.seq && o.word !== 'real'
      && prefix.judged.get(o.seq)?.ok === true;
  });
  const realOk = real !== undefined && real.witness === fact.by && real.word === 'real' && real.observedKind === 'node'
    && prefix.judged.get(real.seq)?.ok === true && cites.includes(real.observed) && !replaced;
  if (!realOk) failed.push('proposer-no-real');
  // D190 (OWNER DECISION 31b, A2): a proposal that remakes a line names the acceptance of the earlier
  // line, so it is a proposal of its own. A line that still stands is refused above (line-exists);
  // the first proposal of a pair names none, and a proposal that names none is judged as before
  // (entries of older builds have none).
  if (fact.replaces !== undefined) {
    const pairAccepts = prefix.accepts.filter((a) => {
      const p = prefix.proposals.get(a.proposal);
      return p !== undefined && samePair(p.from, p.to, fact.from, fact.to);
    });
    if (!pairAccepts.some((a) => a.seq === fact.replaces)) failed.push('replaces-not-a-line');
    else if (pairAccepts.at(-1).seq !== fact.replaces) failed.push('replaces-not-newest');
  }
}

function judgeAccept(fact, prefix, state, failed) {
  const proposal = prefix.proposals.get(fact.proposal);
  if (!proposal) {
    failed.push('no-proposal');
    return;
  }
  // one proposal, one acceptance (D135): whatever happened to the line since, a re-made line needs a new proposal
  if (prefix.accepts.some((a) => a.proposal === fact.proposal)) failed.push('already-accepted');
  else if (standing(state, proposal.from, proposal.to)) failed.push('line-exists'); // D136 (F1), in its own past
  // D136 (S1): the proposer and the accepter are different stewards
  if (stewardOfNode(prefix, fact.by) === stewardOfNode(prefix, proposal.by)) failed.push('same-steward');
  const problem = homeProblem(prefix, state, fact.by, proposal.to);
  if (problem) failed.push(problem);
  judgeSecond(fact, prefix, state, failed, proposal.to);
  if (!checkedInAt(prefix, fact.session, proposal.to, fact.by)) failed.push('not-checked-in');
  if (!checkedInAt(prefix, fact.session, proposal.to, proposal.by)) failed.push('proposer-not-present');
  // D196 decision 4 (B), D165: an acceptance read from a signed entry carries a slip, which proves a visit and no copy;
  // the copy is assumed (`copy_assumed`), because only the accepter's own client can check it (before it signs), and
  // gives no place. A fact without the word needs the real copy.
  if (fact.copy_assumed !== true && !placesOf(prefix, stewardOfNode(prefix, fact.by)).has(proposal.from)) {
    failed.push('no-copy-in-proposer-base');
  }
  // D163 (3), D166 (5): an acceptance at or above the retired base's declared length counts for nothing
  const retired = prefix.retired.get(proposal.to);
  const logged = prefix.partners.get(proposal.to)?.length ?? 0;
  if (retired && logged >= retired.fact.partners_length) failed.push('after-retirement');
}

function judgeWithdraw(fact, prefix, failed) {
  const accept = prefix.accepts.find((a) => a.seq === fact.accept);
  if (!accept) {
    failed.push('no-acceptance');
    return;
  }
  // D139 (10), D214 (8): any of the four who signed withdraws, each checked in at their own home base: the proposer
  // and the proposal's second peer at the proposing base, the accepter and the acceptance's second peer at the
  // receiving base ("your own yes can always be taken back"). Retirement does not stop a withdrawal (D163 (3)).
  const proposal = prefix.proposals.get(accept.proposal);
  const proposalSigners = [proposal.by, proposal.second?.by];
  const acceptSigners = [accept.by, accept.second?.by];
  const home = acceptSigners.includes(fact.by) ? proposal.to : proposalSigners.includes(fact.by) ? proposal.from : null;
  if (home === null) {
    failed.push('not-the-signer');
  } else if (!checkedInAt(prefix, fact.session, home, fact.by)) {
    failed.push('not-checked-in');
  }
  const reason = fact.reason;
  if (reason !== undefined && (typeof reason !== 'string' || Array.from(reason).length > MAX_REASON)) {
    failed.push('reason-too-long');
  }
}

// D4, D195 (5): a signed reason, two stamped "not real" from two circles, the cutting peer one of the two
// witnesses, the cutter checked in at his own home base.
function judgeCut(fact, prefix, state, failed) {
  const [a, b] = Array.isArray(fact.between) ? fact.between : [];
  if (!standing(state, a, b)) failed.push('no-line');
  if (typeof fact.reason !== 'string' || fact.reason.trim() === '') failed.push('reason-missing');
  const ids = Array.isArray(fact.evidence) ? fact.evidence : [];
  const signals = ids.map((seq) => prefix.signalBySeq.get(seq));
  if (ids.length !== 2 || ids[0] === ids[1] || signals.some((s) => s === undefined)) {
    failed.push('evidence-not-two');
    return;
  }
  // D166 OD9: a "not-real" about a node is evidence only with a true `hall_entry`
  const usable = signals.every((s) => {
    const latest = prefix.latest.get(latestKey(s.witness, s.observed, s.observedKind));
    return s.word === 'not-real' && prefix.judged.get(s.seq)?.ok && latest === s && hallCited(prefix, s);
  });
  if (!usable) failed.push('evidence-not-valid');
  const home = homeOf(prefix, fact.by); // a peer of one of the two bases, sitting in that hall
  const peerOfLine = home && (home.base === a || home.base === b);
  if (!peerOfLine || !sits(state, fact.by, home.base) || removedNow(prefix, fact.by, home.base)) {
    failed.push('cutter-not-a-peer');
  }
  // D195 (5): a cut is signed while the cutter is checked in at his own home base, like a withdrawal (D139 (10))
  if (!home || !checkedInAt(prefix, fact.session, home.base, fact.by)) failed.push('not-checked-in');
  if (!signals.some((s) => s.witness === fact.by)) failed.push('cutter-not-a-witness');
  // the evidence is about the line (D135, D166 K3): the identity of one of the two bases, or a node whose `added`
  // entry cited by the "not-real" belongs to the hall of either base
  const aboutLine = (s) => {
    if (s.observedKind === 'base') return s.observed === a || s.observed === b;
    const added = prefix.addedBySeq.get(s.hall_entry);
    return added !== undefined && (added.base === a || added.base === b);
  };
  if (usable && !signals.every(aboutLine)) failed.push('evidence-off-topic');
  // two circles: two different witness nodes, matched to two different bases, each reached from a base of the line.
  // D166 OD4: a witness is a circle by the hall its own `home` entry names, and only if it sits there.
  // D167 (OD1 A, F1): reached means one of the line's two bases, or the other end of the one line the cut cites in
  // `reach`, when that line stands in the cut's own past and has a base of the line at its other end. No walk of
  // several lines: the entry has no list to cite one.
  const reached = new Set([a, b]);
  const reachLine = state.lines.find((line) => line.seq === fact.reach);
  if (reachLine !== undefined) {
    if (reachLine.a === a || reachLine.a === b) reached.add(reachLine.b);
    if (reachLine.b === a || reachLine.b === b) reached.add(reachLine.a);
  }
  const circle = (s) => {
    const witnessHome = homeOf(prefix, s.witness);
    const there = witnessHome && reached.has(witnessHome.base) && sits(state, s.witness, witnessHome.base);
    return there ? witnessHome.base : null;
  };
  const [first, second] = signals.map(circle);
  if (signals[0].witness === signals[1].witness || first === null || second === null || first === second) {
    failed.push('one-circle');
  }
  // D136 (S4): two witness nodes of one steward are one voice
  const [w1, w2] = signals.map((s) => s.witness);
  if (w1 !== w2 && stewardOfNode(prefix, w1) === stewardOfNode(prefix, w2)) failed.push('one-steward');
  // the same two entries cut once between two bases (Q10), within what this cut can see; the reason text does not
  // matter
  const sameEvidence = (cut) => {
    return samePair(cut.between[0], cut.between[1], a, b) && cut.evidence.every((e) => ids.includes(e));
  };
  if (prefix.cuts.some(sameEvidence)) failed.push('evidence-used');
}

// ---------- the base's collection entries (D171) ----------

// An `added` entry is judged on its own past. `past` is the view of that past; `afterSelf()` is the view of the past
// plus the entry itself, asked only when the cheaper checks pass. One failure at most: the first that applies.
function judgeAdded(f, past, afterSelf, failed) {
  const prefix = past.prefix;
  if (prefix.retired.has(f.base)) return void failed.push('after-retirement');
  const standing = (prefix.addedByNodeBase.get(key2(f.node, f.base)) ?? []).some((a) => {
    return prefix.judged.get(a.seq)?.ok === true && !prefix.removedOf.has(a.seq);
  });
  if (standing) return void failed.push('added-already-in');
  if (f.consent === 'bad') return void failed.push('consent-bad');
  if (prefix.consentRequired.has(f.node) && f.consent !== 'ok') return void failed.push('consent-missing');
  const cited = (Array.isArray(f.real) ? f.real : []).map((seq) => prefix.signalBySeq.get(seq));
  const wellCited = cited.length === 2 && cited.every((s) => {
    return s !== undefined && s.observed === f.node && s.word === 'real' && prefix.judged.get(s.seq)?.ok === true;
  }) && cited[0].witness !== cited[1].witness;
  if (!wellCited || afterSelf().state.halls.get(f.base)?.has(f.node) !== true) failed.push('added-rule-not-met');
}

// A `removed` entry counts only if, in its own past, the node stands in through an `added` entry, the rule is no longer
// met, and `why` is an entry of that past that shows the change: a word of one of the cited witnesses that is no longer
// "real", or a withdrawal or a cut (ENTRY-FORMAT 17.3). One that fails counts for nothing and the node stays (OD4 B).
function judgeRemoved(f, past, why, failed) {
  const prefix = past.prefix;
  if (prefix.retired.has(f.base)) return void failed.push('after-retirement');
  const of = prefix.addedBySeq.get(f.of);
  const standing = of && of.node === f.node && of.base === f.base && prefix.judged.get(of.seq)?.ok === true
    && !prefix.removedOf.has(of.seq);
  if (!standing) return void failed.push('removed-not-in');
  if (past.state.halls.get(f.base)?.has(f.node) === true) return void failed.push('removed-rule-met');
  const ok = why !== undefined && prefix.judged.get(why.seq)?.ok === true;
  const witnesses = (Array.isArray(of.real) ? of.real : []).map((seq) => prefix.signalBySeq.get(seq)?.witness);
  const changedWord = ok && why.kind === 'signal' && why.observed === f.node && why.word !== 'real'
    && witnesses.includes(why.witness);
  // B5, D236: the line the entry ended must have run between this base and the home base of one of the two witnesses
  const homes = witnesses.map((witness) => (witness === undefined ? null : homeOf(prefix, witness)?.base ?? null));
  const brokenLine = ok && endedLines(prefix, why).some((line) => {
    return homes.some((home) => home !== null && samePair(line.from, line.to, f.base, home));
  });
  if (!changedWord && !brokenLine) failed.push('removed-rule-met');
}

// the lines (as {from, to}) that a withdrawal or a cut entry ended; none for any other entry
function endedLines(prefix, entry) {
  const accepts = entry.kind === 'withdraw'
    ? [entry.accept]
    : entry.kind === 'cut' ? prefix.cutEnds.get(entry.seq) ?? [] : [];
  const lines = [];
  for (const seq of accepts) {
    const accept = prefix.accepts.find((a) => a.seq === seq);
    const proposal = accept === undefined ? undefined : prefix.proposals.get(accept.proposal);
    if (proposal !== undefined) lines.push({ from: proposal.from, to: proposal.to });
  }
  return lines;
}

// ---------- the halls and the lines of a set of facts ----------

// an acceptance at or above the declared length of its (retired) base's partner log counts for nothing when lines are
// counted
function afterRetirement(prefix, base, accept) {
  const retired = prefix.retired.get(base);
  return retired !== undefined && (prefix.partners.get(base) ?? []).indexOf(accept) >= retired.fact.partners_length;
}

function candidateLines(prefix) {
  const cutEnded = new Set();
  for (const cut of prefix.cuts) for (const seq of prefix.cutEnds.get(cut.seq) ?? []) cutEnded.add(seq);
  const lines = [];
  for (const accept of prefix.accepts) {
    if (prefix.withdrawn.has(accept.seq) || cutEnded.has(accept.seq)) continue;
    const proposal = prefix.proposals.get(accept.proposal);
    // fails closed: an acceptance whose proposal is not (yet) judged right in this view counts for nothing there (a
    // declared word that counts entries written after it, and is counted back, makes a cycle no honest base writes)
    if (proposal === undefined) continue;
    // D163 (3): counts for nothing, whatever its own past held
    if (afterRetirement(prefix, proposal.to, accept)) continue;
    lines.push({
      seq: accept.seq, a: proposal.from, b: proposal.to, to: proposal.to, cites: proposal.cites,
      citeEntries: Array.isArray(proposal.cite_entries) ? proposal.cite_entries : [],
    });
  }
  return lines;
}

function adjacency(lines) {
  const adj = new Map();
  const link = (x, y) => adj.set(x, (adj.get(x) ?? new Set()).add(y));
  for (const line of lines) {
    link(line.a, line.b);
    link(line.b, line.a);
  }
  return adj;
}

// Each node's "real" in force, one per witness and stamping base (D139 (6)): [{witness, base, seq}], base being the
// one that stamped the receipt.
function latestReals(prefix) {
  const reals = new Map();
  for (const perBase of prefix.reals.values()) {
    for (const [base, signal] of perBase) {
      if (!reals.has(signal.observed)) reals.set(signal.observed, []);
      reals.get(signal.observed).push({ witness: signal.witness, base, seq: signal.seq });
    }
  }
  return reals;
}

// The halls as the least fixed point: start with nothing, add what the rules let in, stop when nothing changes. C2
// entries need no hall; C1 entries need witnesses already in halls, so entries that only vouch for each other never
// get in.
function hallsFor(prefix, state) {
  const halls = new Map();
  const reals = latestReals(prefix);
  const pairs = new Map(); // a node and a base where its steward left a copy
  for (const copy of prefix.copies) pairs.set(key2(copy.node, copy.base), copy);

  // a retired base lets nobody new in: only a node with an `added` entry below its `retired` entry can sit in its
  // hall (D163 (3), D166 (5)); a node already in still leaves when its witnesses change their word (OD8: the rule
  // stays live)
  const eligible = (node, base) => {
    // D171 K11: a consent-required node sits only with a standing `added` entry that carries a Steward Sig that checks
    // (an entry being judged has no verdict yet and is taken as it comes)
    if (prefix.consentRequired.has(node)) {
      const consented = (prefix.addedByNodeBase.get(key2(node, base)) ?? []).some((a) => {
        return a.consent === 'ok' && prefix.judged.get(a.seq)?.ok !== false && !prefix.removedOf.has(a.seq);
      });
      if (!consented) return false;
    }
    const retired = prefix.retired.get(base);
    if (!retired) return true;
    return (prefix.addedByNodeBase.get(key2(node, base)) ?? []).some((a) => prefix.collIndex.get(a.seq) < retired.idx);
  };

  // C2 hold (D166 K5): an `added` entry of the base, whose declared word shows no standing line in the base's own
  // partner log, and whose two cited "real" are stamped by this base, come from two stewards, and are still their
  // witnesses' word
  const holds = (node, base) => {
    const log = prefix.partners.get(base) ?? [];
    return (prefix.addedByNodeBase.get(key2(node, base)) ?? []).some((added) => {
      const length = added.partners_length;
      if (prefix.removedOf.has(added.seq) || !Number.isInteger(length) || length < 0) return false;
      if (length > log.length) return false;
      if (linesAt(prefix, base, length, prefix.collIndex.get(added.seq)) > 0) return false;
      const cited = (Array.isArray(added.real) ? added.real : []).map((seq) => prefix.signalBySeq.get(seq));
      if (cited.length !== 2 || cited.some((s) => s === undefined || s.observed !== node)) return false;
      // still the witness's word: his real at this base is the cited one or a later one of his own log, and nothing
      // of his (a "not real", a taking back) came in between
      const inForce = cited.every((s) => {
        const now = prefix.reals.get(latestKey(s.witness, node, 'node'))?.get(base);
        if (!now || now.seq < s.seq) return false;
        return prefix.signals.every((o) => {
          const mine = o.witness === s.witness && o.observed === node && o.seq > s.seq;
          return !mine || !prefix.judged.get(o.seq)?.ok || o.word === 'real';
        });
      });
      const stewards = new Set(cited.map((s) => stewardOfNode(prefix, s.witness)));
      return inForce && stewards.size === 2;
    });
  };

  // C2: two "real" stamped by this base, from two different stewards, and the base's own `added` entry whose declared
  // word shows no standing line and which cites two such "real" still standing (decision 2, D137 (2), D166 K5).
  // Without the entry a "real" given while a line stood could count again once the base is alone, which D137 (2)
  // forbids: no clock tells when it was given.
  const enteredByC2 = (node, base, mine) => {
    // D136 (S4): the witnesses count by steward, so two nodes of one steward are one voice
    const stamped = new Set(mine.filter((r) => r.base === base).map((r) => stewardOfNode(prefix, r.witness)));
    return stamped.size >= 2 && holds(node, base);
  };
  // C1 (D139 (7), D168 (1)): two "real" from two different stewards. The local yes comes from a peer of this base (a
  // node that named this base its home and sits in its hall now) with this base's own receipt, written after its `home`
  // entry (D166 OD5). The other comes from a PEER OF A DIRECT PARTNER: a node whose home hall is a base joined to this
  // base by one standing line, and which sits in that hall now, stamped by any base, with no order against its `home`
  // entry (D168 OD2). A visitor peer, a peer of the same base, a peer two lines away and a node with no home never
  // supply either.
  const enteredByC1 = (base, mine) => {
    const where = mine.map((r) => {
      const home = homeOf(prefix, r.witness);
      const sitsAtHome = home !== null && halls.get(home.base)?.has(r.witness) === true;
      return {
        local: r.base === base && home !== null && home.base === base && sitsAtHome && r.seq > home.seq,
        direct: home !== null && home.base !== base && sitsAtHome && standing(state, base, home.base),
        steward: stewardOfNode(prefix, r.witness),
      };
    });
    return where.some((first) => {
      return first.local && where.some((second) => second.direct && second.steward !== first.steward);
    });
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const { node, base } of pairs.values()) {
      if (halls.get(base)?.has(node) || !eligible(node, base)) continue;
      const mine = reals.get(node) ?? [];
      if (enteredByC2(node, base, mine) || enteredByC1(base, mine)) {
        if (!halls.has(base)) halls.set(base, new Set());
        halls.get(base).add(node);
        changed = true;
      }
    }
  }
  // Step 16.7 (finding 17): for the "why" lines only, never for who sits. A node came in by two circles when the
  // circle rule (C1) lets it in and the rule of two "real" stamped here (C2) does not.
  state.byCircle = new Set();
  for (const { node, base } of pairs.values()) {
    if (!halls.get(base)?.has(node)) continue;
    const mine = reals.get(node) ?? [];
    if (enteredByC1(base, mine) && !enteredByC2(node, base, mine)) state.byCircle.add(key2(node, base));
  }
  return halls;
}

// The lines, the halls and the endings by fact of a set of facts, as one function of the set (no memory of an order):
// a line ends when either cited node does not sit in the hall, or when the base's collection log removed a cited
// entry (D166 K10).
function stateOf(prefix) {
  let lines = candidateLines(prefix);
  const state = emptyState();
  for (;;) {
    state.lines = lines;
    state.adj = adjacency(lines);
    state.halls = hallsFor(prefix, state);
    const ended = lines.filter((line) => {
      const gone = !line.cites.every((node) => sits(state, node, line.to));
      return gone || line.citeEntries.some((e) => prefix.removedOf.has(e));
    });
    if (ended.length === 0) break;
    const gone = new Set(ended.map((line) => line.seq));
    lines = lines.filter((line) => !gone.has(line.seq));
  }
  return state;
}

// ---------- the replay ----------

// the log a fact sits in, or null for a fact with no moment
function logOf(fact, bySeq) {
  switch (fact.kind) {
    case 'signal': return `node:${fact.witness}`;
    case 'home': return `node:${fact.node}`;
    case 'proposal': return `partners:${fact.to}`;
    case 'accept': return `partners:${bySeq.get(fact.proposal)?.to}`;
    case 'withdraw': case 'cut': return `partners:${partnerBaseOf(fact, bySeq)}`;
    case 'added': case 'removed': case 'retired': return `collection:${fact.base}`;
    default: return null;
  }
}

// the base whose partner log a withdrawal or a cut is written in: `at`, else the signer's home base, else the first
// base
function partnerBaseOf(fact, bySeq) {
  if (fact.kind === 'accept') return bySeq.get(fact.proposal)?.to;
  if (fact.at !== undefined) return fact.at;
  if (fact.kind === 'cut') return Array.isArray(fact.between) ? fact.between[0] : undefined;
  const accept = bySeq.get(fact.accept);
  const proposal = accept ? bySeq.get(accept.proposal) : undefined;
  if (!accept || !proposal) return undefined;
  return fact.by === accept.by ? proposal.to : proposal.from;
}

function absorb(prefix, fact, result) {
  switch (fact.kind) {
    case 'base':
      prefix.bases.add(fact.id);
      break;
    case 'node':
      prefix.stewardOf.set(fact.id, fact.steward);
      if (fact.consent_required === true) prefix.consentRequired.add(fact.id);
      break;
    case 'checkin': {
      const session = prefix.sessions.get(fact.session);
      if (!session) prefix.sessions.set(fact.session, { base: fact.base, nodes: new Set([fact.node]) });
      else if (session.base === fact.base) session.nodes.add(fact.node); // one session, one place
      break;
    }
    case 'copy':
      if (result.ok) prefix.copies.push({ seq: fact.seq, node: fact.node, base: fact.base });
      break;
    case 'receipt':
      prefix.receiptFacts.push(fact);
      if (result.ok) {
        prefix.receipts.set(key2(fact.base, fact.id), fact);
        prefix.receiptsById.set(fact.id, [...(prefix.receiptsById.get(fact.id) ?? []), fact]);
      }
      break;
    case 'signal':
      if (result.ok && fact.word === 'real' && fact.observedKind === 'node') {
        prefix.receiptOf.set(fact.seq, receiptFor(prefix, fact));
      }
      prefix.signals.push(fact);
      prefix.signalBySeq.set(fact.seq, fact);
      if (result.ok) {
        const key = latestKey(fact.witness, fact.observed, fact.observedKind);
        prefix.latest.set(key, fact);
        // D139 (6): a "real" at another base never cancels an older one with a different base's receipt; a "not real"
        // or a taking back, at any base, cancels them all
        if (fact.word === 'real') {
          // D195 (3): a "real" about a base is a word with a stamp and no extra weight: it keeps no receipt and
          // counts for no hall
          if (fact.observedKind === 'node') {
            if (!prefix.reals.has(key)) prefix.reals.set(key, new Map());
            prefix.reals.get(key).set(prefix.receiptOf.get(fact.seq).base, fact);
          }
        } else {
          prefix.reals.delete(key);
        }
      }
      break;
    case 'proposal':
      if (result.ok) prefix.proposals.set(fact.seq, fact);
      break;
    case 'accept':
      if (!prefix.partners.has(fact.logBase)) prefix.partners.set(fact.logBase, []);
      prefix.partners.get(fact.logBase).push(fact);
      if (result.ok) prefix.accepts.push(fact);
      break;
    case 'withdraw':
      if (!prefix.partners.has(fact.logBase)) prefix.partners.set(fact.logBase, []);
      prefix.partners.get(fact.logBase).push(fact);
      if (result.ok) prefix.withdrawn.add(fact.accept);
      break;
    case 'cut':
      if (!prefix.partners.has(fact.logBase)) prefix.partners.set(fact.logBase, []);
      prefix.partners.get(fact.logBase).push(fact);
      if (result.ok) prefix.cuts.push(fact);
      break;
    case 'added': case 'removed': case 'retired': {
      if (!prefix.collection.has(fact.base)) prefix.collection.set(fact.base, []);
      const entries = prefix.collection.get(fact.base);
      prefix.collIndex.set(fact.seq, entries.length);
      entries.push(fact);
      if (fact.kind === 'added') {
        prefix.addedBySeq.set(fact.seq, fact);
        const key = key2(fact.node, fact.base);
        prefix.addedByNodeBase.set(key, [...(prefix.addedByNodeBase.get(key) ?? []), fact]);
      } else if (fact.kind === 'removed') {
        // D171 (4), OD4 B: a `removed` that breaks the rule counts for nothing and the node stays
        if (result.ok) {
          prefix.removedOf.add(fact.of);
          if (!prefix.removedAt.has(fact.of)) prefix.removedAt.set(fact.of, entries.length - 1);
        }
      } else if (!prefix.retired.has(fact.base)) {
        prefix.retired.set(fact.base, { fact, idx: entries.length - 1 });
      }
      break;
    }
    case 'home':
      if (!prefix.homes.has(fact.node)) prefix.homes.set(fact.node, { ...fact });
      break;
    default:
      break;
  }
}

export function buildModel(input) {
  validate(input);
  const facts = [...input].sort((x, y) => x.seq - y.seq);
  const bySeq = new Map(facts.map((f) => [f.seq, f]));
  // the facts that sit in a partner log know which one
  const inPartnerLog = (f) => ['accept', 'withdraw', 'cut'].includes(f.kind);
  const tagged = facts.map((f) => (inPartnerLog(f) ? { ...f, logBase: partnerBaseOf(f, bySeq) } : f));
  const taggedBySeq = new Map(tagged.map((f) => [f.seq, f]));
  const logName = new Map(tagged.map((f) => [f.seq, logOf(f, bySeq)]));
  const logs = new Map();
  for (const f of tagged) {
    const log = logName.get(f.seq);
    if (log === null) continue;
    if (!logs.has(log)) logs.set(log, []);
    logs.get(log).push(f);
  }
  const previous = new Map(); // seq -> the seq before it in its own log
  for (const entries of logs.values()) {
    entries.forEach((entry, i) => {
      if (i > 0) previous.set(entry.seq, entries.at(i - 1).seq);
    });
  }

  // What each logged fact comes right after: the entry before it in its own log, what it cites, and the first N entries
  // of its base's collection log when it declares the word N (D166 K8). No word means none. Nothing is compared by
  // `seq` across logs.
  const inCollectionLog = (f) => inPartnerLog(f) && f.logBase !== undefined;
  const collectionOf = (f) => logs.get(`collection:${f.logBase}`) ?? [];
  const declaredWord = (f) => {
    return inCollectionLog(f) && Number.isInteger(f.collection_length) ? f.collection_length : null;
  };
  // a word that is not a number of entries the log holds is wrong, and the entry counts for nothing (provably wrong)
  const wrongWord = (f) => {
    const word = declaredWord(f);
    return word !== null && (word < 0 || word > collectionOf(f).length);
  };
  // D171: `added` and `retired` declare how many entries the base's own partner log held; the same reading as above
  const isCollectionEntry = (f) => f.kind === 'added' || f.kind === 'retired';
  // the entries of the base's partner log: an acceptance, a withdrawal or a cut (a proposal travels inside its
  // acceptance and is no entry of its own)
  const partnersOf = (f) => (logs.get(`partners:${f.base}`) ?? []).filter((x) => inPartnerLog(x));
  const wrongPartnersWord = (f) => {
    if (!isCollectionEntry(f)) return false;
    return !Number.isInteger(f.partners_length) || f.partners_length < 0 || f.partners_length > partnersOf(f).length;
  };
  const directDeps = (f) => {
    const deps = [];
    if (previous.has(f.seq)) deps.push(previous.get(f.seq));
    deps.push(f.entry, f.of, f.why, f.hall_entry, f.accept, f.proposal, f.reach, f.proposer_real, f.replaces);
    // D190: a proposal that names the acceptance of an earlier line has seen that line, and so has seen how it ended
    // when an entry says so (a withdrawal or a cut of it, which may sit in the other base's partner log); without this
    // the earlier line would stand in the proposal's past and every remake would meet line-exists
    if (f.kind === 'proposal' && f.replaces !== undefined) {
      for (const g of facts) {
        const ends = (g.kind === 'withdraw' && g.accept === f.replaces)
          || (g.kind === 'cut' && Array.isArray(g.after) && g.after.includes(f.replaces));
        if (ends) deps.push(g.seq);
      }
    }
    if (isCollectionEntry(f) && !wrongPartnersWord(f) && f.partners_length > 0) {
      deps.push(partnersOf(f).at(f.partners_length - 1).seq);
    }
    const lists = [f.after, f.real, f.cite_entries, f.own, f.evidence];
    for (const list of lists) if (Array.isArray(list)) deps.push(...list);
    const word = declaredWord(f);
    if (word !== null && word > 0 && !wrongWord(f)) deps.push(collectionOf(f).at(word - 1).seq);
    return deps.filter((d) => Number.isInteger(d));
  };
  const closure = new Map(); // seq -> the Set of logged facts before it
  const closureOf = (seq) => {
    if (closure.has(seq)) return closure.get(seq);
    const set = new Set();
    closure.set(seq, set); // a cycle of citations cannot loop: the inner call sees the set so far
    if (logName.get(seq) !== null) {
      for (const d of directDeps(taggedBySeq.get(seq))) {
        if (d === seq || !taggedBySeq.has(d)) continue;
        set.add(d);
        for (const x of closureOf(d)) set.add(x);
      }
    }
    return set;
  };
  for (const f of tagged) closureOf(f.seq);

  const judged = new Map();
  const cutEnds = new Map();
  const viewOf = (only) => {
    const prefix = emptyPrefix(judged, cutEnds);
    // the facts with no moment first (a receipt or a check-in may have a later name than the entry that carries it)
    for (const f of tagged) if (logName.get(f.seq) === null) absorb(prefix, f, judged.get(f.seq) ?? OK);
    for (const f of tagged) {
      if (logName.get(f.seq) !== null && only.has(f.seq)) absorb(prefix, f, judged.get(f.seq) ?? OK);
    }
    let state;
    return { prefix, get state() { return (state ??= stateOf(prefix)); } };
  };

  // the facts with no moment are judged first, among themselves; then every logged fact against its own past
  const raw = emptyPrefix(judged, cutEnds);
  for (const f of tagged) if (['base', 'node', 'checkin', 'receipt'].includes(f.kind)) absorb(raw, f, OK);
  for (const f of tagged) {
    if (f.kind === 'copy') {
      const steward = stewardOfNode(raw, f.node);
      const session = raw.sessions.get(f.session);
      const ownNodes = session ? [...session.nodes].filter((n) => stewardOfNode(raw, n) === steward) : [];
      const failed = !session || session.base !== f.base || ownNodes.length === 0 ? ['copy-invalid'] : [];
      judged.set(f.seq, verdict(failed));
    } else if (f.kind === 'receipt') {
      // an id is used once per base (D135, D136); in one log the first stays, in two logs neither is first (D166 K4)
      const others = raw.receiptFacts.filter((r) => r !== f && r.base === f.base && r.id === f.id);
      const clash = others.some((r) => r.witness !== f.witness || r.seq < f.seq);
      judged.set(f.seq, verdict(clash ? ['receipt-id-used'] : []));
    } else if (logName.get(f.seq) === null) {
      judged.set(f.seq, OK);
    }
  }
  // A proposal is not an entry of its own: it travels inside the acceptance that carries it, so it is judged on the
  // past of that acceptance (the first one that names it). Facts are judged after everything in their past (D166
  // (1)).
  const acceptOf = new Map();
  for (const f of tagged) if (f.kind === 'accept' && !acceptOf.has(f.proposal)) acceptOf.set(f.proposal, f);
  const pastFor = (f) => {
    const own = closure.get(f.seq);
    const carrier = f.kind === 'proposal' ? acceptOf.get(f.seq) : undefined;
    if (!carrier) return own;
    // what the carrying acceptance cites in other logs is part of the proposal's past; the acceptance's own log is
    // not (the proposal was signed before the entries that came between)
    const set = new Set(own);
    for (const d of closure.get(carrier.seq)) if (logName.get(d) !== logName.get(f.seq)) set.add(d);
    set.delete(f.seq);
    set.delete(carrier.seq);
    return set;
  };
  const done = new Set();
  const judgeLogged = (f) => {
    if (done.has(f.seq) || logName.get(f.seq) === null) return;
    done.add(f.seq);
    const past = pastFor(f);
    for (const d of past) {
      const g = taggedBySeq.get(d);
      if (g) judgeLogged(g);
    }
    const failed = [];
    if (wrongWord(f)) failed.push('collection-word-wrong');
    if (wrongPartnersWord(f)) failed.push('partners-word-wrong');
    if (['added', 'removed', 'retired'].includes(f.kind) && failed.length === 0) {
      const view = viewOf(past);
      if (f.kind === 'added') judgeAdded(f, view, () => viewOf(new Set([...past, f.seq])), failed);
      else if (f.kind === 'removed') judgeRemoved(f, view, taggedBySeq.get(f.why), failed);
      else if (view.prefix.retired.has(f.base)) failed.push('retired-twice');
    }
    if (['signal', 'proposal', 'accept', 'withdraw', 'cut'].includes(f.kind)) {
      const view = viewOf(past);
      switch (f.kind) {
        case 'signal': judgeSignal(f, view.prefix, failed); break;
        case 'proposal': judgeProposal(f, view.prefix, view.state, failed); break;
        case 'accept': judgeAccept(f, view.prefix, view.state, failed); break;
        case 'withdraw': judgeWithdraw(f, view.prefix, failed); break;
        default: judgeCut(f, view.prefix, view.state, failed); break;
      }
      if (f.kind === 'cut' && failed.length === 0) {
        const ended = view.state.lines.filter((l) => samePair(l.a, l.b, f.between[0], f.between[1]));
        cutEnds.set(f.seq, ended.map((l) => l.seq));
      }
    }
    judged.set(f.seq, verdict(failed));
  };
  for (const f of tagged) judgeLogged(f);
  const final = viewOf(new Set(tagged.filter((f) => logName.get(f.seq) !== null).map((f) => f.seq)));
  return queries(final.prefix, final.state);
}

// ---------- the answers ----------

function queries(prefix, state) {
  // Does this latest "real" count at this base? A base with no partners counts only its own receipts (C2); any other
  // counts a witness whose node sits in a hall the base reaches (B3). `reals` is the witness's "real" in force on a
  // node, per stamping base (D139 (6)); the answer is the latest one that counts here, or undefined.
  const countingAt = (reals, base) => {
    if (!reals) return undefined;
    if (partnerless(state, base)) return reals.get(base);
    const counting = [...reals.values()].filter((signal) => {
      return [...reachFrom(state, [base]).keys()].some((x) => sits(state, signal.witness, x));
    });
    return counting.sort((x, y) => y.seq - x.seq)[0];
  };
  const hallsOf = (node) => [...state.halls.keys()].filter((base) => sits(state, node, base)).sort();

  // steps from the reader's places (a list of bases, possibly empty); a place itself is 0 steps; null when not reached
  const reachedBy = (reader) => {
    const places = Array.isArray(reader) ? reader.filter((base) => prefix.bases.has(base)) : [];
    return reachFrom(state, places);
  };
  const reach = (reader, base) => reachedBy(reader).get(base) ?? null;
  const showing = (reader, reals) => {
    const found = [...reachedBy(reader).keys()]
      .map((x) => countingAt(reals, x))
      .filter((signal) => signal !== undefined);
    return found.sort((x, y) => y.seq - x.seq)[0];
  };

  // D166 OD9: a "not real" about a node is a warning only with a true `hall_entry`
  const warnings = (reader, subject) => {
    const items = [];
    for (const signal of prefix.latest.values()) {
      if (signal.word !== 'not-real' || signal.observed !== subject || !hallCited(prefix, signal)) continue;
      if (hallsOf(signal.witness).some((base) => reach(reader, base) !== null)) {
        items.push({ type: 'not-real', seq: signal.seq });
      }
    }
    items.sort((x, y) => x.seq - y.seq);
    if (reach(reader, subject) !== null) {
      for (const cut of prefix.cuts) if (cut.between.includes(subject)) items.push({ type: 'evidence', cut: cut.seq });
    }
    return items;
  };

  return {
    hall: (base) => [...(state.halls.get(base) ?? [])].sort(),
    sitsInHall: (node, base) => sits(state, node, base),
    homeHall: (node) => homeOf(prefix, node)?.base ?? null,
    placesOf: (steward) => [...placesOf(prefix, steward)].sort(),
    // D195 (4), D196 decision 1: the places a viewer's walk starts from: the places of the steward, except a base about
    // which one of the steward's own nodes has "not real" as its latest word. Only that steward's own word counts, and
    // nothing is published; the walk still passes through such a base from the other starts.
    startingPlaces: (steward) => {
      const refused = new Set();
      for (const signal of prefix.latest.values()) {
        const ownWord = stewardOfNode(prefix, signal.witness) === steward;
        if (signal.observedKind === 'base' && signal.word === 'not-real' && ownWord) refused.add(signal.observed);
      }
      return [...placesOf(prefix, steward)].filter((base) => !refused.has(base)).sort();
    },
    // D195 (8): the walk from the starting places along the standing lines: the shortest way to every base, each base
    // once, with the way taken (`via`, from a start to the base). Starts are taken in name order and so are the
    // neighbours, so the same facts always give the same way.
    walk: (starts) => {
      const found = new Map();
      let frontier = [];
      for (const start of [...new Set(Array.isArray(starts) ? starts : [])].filter((x) => prefix.bases.has(x)).sort()) {
        found.set(start, { steps: 0, via: [start] });
        frontier.push(start);
      }
      while (frontier.length > 0) {
        const next = [];
        for (const base of frontier) {
          for (const other of [...(state.adj.get(base) ?? [])].sort()) {
            if (found.has(other)) continue;
            found.set(other, { steps: found.get(base).steps + 1, via: [...found.get(base).via, other] });
            next.push(other);
          }
        }
        frontier = next;
      }
      return found;
    },
    // D196, the "why" lines for hall answers (H1 to H5b): why a node sits, or does not sit, in the hall of a base
    whyHall: (node, base) => {
      if (sits(state, node, base)) return { sits: true, circle: state.byCircle?.has(key2(node, base)) === true };
      const entries = (prefix.addedByNodeBase.get(key2(node, base)) ?? []).filter((a) => !prefix.removedOf.has(a.seq));
      const entry = entries.at(-1);
      if (entry === undefined) return { sits: false, reason: 'not-in-hall' };
      const reals = Array.isArray(entry.real) ? entry.real : [];
      const cited = reals.map((seq) => prefix.signalBySeq.get(seq)).filter(Boolean);
      // H5a: a witness's latest word on the node is no longer "real"
      for (const signal of cited) {
        const latest = prefix.latest.get(latestKey(signal.witness, node, 'node'));
        if (latest !== undefined && latest.word !== 'real') {
          return { sits: false, reason: 'word-changed', witness: signal.witness };
        }
      }
      // H5b: a witness is at home in a base that had a line to this one, and that line ended
      for (const signal of cited) {
        const home = homeOf(prefix, signal.witness);
        if (home === null || home.base === base || standing(state, base, home.base)) continue;
        const had = prefix.accepts.some((a) => {
          const p = prefix.proposals.get(a.proposal);
          return p !== undefined && samePair(p.from, p.to, base, home.base);
        });
        if (had) return { sits: false, reason: 'line-ended', between: [home.base, base].sort() };
      }
      return { sits: false, reason: 'not-in-hall' };
    },
    // D195 (3), D196 decision 2: the latest word of each witness about a base ("real" or "not real", no weight added),
    // shown to a viewer only when the witness's node sits in a hall the viewer reaches; `steps` is the distance to the
    // nearest such hall
    wordsAboutBase: (reader, base) => {
      const found = [];
      for (const signal of prefix.latest.values()) {
        if (signal.observedKind !== 'base' || signal.observed !== base || signal.word === 'taken-back') continue;
        const steps = hallsOf(signal.witness).map((hall) => reach(reader, hall)).filter((n) => n !== null);
        if (steps.length === 0) continue;
        found.push({ witness: signal.witness, word: signal.word, seq: signal.seq, steps: Math.min(...steps) });
      }
      return found.sort((x, y) => x.seq - y.seq);
    },
    reach,
    // is this node in a hall that the reader's places reach, and how near is the nearest such hall
    nodeStatus(reader, node) {
      let best = null;
      for (const base of hallsOf(node)) {
        const steps = reach(reader, base);
        if (steps !== null && (best === null || steps < best.steps)) best = { reached: true, steps, base };
      }
      return best ?? { reached: false, steps: null, base: null };
    },
    witnessCounts: (witness, observed, base) => {
      return countingAt(prefix.reals.get(latestKey(witness, observed, 'node')), base) !== undefined;
    },
    lineStands: (a, b) => standing(state, a, b),
    // D190: the seq of the newest valid acceptance of a line between these two bases (whether or not
    // it stands), the one a proposal that remakes the line names; undefined when there is none
    lastAccept: (a, b) => {
      const found = prefix.accepts.filter((x) => {
        const p = prefix.proposals.get(x.proposal);
        return p !== undefined && samePair(p.from, p.to, a, b);
      });
      return found.at(-1)?.seq;
    },
    judgment: (seq) => prefix.judged.get(seq) ?? null,
    warnings,
    // D166 OD10: the "not real" about a node whose `hall_entry` is not that node's `added` entry in its slip's base
    // (a reader shows each as provably wrong); one without any `hall_entry` is no false citation, only no warning
    falseCitations: () => {
      return prefix.signals
        .filter((s) => s.word === 'not-real' && s.hall_entry !== undefined && prefix.judged.get(s.seq)?.ok)
        .filter((s) => !hallCited(prefix, s))
        .map((s) => s.seq)
        .sort((x, y) => x - y);
    },
    // what is shown next to a node (B5): the "real" that count for the reader and the warnings; never a learning signal
    shownNextTo(reader, node) {
      const witnesses = [];
      for (const [key, reals] of prefix.reals) {
        if (key.split('\u0000')[1] !== node) continue;
        const signal = showing(reader, reals);
        if (signal) witnesses.push(signal.seq);
      }
      return {
        witnesses: witnesses.sort((x, y) => x - y),
        warnings: warnings(reader, node).filter((i) => i.type === 'not-real').map((i) => i.seq),
      };
    },
  };
}
