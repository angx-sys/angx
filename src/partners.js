import { deriveBaseSigner } from './derivation.js';
import { Log } from './log.js';
import { checkReceipt, checkWitnessProofs } from './witness-proof.js';
import { checkSlip } from './slip.js';
import {
  signLine, LINE_LABELS, proposalBody, acceptBody, proposal2Body, accept2Body, withdrawBody, cutBody,
  proposalSignatureOk, acceptanceSignatureOk,
} from './line-proof.js';
import {
  buildFactsForWrite, blockHash, citationOf,
} from './partners-facts.js';

// The partner writers (step 15.4; D169; ENTRY-FORMAT 16.2 to 16.8). Two sides, because two keys are involved:
//   the PEER'S side (a steward's client; nothing is written into any log): makeProposal, signAcceptance,
//     signWithdrawal, signCut. A peer signs with his own node key before the base writes (src/line-proof.js).
//   the BASE'S side (the base device, with the base's own partners key): writeAccepted, writeJoined, writeWithdrawn,
//     writeCut. Each checks what it is handed, asks the rules model about the entry (src/partners-facts.js; rule 27),
//     and appends one entry or writes nothing.
// Nothing here shows a trust indicator (D38, Safety 6) and no date or clock judges anything (C-5): "now" is a session
// the caller names, and the base's own word (`collection_length`, `collection_head`) is read from its own collection
// log. The sentences are W1 to W24 of D169, approved by the owner. A refusal whose code is not in the table
// below carries its code as its message.

export const MAX_BASE_LOG_ENTRIES = 20000;
export const MAX_BASE_LOG_BYTES = 64 * 1024 * 1024;
const MAX_REASON = 120;

const N = ' Nothing was written.';
const W = {
  W1: `One of the two nodes you cite is yours. A line must cite nodes of other stewards.${N}`,
  W2: `You must have said "real" about one of the two nodes you cite, and not taken it back.${N}`,
  W3: `These two bases already have a line.${N}`,
  W4: `A base needs two nodes in its hall before it can have a line.${N}`,
  W5: `You are not a peer of this base. Only a peer can speak for a base.${N}`,
  W6: `You must be checked in at this base now.${N}`,
  W7: `This proposal comes from one of your own nodes. A line needs two different stewards.${N}`,
  W8: `You have not left a copy at the proposer's base.${N}`,
  W9: `This proposal was already accepted.${N}`,
  W10: `An acceptance needs a receipt from the base. You get one when both nodes are checked in together.${N}`,
  W11: `Only someone who signed this line can withdraw it.${N}`, // D214 (8), owner 2026-11-29: any of the four signers
  W12: `This line does not stand.${N}`,
  W14: 'reason: cannot be empty',
  W15: `You must be one of the two who said "not real".${N}`,
  W16: `The two "not real" must both be valid and still their witnesses' latest word.${N}`,
  W17: `The two "not real" are not about this line.${N}`,
  W18: 'The two "not real" must come from two different stewards at home in two different bases: '
    + `one of this line's bases, and one of them or a base joined to one of them.${N}`,
  W19: `These two "not real" already ended a line between these two bases.${N}`,
  W20: `That line is not from this base.${N}`,
  W21: `This base does not hold a log it needs to check this.${N}`,
  W22: `This base is retired and takes no new line.${N}`,
  W23: `This base's partner log is full.${N}`,
  // D190 (owner 2026-11-19): a proposal that names an older line than the newest, and one that names no line at all
  R1: 'This proposal does not name the latest line between these two bases. '
    + `Ask the proposer to check in at their home base, then make it again.${N}`,
  R2: `This proposal names something that is not a line between these two bases.${N}`,
  G1: `The two entries you cite must be two different nodes in this base's hall.${N}`,
  G2: `You have not left a copy at this base.${N}`,
  G3: `A line needs two different bases.${N}`,
  G4: `This base's own logs do not match each other.${N}`,
  // D213 (5), row 19 of the owner's wording table (2026-11-26): a second peer's client refuses its own seed's proposal
  S19: `You cannot sign as the second peer for a proposal from your own node.${N}`,
  // U12 (D214, owner 2026-11-26): the same node twice on one side, or one side with no second peer
  S12: `A line needs two different peers on each side.${N}`,
};
export const SENTENCES = Object.freeze(W);

