import { deriveBaseSigner } from './derivation.js';
import { Log } from './log.js';
import { signLine, LINE_LABELS, consentBody } from './line-proof.js';
import {
  buildFacts as buildFactsRead, buildFactsForWrite, blockHash, citationOf,
} from './partners-facts.js';
import { MAX_BASE_LOG_ENTRIES, MAX_BASE_LOG_BYTES } from './partners.js';

// The collection writers (step 15.6; D171; ENTRY-FORMAT 17 and 18). The BASE'S side, with the base's own
// collection key:
// `added`, `removed` and `retired`, and the base's own command, `applyMoveRule`, which applies the move rule once and
// stops (D120 (d): a plain command first, a service later). Each writer asks the rules model about the entry before it
// writes it (src/partners-facts.js; rule 27), so the writer and the model cannot drift: it appends one entry or writes
// nothing. Every node is judged on its own scoped facts (the node, the witnesses that spoke about it, and what the
// lines of the held bases cite), never the whole room. The STEWARD'S side is `signConsent` and the consent text (the
// Steward Sig, ENTRY-FORMAT 17.5); the road that carries a signature to a base is open for 15A.1 (D171 (1)).
// `readCollection` is the reader result: plain data, one answer per entry, "checked" and no stronger word (D38,
// Safety 6).
// No date and no clock judges anything (C-5): the only "now" is what the caller holds. The sentences are W1 to W12 and
// W19 to W26 of D171, approved by the owner. A refusal whose code is not in the table carries its code as its message.

const N = ' Nothing was written.';
const W = {
  W1: `This base is retired.${N}`,
  W2: `This node is already in this base's hall.${N}`,
  W3: `This node is not in this base's hall.${N}`,
  W4: `The "real" this node has are not enough to put it in this base's hall.${N}`,
  W5: `The words that put this node in this hall have not changed.${N}`,
  W6: `This base holds no copy of this node.${N}`,
  W7: `This node needs its steward's signature first.${N}`,
  W8: 'steward_sig: the signature does not check',
  W9: `This base does not hold a log it needs to check this.${N}`,
  W10: `This base's own logs do not match each other.${N}`,
  W11: "successor_base_id: must not be the key of one of the base's own logs",
  W12: `This base's collection log is full.${N}`,
};
export const SENTENCES = Object.freeze(W);

const CONSENT = Object.freeze({
  first: 'This base needs your signature to add your node.',
  facts: 'Two witnesses said "real" about your node.',
  once: 'Your signature is good for this one addition only.',
  permanent: 'Signing is permanent.',
  leaves: 'The node leaves this hall only when those witnesses change their word.',
  question: 'Sign this? Type yes or no: ',
});

// What a steward is shown before he signs a consent (W19 to W26 of D171); nothing prints it until 15A.
export function consentText({ nodeName, baseId }) {
  return {
    lines: [
      CONSENT.first, `Node: ${nodeName}`, `Base: ${baseId}`, CONSENT.facts, CONSENT.once, CONSENT.permanent,
      CONSENT.leaves,
    ],
    question: CONSENT.question,
  };
}

// The steward's client signs with the node's own key (ENTRY-FORMAT 17.5); good for that one addition.
export function signConsent({ seedHex, baseId, targetNodeId, real_1: real1, real_2: real2 }) {
  return signLine(seedHex, LINE_LABELS.consent, consentBody({
    base_id: baseId, target_node_id: targetNodeId, real_1: real1, real_2: real2,
  }));
}

// the model's failure codes, and the approved sentence each one gets
const SENTENCE_OF = {
  'after-retirement': W.W1, 'retired-twice': W.W1, 'added-already-in': W.W2, 'removed-not-in': W.W3,
  'added-rule-not-met': W.W4, 'removed-rule-met': W.W5, 'consent-missing': W.W7, 'consent-bad': W.W8,
  'partners-word-wrong': W.W10,
};
// which failure is reported when a judgment fails in several ways: the first of this list that is present
const PRIORITY = [
  'after-retirement', 'retired-twice', 'removed-not-in', 'added-already-in', 'consent-bad', 'consent-missing',
  'added-rule-not-met', 'removed-rule-met', 'partners-word-wrong',
];

