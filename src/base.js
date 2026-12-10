import Corestore from 'corestore';
import sodium from 'sodium-universal';
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, renameSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Log, blockFromBytes } from './log.js';
import { deriveBaseSigner, isBaseLogName, NOT_A_BASE_LOG_NAME } from './derivation.js';
import { HOLDS_A_STEWARD, folderKind } from './store.js';
import { parseBaseExport } from './transfer.js';
import { ownCore } from './own-core.js';

// A base (D140, ENTRY-FORMAT section 14): its own seed, never a person's, and three logs, each with its own key derived
// from that seed: base/identity, base/collection, base/partners. The data folder of a base holds `seed`, a marker file
// `kind` with the word base, and the Corestore. This file only makes, opens and restores a base and writes its identity
// entry; the room, the slip and the check-in are built in step 13.5.

// D140 line 38, approved 2026-11-06.
export const LOGS_NOT_HERE = "This base's logs are not here yet. "
  + 'Copy them back from a partner first. Nothing was written.';

// The fixed refusals of this file, exported so that the client's window can be shown exactly these and nothing else of
// an error (app/base-hold.js). None of them holds a path.
export const NOT_EMPTY = 'this folder is not empty; pick or create an empty folder';
export const NOT_A_FOLDER = 'this path is a file, not a folder; pick or create an empty folder';
export const NO_BASE_HERE = 'no base found in this folder';
export const TWO_FILES_SAME_LOG = 'Restore refused: two files are for the same log. Give one file for each log.';

// Step 17.5d.2b (D235, part 6 review A2; W6 approved by the owner 2026-12-06). A base folder is finished only when the
// file `complete` is in it. It is written last, after every entry is stored, the logs are closed and the store's
// write-ahead log is flushed, by a temporary file and a rename. A base folder without it was stopped half way: it is
// refused, and nothing in it is written or deleted.
export const BASE_UNFINISHED = 'This folder holds a base set-up that was not finished. Choose another folder.';
const COMPLETE_FILE = 'complete';

const isUnfinished = (dir) => existsSync(path.join(dir, 'kind')) && !existsSync(path.join(dir, COMPLETE_FILE));

function folderError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function nowTs() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// A base data folder must be missing or empty before init or restore; a steward folder gets the E1 sentence (line 36).
function checkFreshFolder(dir) {
  if (folderKind(dir) === 'steward') throw folderError(HOLDS_A_STEWARD, 'ESTEWARDFOLDER');
  if (isUnfinished(dir)) throw folderError(BASE_UNFINISHED, 'EUNFINISHED');
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory()) throw folderError(NOT_A_FOLDER, 'ENOTAFOLDER');
    if (readdirSync(dir).length > 0) throw folderError(NOT_EMPTY, 'ENOTEMPTY');
  }
}

function writeKindAndSeed(dir, seed) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The marker first: a folder that is half made is a base folder, which a steward's client refuses.
  writeFileSync(path.join(dir, 'kind'), 'base\n', { mode: 0o600, flag: 'wx' });
  writeFileSync(path.join(dir, 'seed'), seed.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
}

async function appendBlocks(corestore, name, entries) {
  const core = ownCore(corestore, name);
  await core.ready();
  for (const bytes of entries) await core.append(bytes);
  await core.close();
}

