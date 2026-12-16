import { readHeldBase } from './held-logs.js';
import { checkWitnessProofs } from './witness-proof.js';
import { FORK_NODE } from './answer-lines.js';
import { plain } from './query.js';

// Step 17.5d.2a: a witness's name, a witness's message and a base's name come from other logs. They are
// given to the window and to the room's view through `plain`, the one rule of src/query.js, so that they cannot
// flip, hide or end a line. Only what is shown is cleaned: the words read from the logs, their order and their
// proofs are not changed.
const shown = (text) => (typeof text === 'string' ? plain(text) : text);

// The pieces of the node view (step 8,; the witness words, step 17.2) that the window's
// own nodes and the nodes of a room (step 17.3b.2) are shown with, so that both show the same
// words in the same way. Everything here is a pure reading of logs that were already checked: it writes
// nothing and trusts nothing it has not been given checked.

export const shortOf = (id) => id.slice(0, 8);

// The name of a base this device holds the identity of, else the first 8 characters of its Base ID.
// C4 (F26): whether this device holds a name for the base (otherwise baseNameOf gives the first 8 characters).
export function baseIsNamed(dir, baseId) {
  try {
    const name = readHeldBase(dir, baseId)?.identity?.[0]?.body?.name;
    return typeof name === 'string' && name !== '';
  } catch {
    return false;
  }
}

export function baseNameOf(dir, baseId) {
  try {
    const name = readHeldBase(dir, baseId)?.identity?.[0]?.body?.name;
    return typeof name === 'string' && name !== '' ? plain(name) : shortOf(baseId);
  } catch {
    return shortOf(baseId);
  }
}

// The proof a witness entry carries: the base whose receipt or stamp is in it, and only when the signatures check now;
// never a trust mark for an entry that does not check (Safety 6).
export function proofOfWord(body) {
  const kind = body.receipt_base !== undefined ? 'receipt' : (body.stamp_base !== undefined ? 'stamp' : null);
  if (kind === null || checkWitnessProofs(body).ok !== true) return null;
  return { kind, baseId: kind === 'receipt' ? body.receipt_base : body.stamp_base };
}

// Every witness word about one node in the given logs (arrays of blocks). `replaced` is true for a word that is not the
// highest seq of its witness node for this observed node: seq, never ts. A pure read; nothing is counted.
// Sorted by witness node id, then seq.
export function wordsAbout(logs, observedNodeId, { withProof = false } = {}) {
  const words = [];
  for (const blocks of logs) {
    const mine = blocks
      .filter((b) => b.body?.type === 'witness' && b.body.observed_node_id === observedNodeId)
      .map((b) => ({
        witnessNodeId: b.body.node_id, seq: b.body.seq, ts: b.body.ts, word: b.body.word, message: b.body.message,
        signal: b.body.signal,
        ...(withProof ? { proof: proofOfWord(b.body) } : {}),
      }));
    const latest = Math.max(-1, ...mine.map((w) => w.seq));
    for (const w of mine) words.push({ ...w, replaced: w.seq !== latest });
  }
  const byId = (p, q) => (p.witnessNodeId < q.witnessNodeId ? -1 : p.witnessNodeId > q.witnessNodeId ? 1 : 0);
  return words.sort((p, q) => byId(p, q) || p.seq - q.seq);
}

// The words as the node view draws them: the witness by name, the proof by the base's name. `nameOf(nodeId)` gives the
// name of a witness node, `baseName(baseId)` the name of a base.
export function wordViews(words, nameOf, baseName) {
  return words.map((w) => {
    const proof = w.proof === null || w.proof === undefined
      ? null : { kind: w.proof.kind, baseName: shown(baseName(w.proof.baseId)) };
    const word = {
      word: w.word, from: shown(nameOf(w.witnessNodeId)), ts: w.ts, message: shown(w.message),
      replaced: w.replaced === true, proof,
    };
    if (typeof w.signal === 'string' && /:[0-9]+$/.test(w.signal)) word.signal = Number(w.signal.split(':')[1]);
    return word;
  });
}

// The name of a node from its own register entry (its description), else the first 8 characters of its id.
export function nameFromBlocks(nodeId, blocks) {
  const register = blocks?.[0]?.body;
  const named = register?.type === 'register' && typeof register.description === 'string';
  return named ? register.description : shortOf(nodeId);
}

const text = (v) => typeof v === 'string';

// The node view of one log: { ok: true, node } as the window draws it, or { ok: false, error }. `blocks`
// and `valid` are what a check of the log gave; `log` is 'operational' or 'commons'; `witnessWords` is
// already drawn (wordViews).
export function nodeViewOf({ blocks, valid, nodeId, log, inLibrary, witnessWords, forked = false, patterns = null }) {
  if (blocks.length === 0) return { ok: false, error: 'node: is not registered' };
  const reg = blocks[0].body;
  // Location is optional since: left out is fine, present but not text is unreadable.
  if (reg?.type !== 'register' || !['node_type', 'description', 'curation', 'ts'].every((k) => text(reg[k]))
    || (reg.location !== undefined && !text(reg.location))) {
    return { ok: false, error: 'node: registration cannot be read' };
  }
  const registration = { nodeType: reg.node_type, description: reg.description };
  if (text(reg.location)) registration.location = reg.location;
  if (text(reg.contact)) registration.contact = reg.contact;
  registration.curation = reg.curation;
  if (text(reg.built_from)) registration.builtFrom = reg.built_from;
  registration.ts = reg.ts;
  const retiredAt = blocks.findIndex((b) => b.body?.type === 'signal' && b.body.signal_type === 'retired');
  const signals = [];
  blocks.forEach((b, i) => {
    const s = b.body;
    if (i === 0 || s?.type !== 'signal' || !text(s.signal_type) || !text(s.message) || !text(s.ts)) return;
    const signal = { seq: i, ts: s.ts, type: s.signal_type, message: s.message };
    if (text(s.successor_node_id)) signal.successorShortId = s.successor_node_id.slice(0, 8);
    signal.afterRetirement = retiredAt !== -1 && i > retiredAt;
    signals.push(signal);
  });
  signals.reverse(); // newest first, by position in the log
  const node = {
    log,
    shortId: shortOf(nodeId),
    logCheck: valid ? 'PASS' : 'FAILED',
    retired: retiredAt !== -1,
    inLibrary,
    registration,
    signals,
    witnessWords,
  };
  // step 17.3b.4: two versions of this log were seen; a warning only, the copy held is the first seen
  if (forked === true) node.forkWarning = FORK_NODE;
  // step 17.4b: the counts of src/patterns.js, only when the caller gives them (a node with no signal has none)
  if (patterns !== null && typeof patterns === 'object') node.patterns = patterns;
  return { ok: true, node };
}