export class CollectionRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CollectionRefusal';
    this.code = code;
  }
}
const refuse = (code, message) => {
  throw new CollectionRefusal(code, message ?? SENTENCE_OF[code] ?? code);
};
// the writers' use of the model (step 17.8): too many facts refuse with the write sentence; `readCollection` is a read
const buildFacts = (held, options) => buildFactsForWrite(held, options, refuse);
function refuseFor(failed) {
  refuse(PRIORITY.find((c) => failed.includes(c)) ?? failed[0]);
}

const nowTs = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const MAX_PAIR_TRIES = 200;
const NO_CITATION = `${'0'.repeat(64)}:0:${'0'.repeat(64)}`;
const CITATION = /^[0-9a-f]{64}:(0|[1-9][0-9]*):[0-9a-f]{64}$/;
const lastAdded = (blocks, target) => {
  return blocks.filter((b) => b.body.action === 'added' && b.body.target_node_id === target).at(-1);
};
const idOf = (citation) => String(citation).split(':')[0];
const seqOf = (citation) => Number(String(citation).split(':')[1]);

// ---------- what a writer holds ----------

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
  // the declared word (ENTRY-FORMAT 17.4): the base's own partner log as it is now
  const word = { partners_length: partners.blocks.length };
  if (partners.blocks.length > 0) word.partners_head = blockHash(partners.blocks.at(-1).bytes);
  const retired = collection.blocks.some((b) => b.body.action === 'retired');
  return { heldAll, mine, word, retired, collectionId, partnersId };
}

// What one judgment needs and no more: the node, the witnesses that spoke about it, and the node logs that the lines of
// the held bases (and the hall entries those cite) rest on. The model is slow on a whole room (probe of step 15.6),
// and by
// P-2 a judgment equals the judgment on its own past alone, so nothing else is needed.
export function scopeHeld(held, target) {
  const nodeLogs = new Map();
  for (const blocks of held.nodes ?? []) {
    const id = blocks[0]?.body?.node_id;
    if (id !== undefined) nodeLogs.set(id, blocks);
  }
  const collections = new Map();
  const partnerLogs = [];
  for (const b of held.bases ?? []) {
    collections.set(b.collectionId, b.collection);
    partnerLogs.push(b.partners);
  }
  const need = new Set();
  const queue = [];
  const take = (id) => {
    if (nodeLogs.has(id) && !need.has(id)) {
      need.add(id);
      queue.push(id);
    }
  };
  // a citation: into a node log (take it) or into a collection log (an `added` entry rests on its two "real")
  const trace = (citation) => {
    if (typeof citation !== 'string' || !CITATION.test(citation)) return;
    take(idOf(citation));
    const entry = collections.get(idOf(citation))?.[seqOf(citation)]?.body;
    if (entry?.action === 'added') {
      take(entry.target_node_id);
      trace(entry.real_1);
      trace(entry.real_2);
    }
  };
  take(target);
  for (const [id, blocks] of nodeLogs) {
    if (blocks.some((b) => b.body?.type === 'witness' && b.body.observed_node_id === target)) take(id);
  }
  for (const blocks of partnerLogs) {
    for (const block of blocks) {
      for (const value of Object.values(block.body)) trace(value);
      for (const key of ['proposer_node_id', 'accepter_node_id', 'by_node_id']) take(block.body[key]);
    }
  }
  while (queue.length > 0) {
    for (const block of nodeLogs.get(queue.pop())) for (const value of Object.values(block.body)) trace(value);
  }
  return {
    ...held,
    nodes: [...need].map((id) => nodeLogs.get(id)),
    copies: (held.copies ?? []).filter((c) => c.node === target),
    checkins: (held.checkins ?? []).filter((c) => need.has(c.node)),
    stewards: Object.fromEntries(Object.entries(held.stewards ?? {}).filter(([node]) => need.has(node))),
  };
}

function checkRoom(mine, entry, limits) {
  const maxEntries = limits?.maxEntries ?? MAX_BASE_LOG_ENTRIES;
  const maxBytes = limits?.maxBytes ?? MAX_BASE_LOG_BYTES;
  const used = mine.collection.reduce((sum, b) => sum + b.bytes.length, 0);
  // the entry's own size, with room for what Log adds (node_id, seq, prev, the signature)
  const size = used + Buffer.byteLength(JSON.stringify(entry)) + 400;
  if (mine.collection.length >= maxEntries || size > maxBytes) refuse('log-full', W.W12);
}

