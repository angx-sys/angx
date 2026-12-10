import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { blockFromBytes, verifyEntries } from './log.js';
import { makeProof, noteFork, readForkFolder } from './fork-proof.js';

// The node logs a client keeps from the rooms it has left a copy in (step 15A.2, D185 S1 B): the logs of a base's hall
// and of the witnesses behind them, public logs only. One file for each log in held/ inside the data folder, whole and
// owner-only: { "blocks": [<hex of each block>] }. Local only: never served to anyone; since step 17.3b.1
// it goes into a backup (`copyHeld`) and is refreshed by key (src/hall-refresh.js); it is also rebuilt from
// the next check-in. Nothing here is trusted as it lies on disk: a log is checked again (every entry
// against the node's own key) when it is saved and when it is read, and a file that does not check is as
// if it were not there.

export const HELD_DIR = 'held';
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const folderOf = (dir) => path.join(dir, HELD_DIR);

// The text of a kept file, looked at by size first: a file over MAX_FILE_BYTES is not read at all (step 16.8b).
// Throws like readFileSync, so every caller keeps its own `catch` that counts a file it cannot use as not kept.
function readCapped(file) {
  if (statSync(file).size > MAX_FILE_BYTES) throw new Error('kept file too large');
  return readFileSync(file, 'utf8');
}
const fileOf = (dir, id) => path.join(folderOf(dir), `${id}.json`);

// The blocks of a file that is there and checks, else null.
function readOne(dir, id) {
  try {
    const parsed = JSON.parse(readCapped(fileOf(dir, id)));
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.blocks)
      || !parsed.blocks.every((h) => typeof h === 'string' && /^[0-9a-f]+$/.test(h))) return null;
    const blocks = parsed.blocks.map((h) => blockFromBytes(Buffer.from(h, 'hex')));
    return verifyEntries(id, blocks, 'node') ? blocks : null;
  } catch {
    return null;
  }
}

