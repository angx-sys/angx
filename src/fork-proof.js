import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { blockFromBytes, canonicalize } from './log.js';
import { verify } from './crypto.js';

// The record of a fork (step 16.4, D199; D161 (3)). A client keeps the logs it holds of other people
// (src/held-logs.js); a log that comes later and differs from the held one at a number the client already holds is a
// FORK: two different entries, both signed by the one key of the log, at the same number. The held copy stays (the
// first one seen), and the two conflicting entries are kept as a proof that checks offline, with no copy of the second
// version. A proof is a plain file, one for each log, owner-only, with a size cap. Nothing here changes who counts,
// and nothing here is ever sent.
// A log that only grows, with the held blocks as its first blocks, is no fork (`forkAt` says -1).

const HEX64 = /^[0-9a-f]{64}$/;
const HEXTEXT = /^(?:[0-9a-f]{2})+$/;
const FILE = /^([0-9a-f]{64})\.json$/;
export const MAX_PROOF_BYTES = 1024 * 1024;
export const DEFAULT_MAX_FOLDER_BYTES = 16 * 1024 * 1024;
const PREFIX = Buffer.from('angx/entry/v1\x00');

const sameBytes = (a, b) => Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)) === 0;
const toHex = (block) => Buffer.from(block.bytes).toString('hex');

// The number of the first entry at which two block lists differ, over the numbers both hold; -1 when one is the start
// of the other (an ordinary update, or a copy that is the same or shorter).
export function forkAt(held, next) {
  const common = Math.min(held.length, next.length);
  for (let i = 0; i < common; i++) if (!sameBytes(held[i], next[i])) return i;
  return -1;
}

// The proof of the fork between two block lists of the log `id`, or null when there is no fork or the two entries
// do not check as a proof.
export function makeProof(id, held, next) {
  const n = forkAt(held, next);
  if (n < 0) return null;
  const proof = { id, n, first: toHex(held[n]), second: toHex(next[n]) };
  return checkProof(proof) ? proof : null;
}

// One entry as written by its key: readable, the number given, the key of the log, the signature on the canonical
// body, and the bytes exactly the canonical encoding (ENTRY-FORMAT section 1). Never throws.
function signedEntry(id, n, text) {
  try {
    if (typeof text !== 'string' || !HEXTEXT.test(text)) return null;
    const block = blockFromBytes(Buffer.from(text, 'hex'));
    const { body, sig } = block;
    if (body === null || typeof sig !== 'string' || body.node_id !== id || body.seq !== n) return null;
    const message = Buffer.concat([PREFIX, Buffer.from(canonicalize(body), 'utf8')]);
    if (!verify(id, message.toString('hex'), sig)) return null;
    const canonical = Buffer.from(canonicalize({ body, sig }), 'utf8');
    return block.bytes.equals(canonical) ? block : null;
  } catch {
    return null;
  }
}

// True only for exactly { id, n, first, second }: two different entries with the number n, both signed by the key id.
export function checkProof(proof) {
  try {
    if (proof === null || typeof proof !== 'object' || Array.isArray(proof)) return false;
    if (Object.keys(proof).sort().join() !== 'first,id,n,second') return false;
    if (typeof proof.id !== 'string' || !HEX64.test(proof.id)) return false;
    if (!Number.isSafeInteger(proof.n) || proof.n < 0) return false;
    if (proof.first === proof.second) return false;
    return [proof.first, proof.second].every((text) => signedEntry(proof.id, proof.n, text) !== null);
  } catch {
    return false;
  }
}

function folderBytes(folder) {
  if (!existsSync(folder)) return 0;
  return readdirSync(folder).reduce((sum, name) => {
    try { return sum + statSync(path.join(folder, name)).size; } catch { return sum; }
  }, 0);
}

// Keeps a proof in `folder` as <log id>.json, owner-only, once for each log: a log that already has a proof keeps the
// first one. { noted: true }, or { noted: false, why } with why 'invalid' (does not check), 'have' (a proof of this
// log is kept already), 'big' (one proof past its size) or 'cap' (the folder would pass its cap). The held copy is
// kept whatever this says.
export function noteFork(folder, proof, { maxBytes = DEFAULT_MAX_FOLDER_BYTES } = {}) {
  if (!checkProof(proof)) return { noted: false, why: 'invalid' };
  const file = path.join(folder, `${proof.id}.json`);
  if (existsSync(file)) return { noted: false, why: 'have' };
  const text = JSON.stringify({ id: proof.id, n: proof.n, first: proof.first, second: proof.second });
  if (Buffer.byteLength(text) > MAX_PROOF_BYTES) return { noted: false, why: 'big' };
  if (folderBytes(folder) + Buffer.byteLength(text) > maxBytes) return { noted: false, why: 'cap' };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
  return { noted: true };
}

// Every proof kept in `folder` that checks again now: a Map of log id -> proof. A link, a file that is too big, one
// that is not JSON, one that does not check, and one whose name is not the id it holds are as if they were not there.
export function readForkFolder(folder) {
  const found = new Map();
  if (!existsSync(folder)) return found;
  for (const name of readdirSync(folder)) {
    const id = FILE.exec(name)?.[1];
    if (id === undefined) continue;
    try {
      const file = path.join(folder, name);
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_PROOF_BYTES) continue;
      const proof = JSON.parse(readFileSync(file, 'utf8'));
      if (checkProof(proof) && proof.id === id) found.set(id, proof);
    } catch { /* not there */ }
  }
  return found;
}
