import { Log } from './log.js';
import { blake2b256 } from './crypto.js';
import { buildModel } from './rules-model.js';
import { checkLineProofs } from './line-proof.js';

// The facts the rules model reads (src/rules-model.js), made from the real logs a client or a base device holds
// (step 15.4, D169). A writer asks the model about the entry it is about to write, so the writer and the model cannot
// drift (rule 27).
// It shows no trust indicator (D38, Safety 6): it only turns held entries into facts and asks.
//
// What is held (plain data, nothing is fetched here):
//   bases:    [{id, collectionId, partnersId, collection: blocks, partners: blocks}]   a block is {bytes, body, sig}
//   nodes:    [blocks, ...]                                                              one array for each node log
//   stewards: {nodeId: stewardId}   only what the writer's own client knows; an unknown node is its own steward
//             (D136 S6)
//   checkins: [{session, base, node}]   the connections a base device sees now (the only clock-free "now", C-5)
//   copies:   [{node, base, session}]   copies the room of a base holds, beyond what its own `added` entries say
// A log that does not pass its own check is treated as not held. A citation with no matching entry, or with another
// hash, resolves to nothing (-1), so the model answers as for an entry that is not there.
//
// What a reader cannot see is assumed, and is the limit of this file (the resolver of Task 16 may know more): a held
// withdrawal or cut was made by someone checked in at his home base when it was written, because the base wrote it; a
// node an `added` entry names has a copy in that room, because that base says so, in its own hall only (C-4); the
// accepter's slip stands for his visit at the proposer's base and for nothing more (D165, D196 decision 4 B): it gives
// no place and no hall seat, and the copy of an acceptance already written is assumed (`copy_assumed`).

export const blockHash = (bytes) => blake2b256(Buffer.from(bytes).toString('hex'));
export const citationOf = (id, seq, block) => `${id}:${seq}:${blockHash(block.bytes)}`;
const parse = (c) => {
  const [id, seq, hash] = String(c).split(':');
  return { id, seq: Number(seq), hash };
};

const sound = (blocks, kind, id) => {
  if (!Array.isArray(blocks)) return false;
  if (blocks.length === 0) return true;
  try {
    return blocks.every((b) => b.body?.node_id === id) && Log.verifyBlocks(blocks, kind);
  } catch { return false; }
};

// Step 17.8 (B6, owner 2026-12-08, D240): the model grows with the square of the facts (probe of 17.5d.2: 2,000 entries
// 2.7 s and 153 MB, 5,000 entries 15.5 s and 539 MB, 10,000 entries the process dies and cannot say so). So more than
// this many facts are refused before the model runs. The two sentences are the owner's, exactly.
export const MAX_MODEL_FACTS = 3000;
export const TOO_LONG_READ = 'These logs are too long for this client to check.';
export const TOO_LONG_WRITE = `${TOO_LONG_READ} Nothing was written.`;
export class LogsTooLong extends Error {
  constructor() {
    super(TOO_LONG_READ);
    this.name = 'LogsTooLong';
    this.code = 'logs-too-long';
  }
}

// `buildFacts` for a writer: the refusal is the writer's own, with the sentence that says nothing was written
export function buildFactsForWrite(held, options, refuse) {
  try {
    return buildFacts(held, options);
  } catch (e) {
    if (e instanceof LogsTooLong) refuse(e.code, TOO_LONG_WRITE);
    throw e;
  }
}