const needHeld = (m, citations) => {
  if (citations.some((c) => c !== undefined && !m.isHeld(c))) refuse('log-not-held', W.W9);
};

// the format and the signatures, with the same code that signs the entry (Log); nothing is signed or written
function checkEntry(base, mine, entry) {
  const signer = deriveBaseSigner(base.seed, 'base/collection');
  const log = new Log(signer.pub, signer.sec);
  log.hydrate(mine.collection);
  log.check(entry);
}

async function commit(base, ctx, entry) {
  await base.append('base/collection', entry);
  const blocks = (await base.readLog('base/collection')).blocks;
  return { citation: citationOf(ctx.collectionId, blocks.length - 1, blocks.at(-1)), entry: blocks.at(-1).body };
}

// ask the model about an entry as if it were written. An `added` entry is accepted only if it is judged right on its
// own past AND the node sits in the hall now, on everything held (the rule is live, D119 (6)).
function judge(heldAll, baseId, entry, { target, assumeConsent = false } = {}) {
  const candidate = { baseId, log: 'collection', body: entry, consent: assumeConsent ? 'ok' : undefined };
  const m = buildFacts(heldAll, { candidate });
  const verdict = m.model.judgment(m.candidateSeqs[entry.action]);
  if (verdict.ok && entry.action === 'added' && !m.model.sitsInHall(target, baseId)) {
    return { ok: false, failed: ['added-rule-not-met'] };
  }
  return verdict;
}

// ---------- the pair of "real" (fixed order: witness id, then entry number) ----------

function realsAbout(scoped, target) {
  const found = [];
  for (const blocks of scoped.nodes ?? []) {
    const witness = blocks[0]?.body?.node_id;
    blocks.forEach((block, i) => {
      const b = block.body;
      if (b.type === 'witness' && b.word === 'real' && b.observed_node_id === target && witness !== target) {
        found.push({ witness, seq: i, citation: citationOf(witness, i, block) });
      }
    });
  }
  return found.sort((x, y) => (x.witness < y.witness ? -1 : x.witness > y.witness ? 1 : x.seq - y.seq));
}

function findPair(scoped, ctx, base, target) {
  const reals = realsAbout(scoped, target);
  let tries = 0;
  for (let i = 0; i < reals.length; i += 1) {
    for (let j = i + 1; j < reals.length; j += 1) {
      if (reals[i].witness === reals[j].witness) continue;
      if ((tries += 1) > MAX_PAIR_TRIES) return null;
      const entry = {
        type: 'collection', action: 'added', base_id: base.baseId, target_node_id: target,
        real_1: reals[i].citation, real_2: reals[j].citation, ...ctx.word,
      };
      if (judge(scoped, base.baseId, entry, { target, assumeConsent: true }).ok) return [entry.real_1, entry.real_2];
    }
  }
  return null;
}

// ---------- the plans: what would be written, checked, with nothing written ----------

// The context of one judgment. With no `loadNodes` it is the base's own logs put beside what the caller holds. With one
// (step 15.7, D172 (6)) the node logs this judgment needs are fetched now, for this target, against the bases held (the
// base's own among them); `given` is a context the caller already made and is reused so a pass reads the base's own
// logs once.
async function contextFor(base, held, target, given) {
  if (held.loadNodes === undefined) return given ?? prepare(base, held);
  const fresh = given ?? await prepare(base, held);
  const nodes = await held.loadNodes(target, fresh.heldAll.bases);
  return { ...fresh, heldAll: { ...fresh.heldAll, nodes } };
}