// the model's failure codes, and the approved sentence each one gets; a code not here has no approved sentence yet
const SENTENCE_OF = {
  'cites-own-node': W.W1, 'proposer-no-real': W.W2, 'line-exists': W.W3, 'own-hall-too-small': W.W4,
  'home-not-base': W.W5, 'not-sitting-in-home-hall': W.W5, 'cutter-not-a-peer': W.W5,
  'not-checked-in': W.W6, 'proposer-not-present': W.W6, 'same-steward': W.W7, 'no-copy-in-proposer-base': W.W8,
  'already-accepted': W.W9, 'no-receipt': W.W10, 'receipt-invalid': W.W10, 'not-the-signer': W.W11,
  'no-line': W.W12, 'no-acceptance': W.W12, 'reason-missing': W.W14, 'cutter-not-a-witness': W.W15,
  'evidence-not-two': W.W16, 'evidence-not-valid': W.W16, 'evidence-off-topic': W.W17, 'one-circle': W.W18,
  'one-steward': W.W18, 'evidence-used': W.W19, 'after-retirement': W.W22,
  'replaces-not-newest': W.R1, 'replaces-not-a-line': W.R2,
  'cited-not-in-hall': W.G1, 'cites-not-two': W.G1, 'no-copy': W.G2, 'same-base': W.G3, 'collection-word-wrong': W.G4,
  // U10 to U12 (D214, owner 2026-11-26): the model's codes for the second peers
  'second-home-not-base': W.W5, 'second-not-sitting-in-home-hall': W.W5, 'second-not-checked-in': W.W6,
  'second-same-node': W.S12, 'second-peer-missing': W.S12,
};
// which failure is reported when a scene fails in several ways: the first of this list that is present
const PRIORITY = [
  'same-base', 'already-accepted', 'line-exists', 'same-steward', 'cites-own-node', 'proposer-no-real', 'home-not-base',
  'not-sitting-in-home-hall', 'cutter-not-a-peer', 'own-hall-too-small', 'not-the-signer', 'no-acceptance', 'no-line',
  'cites-not-two', 'cited-not-in-hall', 'replaces-not-a-line', 'replaces-not-newest',
  'second-peer-missing', 'second-same-node', 'second-home-not-base', 'second-not-sitting-in-home-hall',
  'not-checked-in', 'proposer-not-present', 'second-not-checked-in', 'no-receipt', 'receipt-invalid',
  'no-copy', 'no-copy-in-proposer-base', 'collection-word-wrong',
  'cutter-not-a-witness', 'evidence-not-two', 'evidence-not-valid', 'evidence-off-topic', 'one-circle', 'one-steward',
  'evidence-used', 'reason-missing', 'reason-too-long', 'after-retirement',
];

export class PartnerRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PartnerRefusal';
    this.code = code;
  }
}
const refuse = (code, message) => {
  throw new PartnerRefusal(code, message ?? SENTENCE_OF[code] ?? code);
};

// every use of the model in this file is for a write (step 17.8): too many facts refuse with the write sentence
const buildFacts = (held, options) => buildFactsForWrite(held, options, refuse);

function refuseFor(failed) {
  const code = PRIORITY.find((c) => failed.includes(c)) ?? failed[0];
  refuse(code);
}

// NOTE 1 of 15.4: stored text is trimmed and in NFC (src/log.js), and the peer signs before the base writes, so a
// reason is normalized BEFORE it is signed and before its length is counted.
export const normalizeReason = (text) => text.trim().normalize('NFC');

function checkedReason(reason, { required }) {
  if (reason === undefined) {
    if (required) refuse('reason-missing', W.W14);
    return undefined;
  }
  const text = normalizeReason(reason);
  if (text === '') refuse('reason-missing', W.W14);
  const length = Array.from(text).length;
  if (length > MAX_REASON) {
    refuse('reason-too-long', `reason: must be at most ${MAX_REASON} characters, currently ${length}`);
  }
  return text;
}