export function buildFacts(held, { candidate = null, maxFacts = MAX_MODEL_FACTS } = {}) {
  const logs = []; // {kind, id, baseId, blocks}
  const heldIds = new Set();
  for (const b of held.bases ?? []) {
    // step 15.6: a candidate may be an entry of the base's collection log (`candidate.log === 'collection'`) as well
    // as of its partner log; it is judged as if written, and nothing is written here
    let collection = b.collection;
    if (candidate && candidate.baseId === b.id && candidate.log === 'collection') {
      const body = { ...candidate.body, node_id: b.collectionId, seq: collection.length };
      collection = [...collection, { bytes: null, body, sig: null }];
    }
    if (sound(b.collection, 'collection', b.collectionId)) {
      logs.push({ kind: 'collection', id: b.collectionId, baseId: b.id, blocks: collection });
      heldIds.add(b.collectionId);
    }
    let partners = b.partners;
    if (candidate && candidate.baseId === b.id && candidate.log !== 'collection') {
      const body = { ...candidate.body, node_id: b.partnersId, seq: partners.length };
      partners = [...partners, { bytes: null, body, sig: null }];
    }
    if (sound(b.partners, 'partners', b.partnersId)) {
      logs.push({ kind: 'partners', id: b.partnersId, baseId: b.id, blocks: partners });
      heldIds.add(b.partnersId);
    }
  }
  for (const blocks of held.nodes ?? []) {
    const id = blocks[0]?.body?.node_id;
    if (id !== undefined && sound(blocks, 'node', id)) {
      logs.push({ kind: 'node', id, blocks });
      heldIds.add(id);
    }
  }
  const baseIds = new Set((held.bases ?? []).map((b) => b.id));
  // D166 (4): the declared word looks only at the acceptances, withdrawals and cuts of the base's own partner log;
  // `joined` has no effect. The model sees no `joined` entry, so a real length is turned into the number of entries
  // it sees.
  const partnersByBase = new Map(logs.filter((l) => l.kind === 'partners').map((l) => [l.baseId, l.blocks]));
  const modelWord = (baseId, n) => {
    const blocks = partnersByBase.get(baseId);
    if (!Number.isInteger(n) || n < 0 || blocks === undefined || n > blocks.length) return n;
    return blocks.slice(0, n).filter((x) => x.body.action !== 'joined').length;
  };

  // pass 1: a number for every entry, in the order of its own log; an `accepted` entry also gets one for its proposal
  let n = 0;
  const entryAt = new Map(); // `${id}:${seq}` -> {block, log}
  const seqOf = new Map();
  const proposalSeq = new Map(); // proposer_sig -> seq of the proposal fact
  const proposalOf = new Map(); // entry key -> proposal seq
  for (const log of logs) {
    log.blocks.forEach((block, i) => {
      const key = `${log.id}:${i}`;
      entryAt.set(key, { block, log });
      if (log.kind === 'partners' && block.body.action === 'accepted' && !proposalSeq.has(block.body.proposer_sig)) {
        proposalSeq.set(block.body.proposer_sig, ++n);
      }
      if (log.kind === 'partners' && block.body.action === 'accepted') {
        proposalOf.set(key, proposalSeq.get(block.body.proposer_sig));
      }
      seqOf.set(key, ++n);
    });
  }

  // a citation to the number of the entry it names, or -1 when no held entry has that place and hash
  const entryOfCitation = (c) => {
    const { id, seq, hash } = parse(c);
    const found = entryAt.get(`${id}:${seq}`);
    if (!found) return null;
    if (found.block.bytes !== null && blockHash(found.block.bytes) !== hash) return null;
    return found;
  };
  const ref = (c) => {
    const found = c === undefined ? null : entryOfCitation(c);
    return found === null ? -1 : seqOf.get(`${found.log.id}:${found.block.body.seq}`);
  };
  const targetOf = (c) => entryOfCitation(c)?.block.body.target_node_id ?? null;

  const facts = [];
  const add = (fact) => {
    n += 1;
    facts.push({ seq: n, ...fact });
    return n;
  };
  const listed = (...xs) => xs.filter((x) => Number.isInteger(x) && x > 0);

  for (const id of baseIds) add({ kind: 'base', id });
  const stewardSeen = new Set();
  for (const [node, steward] of Object.entries(held.stewards ?? {})) {
    if (!stewardSeen.has(steward)) add({ kind: 'steward', id: steward });
    stewardSeen.add(steward);
    add({ kind: 'node', id: node, steward });
  }
  for (const c of held.checkins ?? []) add({ kind: 'checkin', session: c.session, node: c.node, base: c.base });
  for (const c of held.copies ?? []) add({ kind: 'copy', node: c.node, base: c.base, session: c.session });

  const checkin = (session, node, base) => add({ kind: 'checkin', session, node, base });
  const logged = (seq, fact) => facts.push({ seq, ...fact });
  const candidateSeqs = {};

  for (const log of logs) {
    const homeSeq = new Map(); // node log: seq of its first home entry in this log
    log.blocks.forEach((block, i) => {
      const b = block.body;
      const seq = seqOf.get(`${log.id}:${i}`);
      const isCandidate = candidate !== null && block.bytes === null && block.body.node_id === log.id;
      if (log.kind === 'node') {
        // step 15.6, K11: a node whose register entry says consent-required (the same steward as any other fact of it)
        if (b.type === 'register' && b.curation === 'consent-required') {
          add({ kind: 'node', id: log.id, steward: held.stewards?.[log.id] ?? log.id, consent_required: true });
        }
        if (b.type === 'home') {
          if (!homeSeq.has(b.node_id)) homeSeq.set(b.node_id, seq);
          logged(seq, { kind: 'home', node: b.node_id, base: b.hall_base_id, entry: ref(b.hall_entry) });
        } else if (b.type === 'witness') {
          const f = {
            kind: 'signal', witness: b.node_id, observed: b.observed_node_id,
            observedKind: baseIds.has(b.observed_node_id) ? 'base' : 'node', word: b.word,
          };
          if (b.receipt_id !== undefined) {
            const session = `receipt:${b.receipt_base}:${b.receipt_id}`;
            add({
              kind: 'receipt', id: b.receipt_id, base: b.receipt_base, session, witness: b.node_id,
              observed: b.observed_node_id,
            });
            checkin(session, b.node_id, b.receipt_base);
            checkin(session, b.observed_node_id, b.receipt_base);
            f.receipt = b.receipt_id;
          }
          if (b.stamp_base !== undefined) {
            // D195 (1): a stamp is the base's word that this node was connected to it when the entry was written; its
            // session is made from the stamp itself, and is a visit, never a copy
            const session = `stamp:${b.stamp_base}:${b.stamp_sig}`;
            f.stamp = session;
            checkin(session, b.node_id, b.stamp_base);
          }
          if (b.hall_entry !== undefined) f.hall_entry = ref(b.hall_entry);
          if (homeSeq.has(b.node_id)) f.after = [homeSeq.get(b.node_id)];
          logged(seq, f);
        }
        return;
      }
      if (log.kind === 'collection') {
        if (b.action === 'added') {
          const session = `added:${log.id}:${i}`;
          add({ kind: 'copy', node: b.target_node_id, base: b.base_id, session });
          checkin(session, b.target_node_id, b.base_id);
          const fact = {
            kind: 'added', base: b.base_id, node: b.target_node_id, real: [ref(b.real_1), ref(b.real_2)],
            partners_length: modelWord(b.base_id, b.partners_length),
          };
          // D171 K11, K12: a Steward Sig that is present checks or it does not; an offer of a consent (a candidate that
          // assumes it) is for finding the pair of "real" a steward is asked to sign, and is never written
          if (isCandidate && candidate.consent === 'ok') fact.consent = 'ok';
          else if (b.steward_sig !== undefined) fact.consent = checkLineProofs(b).ok ? 'ok' : 'bad';
          logged(seq, fact);
          if (isCandidate) candidateSeqs.added = seq;
        } else if (b.action === 'removed') {
          let of = -1;
          log.blocks.slice(0, i).forEach((p, j) => {
            if (p.body.action === 'added' && p.body.target_node_id === b.target_node_id) {
              of = seqOf.get(`${log.id}:${j}`);
            }
          });
          logged(seq, { kind: 'removed', base: b.base_id, node: b.target_node_id, of, why: ref(b.why) });
          if (isCandidate) candidateSeqs.removed = seq;
        } else if (b.action === 'retired') {
          logged(seq, { kind: 'retired', base: b.base_id, partners_length: modelWord(b.base_id, b.partners_length) });
          if (isCandidate) candidateSeqs.retired = seq;
        }
        return;
      }
      // the partner log of base b.base_id
      const word = Number.isInteger(b.collection_length) ? { collection_length: b.collection_length } : {};
      if (b.action === 'accepted') {
        const session = `receipt:${b.base_id}:${b.receipt_id}`;
        add({
          kind: 'receipt', id: b.receipt_id, base: b.base_id, session, witness: b.accepter_node_id,
          observed: b.proposer_node_id,
        });
        checkin(session, b.accepter_node_id, b.base_id);
        checkin(session, b.proposer_node_id, b.base_id);
        const slipSession = `slip:${b.slip_base}:${b.slip_session}`;
        checkin(slipSession, b.accepter_node_id, b.slip_base);
        // D213 (1), S9: the second peer of each side was checked in at that side's base, shown by a slip of their own
        const second1 = `slip:${b.from_base_id}:${b.proposer2_slip_session}`;
        checkin(second1, b.proposer2_node_id, b.from_base_id);
        const second2 = `slip:${b.base_id}:${b.accepter2_slip_session}`;
        checkin(second2, b.accepter2_node_id, b.base_id);
        const pSeq = proposalOf.get(`${log.id}:${i}`);
        if (!facts.some((f) => f.seq === pSeq)) {
          logged(pSeq, {
            kind: 'proposal', by: b.proposer_node_id, from: b.from_base_id, to: b.base_id, session,
            cites: [targetOf(b.cited_1), targetOf(b.cited_2)], cite_entries: [ref(b.cited_1), ref(b.cited_2)],
            own: [ref(b.own_cited_1), ref(b.own_cited_2)], proposer_real: ref(b.proposer_real),
            second: { by: b.proposer2_node_id, session: second1 },
            after: listed(ref(b.proposer_home), ref(b.proposer2_home)),
            ...(b.replaces === undefined ? {} : { replaces: ref(b.replaces) }), // D190
          });
        }
        logged(seq, {
          kind: 'accept', proposal: pSeq, by: b.accepter_node_id, session, ...word,
          // D196 decision 4 (B): the slip is a visit; the copy is assumed here, and only the accepter's own
          // client checks it, before it signs (src/partners.js signAcceptance)
          copy_assumed: true,
          second: { by: b.accepter2_node_id, session: second2 },
          after: listed(ref(b.accepter_home), ref(b.accepter2_home), ref(b.ended)),
        });
        if (isCandidate) Object.assign(candidateSeqs, { proposal: pSeq, accept: seq });
      } else if (b.action === 'withdrawn' || b.action === 'cut') {
        const line = entryOfCitation(b.line)?.block.body;
        const session = isCandidate && candidate.session !== undefined ? candidate.session : `act:${log.id}:${i}`;
        if (!isCandidate && line) {
          // a withdrawal is made at the signer's own end of the line; a cut (D195 (5)) at the base whose partner log
          // holds it, which the model then compares with the cutter's home base
          // D214 (8): the acceptance's second peer withdraws at the receiving base too
          const accepters = [line.accepter_node_id, line.accepter2_node_id];
          const where = b.action === 'cut' ? b.base_id
            : (accepters.includes(b.by_node_id) ? line.base_id : line.from_base_id);
          checkin(session, b.by_node_id, where);
        }
        if (b.action === 'withdrawn') {
          logged(seq, {
            kind: 'withdraw', accept: ref(b.line), by: b.by_node_id, session, reason: b.reason, at: b.base_id, ...word,
            after: listed(ref(b.by_home)),
          });
        } else {
          logged(seq, {
            kind: 'cut', by: b.by_node_id, session, reason: b.reason,
            between: line ? [line.from_base_id, line.base_id] : [],
            evidence: [ref(b.evidence_1), ref(b.evidence_2)], reach: b.reach === undefined ? undefined : ref(b.reach),
            at: b.base_id, ...word,
            after: listed(ref(b.by_home), ref(b.line), b.reach === undefined ? -1 : ref(b.reach)),
          });
        }
        if (isCandidate) candidateSeqs[b.action === 'withdrawn' ? 'withdraw' : 'cut'] = seq;
      }
    });
  }

  if (facts.length > maxFacts) throw new LogsTooLong();

  let model;
  return {
    facts, add, ref, heldIds, candidateSeqs, entryOfCitation,
    // the number of the fact an entry of a held log makes (step 15.6: the reader asks the model about each entry)
    seqOfEntry: (id, i) => seqOf.get(`${id}:${i}`),
    isHeld: (c) => heldIds.has(parse(c).id),
    get model() { return (model ??= buildModel(facts)); },
  };
}