// Keeps each log of `logs` (a Map: node id -> blocks) that checks and is longer than the one kept. Resolves { kept }.
export function saveHeldLogs(dir, logs) {
  let kept = 0;
  let forks = 0;
  for (const [id, blocks] of logs) {
    if (!HEX64.test(id) || !verifyEntries(id, blocks, 'node')) continue;
    const text = JSON.stringify({ blocks: blocks.map((b) => Buffer.from(b.bytes).toString('hex')) });
    if (text.length > MAX_FILE_BYTES) continue;
    const have = readOne(dir, id);
    if (have !== null) {
      // step 16.4 (D199): a log that differs from the held one at a number the client holds is a fork, whatever its
      // length: the held copy stays (first seen) and the two entries are kept as a proof
      const proof = makeProof(id, have, blocks);
      if (proof !== null) {
        noteFork(forksFolder(dir), proof);
        forks += 1;
        continue;
      }
      if (have.length >= blocks.length) continue;
    }
    mkdirSync(folderOf(dir), { recursive: true, mode: 0o700 });
    const temporary = `${fileOf(dir, id)}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, fileOf(dir, id));
    kept += 1;
  }
  return forks === 0 ? { kept } : { kept, forks };
}

// The proofs of forks noted so far (step 16.4, D199): a Map of log id -> proof, each one checked again now. Files in
// held/forks/, owner-only (src/fork-proof.js).
const forksFolder = (dir) => path.join(folderOf(dir), 'forks');
export function readForks(dir) {
  return readForkFolder(forksFolder(dir));
}

// Every log kept that checks: a Map of node id -> blocks.
export function readHeldLogs(dir) {
  const found = new Map();
  if (!existsSync(folderOf(dir))) return found;
  for (const name of readdirSync(folderOf(dir))) {
    const id = name.replace(/\.json$/, '');
    if (!name.endsWith('.json') || !HEX64.test(id)) continue;
    const blocks = readOne(dir, id);
    if (blocks !== null) found.set(id, blocks);
  }
  return found;
}

// The identity and collection logs of the bases a client has visited (step 15A.3a, finding 28 of the owner's run): the
// home hall question compares the halls of every base where a copy was left, and the other bases' halls are not
// reachable from the base being visited. Public logs only, local only, one file for each base in held/bases/, whole and
// owner-only: { "identity": [<hex>], "collection": [<hex>] }. Nothing here is trusted as it lies on disk: the identity
// entry must check against the Base ID and the collection log against the id that entry names, when saved and when
// read; a file that does not check is as if it were not there. A shorter collection log never replaces a longer one.
const BASES_DIR = 'bases';
const baseFileOf = (dir, baseId) => path.join(folderOf(dir), BASES_DIR, `${baseId}.json`);

// Step 16.3 (D196; owner decision 2 A of 2026-11-21): the partner log is kept too, when the caller has it, because
// the walk reads the lines in it; it is checked against the partners id the identity entry names. A file saved
// without one reads back with an empty partner log, and a later save without one keeps what was kept. A shorter
// partner log never replaces a longer one.
function checkedBase(baseId, identity, collection, partners = []) {
  try {
    if (!HEX64.test(baseId) || !verifyEntries(baseId, identity, 'base')) return null;
    const collectionId = identity[0].body.collection_node_id;
    if (!HEX64.test(collectionId) || !verifyEntries(collectionId, collection, 'collection')) return null;
    const partnersId = identity[0].body.partners_node_id;
    if (partners.length > 0) {
      if (!HEX64.test(partnersId) || !verifyEntries(partnersId, partners, 'partners')) return null;
    }
    return { baseId, collectionId, identity, collection, partners };
  } catch {
    return null;
  }
}

// The base's kept logs, or null when none are kept or they do not check.
export function readHeldBase(dir, baseId) {
  try {
    const parsed = JSON.parse(readCapped(baseFileOf(dir, baseId)));
    const toBlocks = (list) => (Array.isArray(list) && list.every((h) => typeof h === 'string' && /^[0-9a-f]+$/.test(h))
      ? list.map((h) => blockFromBytes(Buffer.from(h, 'hex'))) : null);
    const identity = toBlocks(parsed?.identity);
    const collection = toBlocks(parsed?.collection);
    const partners = parsed?.partners === undefined ? [] : toBlocks(parsed.partners);
    return identity === null || collection === null || partners === null
      ? null : checkedBase(baseId, identity, collection, partners);
  } catch {
    return null;
  }
}

// The time each base last answered (milliseconds by this client's own clock), one file: held/heard.json,
// owner-only, { "<Base ID>": <milliseconds> }. It is only a note for "last heard from"; nothing is decided from
// it. A file that cannot be read is no times at all, and an entry that is not a Base ID with a whole number of
// milliseconds is left out.
const HEARD_FILE = 'heard.json';
const heardFileOf = (dir) => path.join(folderOf(dir), HEARD_FILE);
export function readHeard(dir) {
  try {
    const parsed = JSON.parse(readCapped(heardFileOf(dir)));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const found = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (HEX64.test(id) && Number.isSafeInteger(at) && at >= 0) found[id] = at;
    }
    return found;
  } catch {
    return {};
  }
}

function writeHeard(dir, baseId, now) {
  const times = { ...readHeard(dir), [baseId]: now };
  mkdirSync(folderOf(dir), { recursive: true, mode: 0o700 });
  const file = heardFileOf(dir);
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify(times), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
}

// Copies what `fromDir` keeps into `toDir`, for a backup and its restore (step 17.3b.1, D216): the node logs, the bases
// with their partner logs, the proofs of forks and the times answered. Each thing is read from `fromDir` through the
// reader that checks it again (a damaged file, or a log kept under another log's name, is as if it were not there) and
// is saved into `toDir` through the saver that checks it again and keeps the longer copy and the first version seen.
// Nothing is made in `toDir` when there is nothing to copy. Returns how many logs, bases and fork proofs were read and
// checked in `fromDir`.
export function copyHeld(fromDir, toDir) {
  const logs = readHeldLogs(fromDir);
  if (logs.size > 0) saveHeldLogs(toDir, logs);
  let bases = 0;
  for (const id of heldBaseIds(fromDir)) {
    const b = readHeldBase(fromDir, id);
    if (b === null) continue;
    bases += 1;
    saveHeldBase(toDir, id, b.identity, b.collection, { partners: b.partners });
  }
  const forks = readForks(fromDir);
  for (const proof of forks.values()) noteFork(forksFolder(toDir), proof);
  const times = readHeard(fromDir);
  const have = readHeard(toDir);
  const merged = { ...have };
  for (const [id, at] of Object.entries(times)) merged[id] = Math.max(at, have[id] ?? 0);
  if (Object.keys(times).length > 0) {
    mkdirSync(folderOf(toDir), { recursive: true, mode: 0o700 });
    const file = heardFileOf(toDir);
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(temporary, JSON.stringify(merged), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  }
  return { logs: logs.size, bases, forks: forks.size };
}

// The Base IDs of the bases kept that check.
export function heldBaseIds(dir) {
  const folder = path.join(folderOf(dir), BASES_DIR);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((n) => n.endsWith('.json')).map((n) => n.replace(/\.json$/, ''))
    .filter((id) => HEX64.test(id) && readHeldBase(dir, id) !== null);
}

// Keeps a base's identity and collection logs (and its partner log, when given) when they check and the
// collection is not shorter than the one kept. Resolves { kept }. Never throws for a log that does not check: it
// is not kept. `answered: true` says the base itself answered just now (a check-in): only then is the time noted
// in heard.json, even when nothing newer was kept. Any other save (logs from a file, a test, a copy) leaves no
// time, and so does a log that does not check.
export function saveHeldBase(
  dir, baseId, identity, collection, { partners = null, answered = false, now = Date.now() } = {},
) {
  const checked = checkedBase(baseId, identity, collection, partners ?? []);
  if (checked === null) return { kept: false };
  const have = readHeldBase(dir, baseId);
  const given = partners ?? [];
  const keptPartners = have !== null && have.partners.length > given.length ? have.partners : given;
  const text = JSON.stringify({
    identity: identity.map((b) => Buffer.from(b.bytes).toString('hex')),
    collection: collection.map((b) => Buffer.from(b.bytes).toString('hex')),
    partners: keptPartners.map((b) => Buffer.from(b.bytes).toString('hex')),
  });
  if (text.length > MAX_FILE_BYTES) return { kept: false };
  if (answered) writeHeard(dir, baseId, now);
  // step 16.4 (D199): a fork in any of the three logs keeps the whole held copy (first seen) and notes a proof for
  // each log that forked; a base that only grew is no fork
  if (have !== null) {
    const forked = [
      [baseId, have.identity, identity],
      [checked.collectionId, have.collection, collection],
      [identity[0].body.partners_node_id, have.partners, given],
    ].map(([id, held, next]) => makeProof(id, held, next)).filter((proof) => proof !== null);
    if (forked.length > 0) {
      for (const proof of forked) noteFork(forksFolder(dir), proof);
      return { kept: false, fork: true };
    }
  }
  if (have !== null && have.collection.length > collection.length) return { kept: false };
  mkdirSync(path.join(folderOf(dir), BASES_DIR), { recursive: true, mode: 0o700 });
  const file = baseFileOf(dir, baseId);
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
  return { kept: true };
}
