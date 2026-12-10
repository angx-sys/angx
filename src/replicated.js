import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logKeyFromNodeId } from './derivation.js';

// The list of log keys to replicate, kept in sync.json in the data folder (D77, D80).
// It holds public keys only, never a seed. A missing or damaged file reads as an empty list.

// The owner's sentences, exactly as in D87 (e).
export const REPLICATE_BAD_KEY = 'Nothing was replicated. A log key is 64 characters: 0 to 9 and a to f, lowercase.';
export const REPLICATE_OWN_KEY = 'Nothing was replicated because that key belongs to one of your own logs.';

const FILE = 'sync.json';

export function isLogKey(key) {
  return typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
}

// sync.json is { replicated: [...] } and, once a design copy is kept (step 14.4), also { designs: [...] }: the ids
// of the designs of other people that this folder keeps. Each list is read and written without losing the other.
// A file with no design copy is exactly the old file.
function readFile(dir) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, FILE), 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function listOf(list) {
  if (!Array.isArray(list) || !list.every(isLogKey)) return [];
  return list;
}

// The limits for a replicated node log (D150 (10)): the same numbers as for a design (src/design-copy.js).
export const MAX_NODE_ENTRIES = 10000;
export const MAX_NODE_BYTES = 64 * 1024 * 1024;

// design_lengths (step 14A.5, D147 (9b)): { <design id>: the number of entries that were checked when the copy was
// kept or last refreshed }. An entry counts only for an id in the designs list and only as a whole number from 1.
// Written only when a design is kept; an old file without it reads as no lengths.
function lengthsOf(raw, designs) {
  const out = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const id of designs) {
    const n = raw[id];
    if (Number.isInteger(n) && n >= 1) out[id] = n;
  }
  return out;
}

function writeFile(dir, replicated, designs, lengths) {
  const out = { replicated };
  if (designs.length > 0) {
    out.designs = designs;
    const kept = lengthsOf(lengths, designs);
    if (Object.keys(kept).length > 0) out.design_lengths = kept;
  }
  writeFileSync(path.join(dir, FILE), JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
}

export function readReplicated(dir) {
  return listOf(readFile(dir).replicated);
}

export function writeReplicated(dir, keys) {
  const file = readFile(dir);
  writeFile(dir, keys, listOf(file.designs), file.design_lengths);
}

// The design ids this folder keeps a copy of (D144 C13). A missing or damaged list reads as empty.
export function readHeldDesigns(dir) {
  return listOf(readFile(dir).designs);
}

// The recorded length of each kept design that has one; none for an old file.
export function readHeldDesignLengths(dir) {
  const file = readFile(dir);
  return lengthsOf(file.design_lengths, listOf(file.designs));
}

export function writeHeldDesigns(dir, ids, lengths = readHeldDesignLengths(dir)) {
  writeFile(dir, listOf(readFile(dir).replicated), ids, lengths);
}

// The owner's sentence of 2026-11-08 (step 14.4): a key that is a design this folder already keeps.
export const REPLICATE_HELD_DESIGN = 'Nothing was replicated because that key is a design, '
  + 'and this client already keeps a copy of it.';

// Step 17.3b.2 (D217): one node saved to replicate from its typed id, the way `sync --replicate` saves a log key, with
// the same refusals and the same sentences (nothing new is worded). The id is the node id, 64 lowercase hex characters;
// the log it names is worked out from it. `store` is an open Store. Starts no network. Never throws for a refusal:
// { ok: true } or { ok: false, sentence }.
export async function replicateNodeId(store, typed) {
  const id = typeof typed === 'string' ? typed.trim().toLowerCase() : '';
  if (!isLogKey(id)) return { ok: false, sentence: REPLICATE_BAD_KEY };
  try {
    await store.addReplicated(logKeyFromNodeId(id));
    return { ok: true };
  } catch (e) {
    if ([REPLICATE_BAD_KEY, REPLICATE_OWN_KEY, REPLICATE_HELD_DESIGN].includes(e?.message)) {
      return { ok: false, sentence: e.message };
    }
    throw e;
  }
}