// ---------- the peer's side ----------

// D190: the citation of the acceptance of the newest earlier line between the two bases, in
// whichever base's partner log it was written, or undefined when there is none. Taken from a model
// of its own, so the one the proposal is judged in is not built before the proposal is added.
function replacedLine(held, fromBase, toBase) {
  const facts = buildFacts(held);
  const seq = facts.model.lastAccept(fromBase, toBase);
  if (seq === undefined) return undefined;
  for (const b of (held.bases ?? []).filter((x) => [fromBase, toBase].includes(x.id))) {
    for (let i = 0; i < b.partners.length; i++) {
      if (facts.seqOfEntry(b.partnersId, i) === seq) return citationOf(b.partnersId, i, b.partners[i]);
    }
  }
  return undefined;
}

// A signed proposal. Nothing is written: a proposal is nothing until a peer of the receiving base accepts it (D165).
// `held` is what this client holds (the node logs of its own data folder, both bases' collection logs, its check-ins).
export function makeProposal({
  held, seedHex, proposerNodeId, ownNodeIds, fromBase, toBase, cited, ownCited, proposerHome, proposerReal, session,
}) {
  const m = buildFacts(held);
  const targets = cited.map((c) => m.entryOfCitation(c)?.block.body.target_node_id ?? null);
  // D136 S2: only this client knows which nodes share its seed
  if (targets.some((t) => ownNodeIds.includes(t))) refuse('cites-own-node');
  // D168 (NOTE 2): his own data folder holds a valid "real" on one of the two cited nodes, still his latest word on it
  const real = m.entryOfCitation(proposerReal)?.block;
  const ownLog = (held.nodes ?? []).find((blocks) => blocks[0]?.body?.node_id === proposerNodeId) ?? [];
  const latest = real === undefined ? undefined : ownLog.filter((b) => b.body.type === 'witness'
    && b.body.observed_node_id === real.body.observed_node_id).at(-1);
  const valid = real !== undefined && real.body.node_id === proposerNodeId && real.body.type === 'witness'
    && real.body.word === 'real' && targets.includes(real.body.observed_node_id) && real.body.receipt_id !== undefined
    && checkWitnessProofs(real.body).ok && latest === real;
  if (!valid) refuse('proposer-no-real');
  // D190 (OWNER DECISION 31b, A2): a proposal that remakes a line names the acceptance of the earlier
  // line, the newest of this pair of bases (the model says which), so it is a proposal of its own;
  // the first proposal of a pair names none
  const replaces = replacedLine(held, fromBase, toBase);
  const seq = m.add({
    kind: 'proposal', by: proposerNodeId, from: fromBase, to: toBase, session, cites: targets,
    cite_entries: cited.map(m.ref), own: ownCited.map(m.ref), proposer_real: m.ref(proposerReal),
    after: [m.ref(proposerHome)].filter((x) => x > 0),
    ...(replaces === undefined ? {} : { replaces: m.ref(replaces) }),
  });
  // D213 (1): the first peer's proposal waits for its second peer, so that one missing part is no refusal here; the
  // base's writer judges the whole (writeAccepted)
  const verdict = m.model.judgment(seq);
  const failedNow = verdict.failed.filter((code) => code !== 'second-peer-missing');
  if (failedNow.length > 0) refuseFor(failedNow);
  const fields = {
    from_base_id: fromBase, proposer_node_id: proposerNodeId, proposer_home: proposerHome, cited_1: cited[0],
    cited_2: cited[1], own_cited_1: ownCited[0], own_cited_2: ownCited[1], proposer_real: proposerReal,
    ...(replaces === undefined ? {} : { replaces }),
  };
  const body = proposalBody({ ...fields, base_id: toBase });
  return { ...fields, proposer_sig: signLine(seedHex, LINE_LABELS.proposal, body) };
}

