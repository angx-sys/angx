import path from 'node:path';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import Corestore from 'corestore';
import { blockFromBytes, verifyEntries } from './log.js';
import { logKeyFromNodeId } from './derivation.js';

// The room's store (step 15.7; D163 (4), D165 (7), D172 (1) (2); ENTRY-FORMAT 14.4 and 15.6). Each copy is its own
// small store in its own folder `room/<node id>/`, holding the node log and the witness and design logs that came with
// it. A small file in the folder, `holds.json`, lists the other ids it holds; the room keeps an in-memory map from
// those ids to folders. A copy whose check fails has its folder removed here, by the code, after its real path is
// checked (as src/library-read.js does): no shell. An older shared store directly in `room/` stays readable; a fresh
// base never creates one. Nothing here judges anything and no clock is read.

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_COPIES = 5000;
export const DEFAULT_NEW_PER_HOUR = 600;
// measured by probe (~/angx/review/15.7-probe-store.txt): an empty store is 58 KB and each entry costs about 0.5 KB on
// top of its own bytes; 80 KB and 600 bytes are the owner's numbers (D172 (1))
export const FOLDER_COST = 80000;
export const ENTRY_COST = 600;

const HEX64 = /^[0-9a-f]{64}$/;
const LIMITS_FILE = 'room-limits.json';
const HOLDS_FILE = 'holds.json';

// what a copy may take, from what is known before any block comes: the announced bytes and entry count of each log
export function estimateBytes({ sizeSoFar, ownBytes = 0, logs }) {
  let sum = sizeSoFar - ownBytes + FOLDER_COST;
  for (const log of logs) sum += log.byteLength + ENTRY_COST * log.length;
  return sum;
}

// ---- the two settings the base steward may change ----
const isCount = (n) => Number.isInteger(n) && n >= 1;