// The last step of init and restore. Every log is already closed (appendBlocks). The store's own write-ahead log is
// flushed with the sync flag (rocksdb-native lib/state.js flushWAL, binding.cc line 864 passes true), so what was
// written is on disk; only then `complete` is written, by a temporary file and a rename. The path
// corestore.storage.db.flushWAL is internal to the library; test/step-17-5d2b-complete-file.test.js pins it and
// LIBRARIES.md records it. The store stays open for the new base.
async function finishBase(dir, seed, corestore) {
  try {
    await corestore.storage.db.flushWAL();
    const target = path.join(dir, COMPLETE_FILE);
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(temporary, 'complete\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } catch (e) {
    await corestore.close();
    throw e;
  }
  return new Base(dir, seed, corestore);
}

// The signed identity entry for `seed` and `form`, built in memory. Throws SchemaError for a refused form.
// Nothing is written.
function buildIdentityEntry(seed, form) {
  const identity = deriveBaseSigner(seed, 'base/identity');
  const log = new Log(identity.pub, identity.sec);
  const body = {
    type: 'base',
    collection_node_id: deriveBaseSigner(seed, 'base/collection').pub,
    partners_node_id: deriveBaseSigner(seed, 'base/partners').pub,
    ts: nowTs(),
  };
  for (const key of ['name', 'description', 'location', 'contact']) {
    if (form[key] !== undefined) body[key] = form[key];
  }
  log.append(body);
  return log;
}

export class Base {
  #tail = Promise.resolve();

  constructor(dir, seed, corestore) {
    this.dir = dir;
    this.seed = seed;
    this.corestore = corestore;
    this.baseId = deriveBaseSigner(seed, 'base/identity').pub;
  }

  // A new seed: 32 random bytes from libsodium. The only way a base gets a seed (D140, owner answer of 2026-11-06).
  static newSeed() {
    const seed = Buffer.alloc(32);
    sodium.randombytes_buf(seed);
    return seed;
  }

  // Refuse a folder that cannot take a new base, before anything is shown or written. Reads only.
  static checkFolder(dir) {
    checkFreshFolder(dir);
  }

  // Check the form on its own, with a throwaway seed that is never kept: throws SchemaError for a refused form.
  static checkForm(form = {}) {
    buildIdentityEntry(Base.newSeed(), form);
  }

  // New data folder: build and sign the identity entry in memory (so a refused form leaves nothing behind), then write
  // the marker, the seed and the one entry. `form` holds name and location (both required), description and contact.
  // `options.seed` is only for the seed that the caller made with Base.newSeed() in the same run (the CLI shows it and
  // makes the person type it back before anything is written); it must be exactly a 32-byte Buffer. No option, prompt
  // or file of the command line supplies it. Without it, init makes its own.
  static async init(dir, form = {}, options = {}) {
    checkFreshFolder(dir);
    const seed = options.seed === undefined ? Base.newSeed() : options.seed;
    if (!Buffer.isBuffer(seed) || seed.length !== 32) {
      throw new Error('the seed must be exactly 32 bytes made by Base.newSeed');
    }
    const log = buildIdentityEntry(seed, form);
    writeKindAndSeed(dir, seed);
    const corestore = new Corestore(path.join(dir, 'corestore'), { primaryKey: seed, unsafe: true });
    await corestore.ready();
    try {
      await appendBlocks(corestore, 'base/identity', [log.getBlocks()[0].bytes]);
    } catch (e) {
      await corestore.close();
      throw e;
    }
    return { base: await finishBase(dir, seed, corestore), seed };
  }

  static async open(dir) {
    const kind = folderKind(dir);
    if (kind === 'steward') throw folderError(HOLDS_A_STEWARD, 'ESTEWARDFOLDER');
    if (isUnfinished(dir)) throw folderError(BASE_UNFINISHED, 'EUNFINISHED');
    if (kind !== 'base' || !existsSync(path.join(dir, 'seed'))) {
      throw folderError(NO_BASE_HERE, 'ENOBASE');
    }
    const seed = Buffer.from(readFileSync(path.join(dir, 'seed'), 'utf8').trim(), 'hex');
    const corestore = new Corestore(path.join(dir, 'corestore'), { primaryKey: seed, unsafe: true });
    await corestore.ready();
    return new Base(dir, seed, corestore);
  }

  // Restore from the seed (ENTRY-FORMAT section 14.5, option A): the base's own logs must be given back first, and the
  // room is not restored. Everything is checked before the folder is made. No logs, or no identity log: LOGS_NOT_HERE.
  static async restore(dir, seed, files = []) {
    checkFreshFolder(dir);
    const seedBuf = Buffer.from(seed);
    if (files.length === 0) throw new Error(LOGS_NOT_HERE);
    const parsed = files.map((f) => parseBaseExport(seedBuf, f));
    if (!parsed.some((p) => p.name === 'base/identity')) throw new Error(LOGS_NOT_HERE);
    if (new Set(parsed.map((p) => p.name)).size !== parsed.length) {
      throw new Error(TWO_FILES_SAME_LOG);
    }
    writeKindAndSeed(dir, seedBuf);
    const corestore = new Corestore(path.join(dir, 'corestore'), { primaryKey: seedBuf, unsafe: true });
    await corestore.ready();
    try {
      for (const p of parsed) await appendBlocks(corestore, p.name, p.entries);
    } catch (e) {
      await corestore.close();
      throw e;
    }
    return finishBase(dir, seedBuf, corestore);
  }

  // One of the base's three logs, read and checked. Never throws on bad data; says valid: false instead.
  async readLog(name) {
    if (!isBaseLogName(name)) throw new Error(NOT_A_BASE_LOG_NAME);
    const core = ownCore(this.corestore, name);
    await core.ready();
    const blocks = [];
    for (let i = 0; i < core.length; i++) blocks.push(blockFromBytes(Buffer.from(await core.get(i))));
    await core.close();
    const signer = deriveBaseSigner(this.seed, name);
    let valid = false;
    // D169: the collection and partner logs hold their own entry types since step 15.3; every entry must be signed by
    // this log's own key, and an empty log is not valid (there is nothing to check or export).
    const kind = { 'base/identity': 'base', 'base/collection': 'collection', 'base/partners': 'partners' }[name];
    try {
      valid = blocks.length > 0 && blocks.every((b) => b.body?.node_id === signer.pub)
        && Log.verifyBlocks(blocks, kind);
    } catch { valid = false; }
    return { name, blocks, valid };
  }

  // Add one entry to the collection or partner log (D169). The entry is checked and signed by Log, with this log's own
  // key, and added to the Corestore. One at a time, in the order asked: a second call waits for the first. The
  // identity log never takes another entry. Throws what Log throws (a SchemaError for an entry that does not pass),
  // writing nothing.
  append(name, rawBody) {
    if (name !== 'base/collection' && name !== 'base/partners') return Promise.reject(new Error(NOT_A_BASE_LOG_NAME));
    const run = this.#tail.then(() => this.#appendOne(name, rawBody));
    this.#tail = run.catch(() => {});
    return run;
  }

  async #appendOne(name, rawBody) {
    const held = await this.readLog(name);
    if (held.blocks.length > 0 && !held.valid) throw new Error(`${name} failed its check: refusing to append`);
    const signer = deriveBaseSigner(this.seed, name);
    const log = new Log(signer.pub, signer.sec);
    log.hydrate(held.blocks);
    log.append(rawBody);
    const core = ownCore(this.corestore, name);
    await core.ready();
    try {
      await core.append(log.getBlocks().at(-1).bytes);
    } finally {
      await core.close();
    }
  }

  // Write one log to a backup file in the format of transfer.js (a header line, then each entry's exact bytes). Never
  // overwrites a file and never exports a log that fails its check.
  async exportLog(name, filePath) {
    const { blocks, valid } = await this.readLog(name);
    if (blocks.length === 0) throw new Error(`${name} holds no entries: nothing to export`);
    if (!valid) throw new Error(`${name} failed its check: not exported`);
    const header = { angx_export: 1, name, node_id: deriveBaseSigner(this.seed, name).pub };
    const parts = [Buffer.from(JSON.stringify(header) + '\n')];
    for (const b of blocks) parts.push(b.bytes, Buffer.from('\n'));
    try {
      writeFileSync(filePath, Buffer.concat(parts), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${filePath} already exists: not overwritten`);
      throw e;
    }
  }

  async close() {
    await this.corestore.close();
  }
}