// The accepter's signature over a proposal he was shown. His own client checks what only it can know: the proposal is
// not from one of his own nodes (D136 S1), and he left a copy at the proposer's base (D165 OD1b). No check of his own
// "real" exists (D168, parked).
export function signAcceptance({
  seedHex, accepterNodeId, ownNodeIds, toBase, proposal, accepterHome, receipt, slip, copiesLeft,
}) {
  if (ownNodeIds.includes(proposal.proposer_node_id)) refuse('same-steward');
  const slipOk = checkSlip(slip, proposal.from_base_id) && slip.body.node_id === accepterNodeId;
  if (!copiesLeft.includes(proposal.from_base_id) || !slipOk) refuse('no-copy-in-proposer-base');
  const receiptOk = checkReceipt({
    base_id: toBase, id: receipt.receipt_id, witness: accepterNodeId, observed: proposal.proposer_node_id,
    sig: receipt.receipt_sig, observed_sig: receipt.observed_sig,
  });
  if (!receiptOk) refuse('no-receipt');
  const fields = {
    accepter_node_id: accepterNodeId, accepter_home: accepterHome, receipt_id: receipt.receipt_id,
    receipt_sig: receipt.receipt_sig, observed_sig: receipt.observed_sig, slip_base: slip.body.base_id,
    slip_session: slip.body.session, slip_ts: slip.body.ts, slip_sig: slip.sig,
  };
  const body = acceptBody({
    ...fields, from_base_id: proposal.from_base_id, base_id: toBase, proposer_node_id: proposal.proposer_node_id,
    proposer_sig: proposal.proposer_sig,
  });
  return { ...fields, accepter_sig: signLine(seedHex, LINE_LABELS.accept, body) };
}

// D213 (1), S9: the second peer of the proposer's base countersigns the first peer's finished proposal, checked in at
// the proposer's base (`slip` is that base's slip for this node). His own client checks what only it can know: the
// proposal is not from one of his own nodes (D206 owner answer 2). Nothing is written; the proposal travels as a file.
export function signProposalSecond({ seedHex, secondNodeId, ownNodeIds, toBase, proposal, secondHome, slip }) {
  if (ownNodeIds.includes(proposal.proposer_node_id)) refuse('same-steward', W.S19);
  if (!checkSlip(slip, proposal.from_base_id) || slip.body.node_id !== secondNodeId) refuse('second-not-checked-in');
  // the first signature must check before the second peer signs over it (the client says "file cannot be used", U4)
  if (!proposalSignatureOk(proposal, toBase)) refuse('first-signature');
  const fields = {
    proposer2_node_id: secondNodeId, proposer2_home: secondHome, proposer2_slip_session: slip.body.session,
    proposer2_slip_ts: slip.body.ts, proposer2_slip_sig: slip.sig,
  };
  const body = proposal2Body({
    ...fields, from_base_id: proposal.from_base_id, base_id: toBase, proposer_node_id: proposal.proposer_node_id,
    proposer_sig: proposal.proposer_sig,
  });
  return { ...fields, proposer2_sig: signLine(seedHex, LINE_LABELS.proposal2, body) };
}

// The second peer of the receiving base countersigns the first accepter's finished acceptance, checked in at the
// receiving base in a session of his own (`slip` is this base's slip for him; he need not face the proposer).
export function signAcceptanceSecond({
  seedHex, secondNodeId, ownNodeIds, toBase, proposal, acceptance, secondHome, slip,
}) {
  if (ownNodeIds.includes(proposal.proposer_node_id)) refuse('same-steward', W.S19);
  if (!checkSlip(slip, toBase) || slip.body.node_id !== secondNodeId) refuse('second-not-checked-in');
  // the acceptance must check, and must rest on this proposal, before the second peer signs over it (A19, U4)
  if (!acceptanceSignatureOk(acceptance, proposal, toBase)) refuse('first-signature');
  const fields = {
    accepter2_node_id: secondNodeId, accepter2_home: secondHome, accepter2_slip_session: slip.body.session,
    accepter2_slip_ts: slip.body.ts, accepter2_slip_sig: slip.sig,
  };
  const body = accept2Body({
    ...fields, from_base_id: proposal.from_base_id, base_id: toBase, accepter_node_id: acceptance.accepter_node_id,
    accepter_sig: acceptance.accepter_sig,
  });
  return { ...fields, accepter2_sig: signLine(seedHex, LINE_LABELS.accept2, body) };
}