// The base steward's two numbers; `fallback` (the defaults unless the caller gives its own) when the file is missing
// or damaged.
export function readRoomLimits(baseDir, fallback = { max_bytes: DEFAULT_MAX_BYTES, max_copies: DEFAULT_MAX_COPIES }) {
  const defaults = fallback;
  try {
    const parsed = JSON.parse(readFileSync(path.join(baseDir, LIMITS_FILE), 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && isCount(parsed.max_bytes) && isCount(parsed.max_copies)) {
      return { max_bytes: parsed.max_bytes, max_copies: parsed.max_copies };
    }
  } catch { /* missing or damaged: the defaults */ }
  return defaults;
}

// True when room-limits.json is there but cannot be used (damaged, not whole numbers, or unreadable). A missing
// file is not damaged: it is the normal first start. The room refuses new copies while this is true (step 15.8c,
// D177 (7)), because the defaults would raise a cap the steward had lowered.
export function roomLimitsDamaged(baseDir) {
  let text;
  try {
    text = readFileSync(path.join(baseDir, LIMITS_FILE), 'utf8');
  } catch (e) {
    return e?.code !== 'ENOENT';
  }
  try {
    const parsed = JSON.parse(text);
    return !(parsed !== null && typeof parsed === 'object' && isCount(parsed.max_bytes) && isCount(parsed.max_copies));
  } catch {
    return true;
  }
}

export function setRoomLimits(baseDir, limits) {
  const keys = limits !== null && typeof limits === 'object' ? Object.keys(limits).sort().join() : '';
  if (keys !== 'max_bytes,max_copies' || !isCount(limits.max_bytes) || !isCount(limits.max_copies)) {
    throw new Error('room limits: max_bytes and max_copies must be whole numbers of at least 1');
  }
  const file = path.join(baseDir, LIMITS_FILE);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const text = JSON.stringify({ max_bytes: limits.max_bytes, max_copies: limits.max_copies }, null, 2) + '\n';
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

// ---- sizes ----
// A copy's database drops and creates files while the room is measured, so a file or folder that is gone by the time it
// is looked at counts for nothing (step 15A.3, finding 1). Any other error is still an error.
const goneOr = (run, fallback) => {
  try {
    return run();
  } catch (e) {
    if (e?.code === 'ENOENT') return fallback;
    throw e;
  }
};

export function folderBytes(dir) {
  if (!existsSync(dir)) return 0;
  let sum = 0;
  for (const e of goneOr(() => readdirSync(dir, { withFileTypes: true }), [])) {
    const p = path.join(dir, e.name);
    sum += e.isDirectory() ? folderBytes(p) : goneOr(() => lstatSync(p).size, 0);
  }
  return sum;
}

// ---- the delete ----
// Only a folder of a copy: directly inside the room folder, a name of 64 hex characters, a plain folder and not a
// link, on its real path. Anything else is refused and nothing is removed. A folder that is not there is not an error.
export function removeCopyFolder(roomDir, folder) {
  const refuse = () => { throw new Error('room store: not a copy folder'); };
  const given = path.resolve(folder);
  if (!existsSync(roomDir)) refuse();
  const root = realpathSync(roomDir);
  if (path.dirname(given) !== path.resolve(roomDir) && path.dirname(given) !== root) refuse();
  if (!HEX64.test(path.basename(given))) refuse();
  let info;
  try { info = lstatSync(given); } catch { return; }
  if (info.isSymbolicLink() || !info.isDirectory()) refuse();
  if (path.dirname(realpathSync(given)) !== root) refuse();
  rmSync(given, { recursive: true });
}

const atomicWrite = (file, text) => {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
};

export class RoomStore {
  #dir;
  #legacy = null; // the older shared store, opened only if it exists
  #holders = new Map(); // an id held inside a copy's folder -> the node ids of the folders that hold it

  constructor(dir) {
    this.#dir = dir;
  }

  get dir() { return this.#dir; }

  async open() {
    this.#rebuild();
    if (existsSync(path.join(this.#dir, 'CORESTORE'))) {
      this.#legacy = new Corestore(this.#dir);
      await this.#legacy.ready();
    }
    return this;
  }

  folderOf(nodeId) { return path.join(this.#dir, nodeId); }

  hasFolder(nodeId) { return HEX64.test(nodeId) && existsSync(this.folderOf(nodeId)); }

  sizeNow() { return folderBytes(this.#dir); }

  // the size of one copy's folder (0 if there is none)
  ownBytes(nodeId) { return folderBytes(this.folderOf(nodeId)); }

  // The node ids of the copy folders under room/ (step 15.8c: the room list is rebuilt from them)
  copyFolders() { return this.#folders(); }

  // the ids a copy folder says it holds besides its own log (holds.json)
  holdsOf(folder) { return HEX64.test(folder) ? this.#readHolds(folder) : []; }

  // The folders of the room: every directory directly inside it with a name of 64 hex characters.
  #folders() {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && HEX64.test(e.name)).map((e) => e.name);
  }

  #rebuild() {
    this.#holders = new Map();
    for (const folder of this.#folders()) {
      for (const id of this.#readHolds(folder)) this.#hold(id, folder);
    }
  }

  #hold(id, folder) {
    if (!this.#holders.has(id)) this.#holders.set(id, new Set());
    this.#holders.get(id).add(folder);
  }

  #readHolds(folder) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(this.#dir, folder, HOLDS_FILE), 'utf8'));
      if (parsed && Array.isArray(parsed.ids) && parsed.ids.every((id) => HEX64.test(id))) return parsed.ids;
    } catch { /* no file: the folder holds only its own log */ }
    return [];
  }

  // Start a copy: its own folder and store. `existed` says whether the node already had a folder (a repeat visit),
  // which is never removed. The caller ends the handle, and a copy that failed has a folder it made removed.
  async begin(nodeId) {
    if (!HEX64.test(nodeId)) throw new Error('room store: not a node id');
    const folder = this.folderOf(nodeId);
    const release = await this.#lock(nodeId);
    try {
      const existed = existsSync(folder);
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      const store = new Corestore(folder);
      await store.ready();
      return { nodeId, folder, store, existed, release };
    } catch (e) {
      release();
      throw e;
    }
  }

  // The copy is over: close its store and, if it failed and the folder was made by this attempt, remove the folder (a
  // repeat visit's folder never is). Then let the next reader or writer of that folder in.
  async end(handle, { discard = false } = {}) {
    try {
      await handle.store.close().catch(() => {});
      if (discard && !handle.existed) this.removeFolder(handle.nodeId);
    } finally {
      handle.release();
    }
  }

  // remove the folder of a copy this attempt made (a repeat visit's folder is never passed here)
  removeFolder(nodeId) {
    removeCopyFolder(this.#dir, this.folderOf(nodeId));
    for (const holders of this.#holders.values()) holders.delete(nodeId);
  }

  // One reader or writer at a time for each folder: a store opened twice at once would fail to lock.
  #tails = new Map();

  async #lock(key) {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    this.#tails.set(key, tail);
    await previous;
    return () => {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    };
  }

  // The copy was taken and checked: write what its folder holds besides its own log (merged with an earlier visit).
  finish(handle, ids) {
    const fresh = ids.filter((id) => id !== handle.nodeId);
    const merged = [...new Set([...this.#readHolds(handle.nodeId), ...fresh])].sort();
    atomicWrite(path.join(handle.folder, HOLDS_FILE), JSON.stringify({ ids: merged }, null, 2) + '\n');
    for (const id of merged) this.#hold(id, handle.nodeId);
  }

  // The blocks held of one log, from the start without a gap, read and checked by the caller; { blocks } or null. `id`
  // is a node log held in its own folder, inside another copy's folder, or in the older shared store.
  async read(id) {
    const folders = [];
    if (this.hasFolder(id)) folders.push(id);
    for (const holder of this.#holders.get(id) ?? []) {
      if (this.hasFolder(holder) && !folders.includes(holder)) folders.push(holder);
    }
    for (const folder of folders) {
      const release = await this.#lock(folder);
      try {
        const found = await this.#readFrom(new Corestore(this.folderOf(folder)), id, true);
        if (found !== null) return found;
      } finally {
        release();
      }
    }
    if (this.#legacy !== null) return this.#readFrom(this.#legacy, id, false);
    return null;
  }

  // Several logs at once, each read as `read` reads it, but every folder is opened once for all the ids it holds
  // (step 15A.3b: a line act reads every log behind the base's own hall). `ids` is a list of node ids; the answer is
  // a Map id -> {blocks} or null, with the same preference of folders as `read`: the id's own folder first, then
  // the folders it came inside.
  async readMany(ids) {
    const found = new Map();
    const candidates = new Map(ids.map((id) => [id, this.foldersHolding(id)]));
    for (let round = 0; ; round++) {
      const byFolder = new Map();
      for (const [id, folders] of candidates) {
        if (found.has(id) || round >= folders.length) continue;
        if (!byFolder.has(folders[round])) byFolder.set(folders[round], []);
        byFolder.get(folders[round]).push(id);
      }
      if (byFolder.size === 0) break;
      for (const [folder, wanted] of byFolder) {
        const release = await this.#lock(folder);
        let store = null;
        try {
          store = new Corestore(this.folderOf(folder));
          for (const id of wanted) {
            const got = await this.#readFrom(store, id, false);
            if (got !== null) found.set(id, got);
          }
        } catch { /* a folder that cannot be opened holds nothing for this round */ } finally {
          if (store !== null) await store.close().catch(() => {});
          release();
        }
      }
    }
    for (const id of ids) {
      if (!found.has(id)) found.set(id, this.#legacy !== null ? await this.#readFrom(this.#legacy, id, false) : null);
    }
    return found;
  }

  async #readFrom(store, id, own) {
    try {
      await store.ready();
      const core = store.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
      try {
        await core.ready();
        // The copy is the blocks held from the start without a gap, which is the length the copy was checked at;
        // entries a peer announced after that (known to the log's length but never downloaded) are not part of it.
        const length = core.contiguousLength;
        if (length === 0 || !(await core.has(0, length))) return null;
        const blocks = [];
        for (let i = 0; i < length; i++) blocks.push(blockFromBytes(Buffer.from(await core.get(i, { wait: false }))));
        return { blocks };
      } finally {
        await core.close();
      }
    } catch {
      return null;
    } finally {
      if (own) await store.close().catch(() => {});
    }
  }

  // The folders that hold a log: its own folder (a copy left in person) and every copy's folder it came inside.
  foldersHolding(id) {
    const folders = [];
    if (this.hasFolder(id)) folders.push(id);
    for (const holder of this.#holders.get(id) ?? []) {
      if (this.hasFolder(holder) && !folders.includes(holder)) folders.push(holder);
    }
    return folders;
  }

  // Step 15.7b (D174): take the blocks from `start` to `length` of a log that the base's replicator has already fetched
  // and checked (`source`, a core of the replicator's own store) into every folder that holds the log, by a local copy
  // between the two stores (no network). Hypercore checks the blocks again against the log's key. true if some folder
  // now holds the log up to `length`; a folder that could not be brought up to it is left as it was.
  async absorb(id, source, { start, length, timeoutMs = 30000 }) {
    let any = false;
    for (const folder of this.foldersHolding(id)) {
      const release = await this.#lock(folder);
      let store = null;
      let core = null;
      let one = null;
      let two = null;
      let timer = null;
      let ranged = null;
      try {
        store = new Corestore(this.folderOf(folder));
        await store.ready();
        core = store.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
        await core.ready();
        one = source.replicate(true);
        two = core.replicate(false);
        one.on('error', () => {});
        two.on('error', () => {});
        one.pipe(two).pipe(one);
        const end = Date.now() + timeoutMs;
        while (core.length < length && Date.now() < end) {
          await core.update({ wait: false }).catch(() => {});
          await new Promise((resolve) => { setTimeout(resolve, 20); });
        }
        if (core.length >= length) {
          ranged = core.download({ start, end: length });
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
          });
          await Promise.race([ranged.done(), deadline]);
          if (await core.has(start, length)) any = true;
        }
      } catch {
        // the folder stays as it was
      } finally {
        clearTimeout(timer); // D177 (12): no timer is left running, and a range that ran out of time stops pulling
        ranged?.destroy?.();
        one?.destroy();
        two?.destroy();
        await core?.close().catch(() => {});
        await store?.close().catch(() => {});
        release();
      }
    }
    return any;
  }

  // read and check one log as a node log or a design log: { ok, blocks }
  async readChecked(id, kind) {
    const found = await this.read(id);
    if (found === null) return { ok: false };
    return verifyEntries(id, found.blocks, kind) ? { ok: true, blocks: found.blocks } : { ok: false };
  }

  // `readChecked` for several ids: `kinds` is a Map id -> 'node' or 'design'; the answer is a Map id -> { ok, blocks? }
  async readManyChecked(kinds) {
    const read = await this.readMany([...kinds.keys()]);
    const out = new Map();
    for (const [id, kind] of kinds) {
      const found = read.get(id);
      out.set(id, found && verifyEntries(id, found.blocks, kind) ? { ok: true, blocks: found.blocks } : { ok: false });
    }
    return out;
  }

  async closeAll() {
    if (this.#legacy) await this.#legacy.close().catch(() => {});
    this.#legacy = null;
  }
}