async function planAdded(base, held, {
  target, real_1: real1, real_2: real2, stewardSig, limits, offer = false, ctx: given,
}) {
  const ctx = await contextFor(base, held, target, given);
  if (ctx.retired) refuse('retired', W.W1);
  if (!(held.copies ?? []).some((c) => c.node === target && c.base === base.baseId)) refuse('no-copy-of-node', W.W6);
  const scoped = scopeHeld(ctx.heldAll, target);
  // cheap first: two "real" of two different witnesses are the least any entry can rest on; fewer need no model run
  const witnesses = new Set(realsAbout(scoped, target).map((r) => r.witness));
  if (real1 === undefined && real2 === undefined && witnesses.size < 2) refuse('added-rule-not-met', W.W4);
  // a node that already stands in is told so, whatever "real" it has: asked of the model with two citations of nothing
  const probe = {
    type: 'collection', action: 'added', base_id: base.baseId, target_node_id: target, real_1: NO_CITATION,
    real_2: `${'1'.repeat(64)}:0:${'1'.repeat(64)}`, ...ctx.word,
  };
  if (judge(scoped, base.baseId, probe, { target, assumeConsent: true }).failed.includes('added-already-in')) {
    refuse('added-already-in', W.W2);
  }
  let pair;
  if (real1 !== undefined || real2 !== undefined) {
    needHeld(buildFacts(scoped), [real1, real2]);
    pair = [real1, real2];
  } else {
    pair = findPair(scoped, ctx, base, target);
  }
  if (pair === null) refuse('added-rule-not-met', W.W4);
  if (offer) return { real_1: pair[0], real_2: pair[1] };
  const entry = {
    type: 'collection', action: 'added', base_id: base.baseId, target_node_id: target, real_1: pair[0], real_2: pair[1],
    ...ctx.word, ...(stewardSig === undefined ? {} : { steward_sig: stewardSig }), ts: nowTs(),
  };
  checkRoom(ctx.mine, entry, limits);
  const verdict = judge(scoped, base.baseId, entry, { target });
  if (!verdict.ok) refuseFor(verdict.failed);
  checkEntry(base, ctx.mine, entry);
  return { entry, ctx };
}

// the later words of the two witnesses an `added` entry cited, then the withdrawals and cuts of the held bases
function candidateWhys(scoped, standing) {
  const whys = [];
  for (const cited of [standing.real_1, standing.real_2]) {
    const blocks = (scoped.nodes ?? []).find((b) => b[0]?.body?.node_id === idOf(cited));
    const later = blocks?.findIndex((block, i) => i > seqOf(cited) && block.body.type === 'witness'
      && block.body.observed_node_id === standing.target_node_id && block.body.word !== 'real');
    if (later !== undefined && later >= 0) whys.push(citationOf(idOf(cited), later, blocks[later]));
  }
  for (const b of scoped.bases ?? []) {
    b.partners.forEach((block, i) => {
      if (block.body.action === 'withdrawn' || block.body.action === 'cut') {
        whys.push(citationOf(b.partnersId, i, block));
      }
    });
  }
  return whys;
}

async function planRemoved(base, held, { target, limits, ctx: given }) {
  const ctx = await contextFor(base, held, target, given);
  if (ctx.retired) refuse('retired', W.W1);
  const standing = lastAdded(ctx.mine.collection, target);
  if (standing === undefined) refuse('removed-not-in', W.W3);
  const scoped = scopeHeld(ctx.heldAll, target);
  const whys = candidateWhys(scoped, standing.body);
  let firstFailure = null;
  for (const why of whys.length > 0 ? whys : [NO_CITATION]) {
    const entry = {
      type: 'collection', action: 'removed', base_id: base.baseId, target_node_id: target, why, ts: nowTs(),
    };
    const verdict = judge(scoped, base.baseId, entry, { target });
    if (verdict.ok) {
      checkRoom(ctx.mine, entry, limits);
      checkEntry(base, ctx.mine, entry);
      return { entry, ctx };
    }
    firstFailure ??= verdict.failed;
  }
  return refuseFor(firstFailure);
}

async function planRetired(base, held, { successor, limits }) {
  const ctx = await prepare(base, held);
  if (ctx.retired) refuse('retired', W.W1);
  if (successor !== undefined && successor === ctx.partnersId) refuse('successor-own-key', W.W11);
  const entry = {
    type: 'collection', action: 'retired', base_id: base.baseId, ...ctx.word,
    ...(successor === undefined ? {} : { successor_base_id: successor }), ts: nowTs(),
  };
  checkRoom(ctx.mine, entry, limits);
  const verdict = judge({ bases: ctx.heldAll.bases }, base.baseId, entry);
  if (!verdict.ok) refuseFor(verdict.failed);
  checkEntry(base, ctx.mine, entry);
  return { entry, ctx };
}

// ---------- the writers ----------