export function signWithdrawal({ seedHex, byNodeId, line, byHome, reason }) {
  const text = checkedReason(reason, { required: false });
  const fields = { line, by_node_id: byNodeId, by_home: byHome, ...(text === undefined ? {} : { reason: text }) };
  return { ...fields, by_sig: signLine(seedHex, LINE_LABELS.withdraw, withdrawBody(fields)) };
}

export function signCut({ seedHex, byNodeId, ownNodeIds, line, byHome, reason, evidence1, evidence2, reach }) {
  const text = checkedReason(reason, { required: true });
  // D136 S4: only the cutter's own client can know that both witnesses are his own nodes
  const witnessOf = (c) => c.split(':')[0];
  if (ownNodeIds.includes(witnessOf(evidence1)) && ownNodeIds.includes(witnessOf(evidence2))) refuse('one-steward');
  const fields = {
    line, by_node_id: byNodeId, by_home: byHome, reason: text, evidence_1: evidence1, evidence_2: evidence2,
    ...(reach === undefined ? {} : { reach }),
  };
  return { ...fields, by_sig: signLine(seedHex, LINE_LABELS.cut, cutBody(fields)) };
}

// ---------- the base's side ----------

const nowTs = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// The base's own two logs, read and checked, put beside what the caller holds about other bases and nodes.
async function prepare(base, held) {
  const collection = await base.readLog('base/collection');
  const partners = await base.readLog('base/partners');
  for (const log of [collection, partners]) {
    if (log.blocks.length > 0 && !log.valid) throw new Error(`${log.name} failed its check: refusing to write`);
  }
  const collectionId = deriveBaseSigner(base.seed, 'base/collection').pub;
  const partnersId = deriveBaseSigner(base.seed, 'base/partners').pub;
  const mine = { id: base.baseId, collectionId, partnersId, collection: collection.blocks, partners: partners.blocks };
  const heldAll = { ...held, bases: [...(held.bases ?? []).filter((b) => b.id !== base.baseId), mine] };
  const word = { collection_length: collection.blocks.length };
  if (collection.blocks.length > 0) word.collection_head = blockHash(collection.blocks.at(-1).bytes);
  const retired = collection.blocks.some((b) => b.body.action === 'retired');
  return { heldAll, mine, word, retired, partnersId };
}

function checkRoom(mine, entry, limits) {
  const maxEntries = limits?.maxEntries ?? MAX_BASE_LOG_ENTRIES;
  const maxBytes = limits?.maxBytes ?? MAX_BASE_LOG_BYTES;
  const used = mine.partners.reduce((sum, b) => sum + b.bytes.length, 0);
  // the entry's own size, with room for what Log adds (node_id, seq, prev, the signature)
  const size = used + Buffer.byteLength(JSON.stringify(entry)) + 400;
  if (mine.partners.length >= maxEntries || size > maxBytes) refuse('log-full', W.W23);
}

const needHeld = (m, citations) => {
  if (citations.some((c) => c !== undefined && !m.isHeld(c))) refuse('log-not-held', W.W21);
};

// the format and the signatures, with the same code that signs the entry (Log); nothing is signed or written
function checkEntry(base, mine, entry) {
  const signer = deriveBaseSigner(base.seed, 'base/partners');
  const log = new Log(signer.pub, signer.sec);
  log.hydrate(mine.partners);
  log.check(entry);
}

async function append(base, mine, partnersId, entry) {
  await base.append('base/partners', entry);
  const blocks = (await base.readLog('base/partners')).blocks;
  return { citation: citationOf(partnersId, blocks.length - 1, blocks.at(-1)), entry: blocks.at(-1).body };
}

// D167 F2: the ending of the latest earlier line between the same two bases, that no later line has cited yet
function endedFor(heldAll, fromBase, toBase) {
  const lines = new Set();
  const consumed = new Set();
  const endings = [];
  const logs = (heldAll.bases ?? []).filter((b) => [fromBase, toBase].includes(b.id));
  for (const b of logs) {
    b.partners.forEach((block, i) => {
      const e = block.body;
      if (e.action === 'accepted' && [e.from_base_id, e.base_id].every((x) => [fromBase, toBase].includes(x))) {
        lines.add(citationOf(b.partnersId, i, block));
        if (e.ended !== undefined) consumed.add(e.ended);
      }
    });
  }
  for (const b of logs) {
    b.partners.forEach((block, i) => {
      if (['withdrawn', 'cut'].includes(block.body.action) && lines.has(block.body.line)) {
        endings.push(citationOf(b.partnersId, i, block));
      }
    });
  }
  return endings.filter((e) => !consumed.has(e)).at(-1);
}

export async function writeAccepted(base, held, { proposal, acceptance, limits }) {
  const { heldAll, mine, word, retired, partnersId } = await prepare(base, held);
  if (retired) refuse('retired', W.W22);
  // the base's own fields come AFTER what the client sent, so nothing a client sends can replace them (D177 (2))
  const entry = {
    ...proposal, ...acceptance, ...word, type: 'partner', action: 'accepted', base_id: base.baseId, ts: nowTs(),
  };
  checkRoom(mine, entry, limits);
  needHeld(buildFacts(heldAll), [
    proposal.proposer_home, proposal.proposer_real, proposal.cited_1, proposal.cited_2, proposal.own_cited_1,
    proposal.own_cited_2, acceptance.accepter_home, proposal.proposer2_home, acceptance.accepter2_home,
  ]);
  const ended = endedFor(heldAll, proposal.from_base_id, base.baseId);
  if (ended !== undefined) entry.ended = ended;
  checkEntry(base, mine, entry);
  const m = buildFacts(heldAll, { candidate: { baseId: base.baseId, body: entry } });
  const failed = [m.candidateSeqs.proposal, m.candidateSeqs.accept].flatMap((seq) => m.model.judgment(seq).failed);
  if (failed.length > 0) refuseFor(failed);
  return append(base, mine, partnersId, entry);
}

// `joined`: the proposer's own base points at the line the other base wrote (D165 OD1). It has no effect on who counts.
export async function writeJoined(base, held, { line, limits }) {
  const { heldAll, mine, retired, partnersId } = await prepare(base, held);
  if (retired) refuse('retired', W.W22);
  const m = buildFacts(heldAll);
  needHeld(m, [line]);
  const found = m.entryOfCitation(line);
  const fromThisBase = found?.block.body.action === 'accepted' && found.block.body.from_base_id === base.baseId;
  if (!fromThisBase) refuse('line-not-from-this-base', W.W20);
  const entry = { type: 'partner', action: 'joined', base_id: base.baseId, line, ts: nowTs() };
  checkRoom(mine, entry, limits);
  checkEntry(base, mine, entry);
  return append(base, mine, partnersId, entry);
}

async function writeEnding(base, held, { signed, session, limits }, action, extraCitations) {
  const { heldAll, mine, word, partnersId } = await prepare(base, held);
  // the base's own fields come AFTER what the client sent, so nothing a client sends can replace them (D177 (2))
  const entry = { ...signed, ...word, type: 'partner', action, base_id: base.baseId, ts: nowTs() };
  checkRoom(mine, entry, limits);
  const before = buildFacts(heldAll);
  needHeld(before, [signed.line, signed.by_home, ...extraCitations]);
  checkEntry(base, mine, entry);
  const line = before.entryOfCitation(signed.line)?.block.body;
  if (!line || line.action !== 'accepted') refuse('no-line', W.W12);
  if (!before.model.lineStands(line.from_base_id, line.base_id)) refuse('no-line', W.W12);
  const m = buildFacts(heldAll, { candidate: { baseId: base.baseId, body: entry, session } });
  const verdict = m.model.judgment(m.candidateSeqs[action === 'withdrawn' ? 'withdraw' : 'cut']);
  if (!verdict.ok) refuseFor(verdict.failed);
  return append(base, mine, partnersId, entry);
}

export const writeWithdrawn = (base, held, options) => writeEnding(base, held, options, 'withdrawn', []);

export const writeCut = (base, held, { signed, ...rest }) => {
  return writeEnding(base, held, { signed, ...rest }, 'cut', [signed.evidence_1, signed.evidence_2, signed.reach]);
};