// `held`: { bases, nodes, stewards, checkins, copies } as for the partner writers; `copies` are the copies the room
// of THIS base holds ({node, base, session}). `target` is a node id. `real_1` and `real_2` are given only for a node
// that signed a consent (the pair it signed); otherwise the base picks the pair itself.
export async function addNode(base, held, options) {
  const { entry, ctx } = await planAdded(base, held, options);
  return commit(base, ctx, entry);
}

// the pair of "real" a steward of a consent-required node would be asked to sign (nothing is written)
export async function consentOffer(base, held, options) {
  return planAdded(base, held, { ...options, offer: true });
}

export async function removeNode(base, held, options) {
  const { entry, ctx } = await planRemoved(base, held, options);
  return commit(base, ctx, entry);
}

export async function retireBase(base, held, options = {}) {
  const { entry, ctx } = await planRetired(base, held, options);
  return commit(base, ctx, entry);
}

// ---------- the base's own command ----------

// Applies the move rule once and stops. Removals first, then additions; it writes every one the rule calls for
// (the base steward chooses nobody, D171 (5)); `dry` only reports. A node that does not qualify is skipped with its
// code, never an error. A consent-required node with no signature handed in
// (`stewardSigs[nodeId] = {real_1, real_2, sig}`) waits.
//
// Step 15.7 (D172 (6) (7)): optional inputs, none of which change a judgment; without them it behaves as before.
//   among       the node ids to look at (all others are left alone)
//   index       the quick filter: { realWitnesses(node), hasLaterWord(witness, node, seq) } (src/hall-update.js), so a
//               node with fewer than two witnesses who said "real", and a standing node no cited witness has changed
//               a word about and no withdrawal or cut can touch, are skipped without reading a log or running the model
//   budget      the most judgments this call makes; what it did not reach comes back as `leftover`, with `judged`
//   memory      a Map: a node judged and refused is not judged again until what the judgment rested on has changed
//               (the base's own collection and partner logs, as they are now, and `worldFp`, which the caller makes
//               from everything else)
//   yieldTurn   awaited before each judgment, so the event loop gets a turn
// `held.loadNodes(target, bases)` may stand in for `held.nodes`: the node logs one judgment needs, fetched when needed.
const headOf = (blocks) => (blocks.length === 0 ? '-' : blockHash(blocks.at(-1).bytes));
const isEnding = (x) => x.body.action === 'withdrawn' || x.body.action === 'cut';
const endingsIn = (bases) => bases.some((b) => b.partners.some(isEnding));

export async function applyMoveRule(base, held, {
  stewardSigs = {}, dry = false, limits, among, index, budget, memory, worldFp = '', yieldTurn,
} = {}) {
  let ctx = await prepare(base, held);
  if (ctx.retired) refuse('retired', W.W1);
  const start = ctx;
  const wanted = among === undefined ? null : new Set(among);
  const state = new Map(); // node -> its latest action in the log
  for (const b of start.mine.collection) {
    if (b.body.action === 'added' || b.body.action === 'removed') state.set(b.body.target_node_id, b.body.action);
  }
  const result = { removed: [], added: [], skipped: [] };
  const left = [];
  let judged = 0;
  const removedNow = new Set();
  const fingerprint = () => `${headOf(ctx.mine.collection)}|${headOf(ctx.mine.partners)}|${worldFp}`;
  const spent = () => budget !== undefined && judged >= budget;
  // true if the node may be judged now; false if it was already judged on exactly these facts, or the budget is spent
  const turn = async (node) => {
    if (spent()) { left.push(node); return false; }
    judged += 1;
    if (yieldTurn) await yieldTurn();
    return true;
  };
  const refresh = async () => { ctx = await prepare(base, held); };
  let endings = null;
  for (const [node, action] of state) {
    if (action !== 'added' || (wanted !== null && !wanted.has(node))) continue;
    // cheap first: with no later word of a cited witness and no withdrawal or cut held, nothing has changed, and a
    // model run costs more the longer the hall (probe of step 15.6: 171 ms at 400 entries, 622 ms at 800)
    const standing = lastAdded(start.mine.collection, node);
    if (index === undefined) {
      if (candidateWhys(start.heldAll, standing.body).length === 0) continue;
    } else {
      endings ??= endingsIn(ctx.heldAll.bases);
      const later = [standing.body.real_1, standing.body.real_2]
        .some((c) => index.hasLaterWord(idOf(c), standing.body.target_node_id, seqOf(c)));
      if (!later && !endings) continue;
    }
    const remembered = memory?.get(node);
    if (remembered !== undefined && remembered.fp === fingerprint()) {
      if (remembered.code !== null) result.skipped.push({ node, code: remembered.code });
      continue;
    }
    if (!(await turn(node))) continue;
    const at = fingerprint();
    try {
      const plan = await planRemoved(base, held, { target: node, limits, ctx });
      if (!dry) {
        await commit(base, plan.ctx, plan.entry);
        await refresh();
        endings = null;
      }
      memory?.delete(node);
      result.removed.push(node);
      removedNow.add(node);
    } catch (e) {
      if (!(e instanceof CollectionRefusal)) throw e;
      memory?.set(node, { fp: at, code: null });
      if (e.code !== 'removed-rule-met' && e.code !== 'removed-not-in') {
        result.skipped.push({ node, code: e.code });
        memory?.set(node, { fp: at, code: e.code });
      }
    }
  }
  const candidates = [...new Set((held.copies ?? []).filter((c) => c.base === base.baseId).map((c) => c.node))];
  for (const node of candidates) {
    if (state.get(node) === 'added' || removedNow.has(node) || (wanted !== null && !wanted.has(node))) continue;
    const signed = stewardSigs[node];
    if (index !== undefined && signed === undefined && index.realWitnesses(node).size < 2) {
      result.skipped.push({ node, code: 'added-rule-not-met' });
      continue;
    }
    const remembered = memory?.get(node);
    if (remembered !== undefined && remembered.fp === fingerprint()) {
      if (remembered.code !== null) result.skipped.push({ node, code: remembered.code });
      continue;
    }
    if (!(await turn(node))) continue;
    const at = fingerprint();
    try {
      const given = signed === undefined
        ? {} : { real_1: signed.real_1, real_2: signed.real_2, stewardSig: signed.sig };
      const plan = await planAdded(base, held, { target: node, limits, ctx, ...given });
      if (!dry) {
        await commit(base, plan.ctx, plan.entry);
        await refresh();
        endings = null;
      }
      memory?.delete(node);
      result.added.push(node);
    } catch (e) {
      if (!(e instanceof CollectionRefusal)) throw e;
      const code = e.code === 'consent-missing' ? 'waiting-for-consent' : e.code;
      result.skipped.push({ node, code });
      memory?.set(node, { fp: at, code });
    }
  }
  if (budget !== undefined) {
    result.judged = judged;
    result.leftover = left;
  }
  return result;
}

// ---------- the reader result ----------

// One answer per entry of a base's collection log, from what the caller holds: { index, action, ok, failed, notHeld }.
// `ok: true` is "checked" (no stronger word, Safety 6); `ok: false` carries the model's failure codes; `ok: null` is
// "not held": a log the entry cites is not held, so nothing is said about it (ENTRY-FORMAT 16.1). The head of a
// declared word is checked here, from real hashes, because the model holds none (ENTRY-FORMAT 17.4).
export function readCollection(held, baseId) {
  const b = (held.bases ?? []).find((x) => x.id === baseId);
  if (b === undefined) refuse('log-not-held', W.W9);
  const m = buildFactsRead(held);
  if (!m.heldIds.has(b.collectionId)) refuse('log-not-held', W.W9);
  return b.collection.map((block, index) => {
    const body = block.body;
    const verdict = m.model.judgment(m.seqOfEntry(b.collectionId, index)) ?? { ok: true, failed: [] };
    const cited = body.action === 'added' ? [body.real_1, body.real_2] : body.action === 'removed' ? [body.why] : [];
    const notHeld = cited.filter((c) => !m.isHeld(c));
    if (notHeld.length > 0) return { index, action: body.action, ok: null, failed: [], notHeld };
    const failed = [...verdict.failed];
    const length = body.partners_length;
    if ((body.action === 'added' || body.action === 'retired') && Number.isInteger(length) && length > 0
      && length <= b.partners.length && body.partners_head !== blockHash(b.partners[length - 1].bytes)
      && !failed.includes('partners-word-wrong')) {
      failed.push('partners-word-wrong');
    }
    return { index, action: body.action, ok: failed.length === 0, failed, notHeld: [] };
  });
}
