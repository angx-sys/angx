import Corestore from 'corestore';
import Hyperdrive from 'hyperdrive';
import sodium from 'sodium-universal';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Log, blockFromBytes, verifyEntries } from './log.js';
import {
  deriveLibrary, deriveSigner, deriveDesignSigner, isDesignLogName, logKeyFromNodeId, NOT_A_LOG_NAME, NOT_A_DESIGN_NAME,
} from './derivation.js';
import { parseExport, TransferError } from './transfer.js';
import { checkClientType, SchemaError } from './schema.js';
import { SENTENCES as WITNESS_SENTENCES, RECEIPT_KEYS, STAMP_KEYS } from './witness-proof.js';
import { wordsAbout } from './node-view.js';
import { entryFingerprint } from './stamp.js';
import {
  REPLICATE_BAD_KEY, REPLICATE_OWN_KEY, REPLICATE_HELD_DESIGN, isLogKey, readReplicated, writeReplicated,
  readHeldDesigns, writeHeldDesigns, readHeldDesignLengths, MAX_NODE_ENTRIES, MAX_NODE_BYTES,
} from './replicated.js';
import { citedFromBlocks, MAX_DESIGN_ENTRIES, MAX_DESIGN_BYTES } from './design-copy.js';
import {
  LIBRARY_DAMAGED_SHOWN, readLibrarySettings, readLibraryReplicates, writeLibrarySettings,
} from './library-settings.js';
import { openLibrary } from './library.js';
import { attachmentHash } from './attachment-hash.js';
import { AttachmentError, ATTACHMENT_MAX } from './attachment-write.js';
import { blake2b256 } from './crypto.js';
import { ownCore, ownDriveStore } from './own-core.js';

const LOOK_AHEAD = 20; // empty names in a row that end a series (D84)

// The owner's sentences for witness entries and for a resolved_via (D128 (3), P5; the CLI adds "Error: ").
const WITNESS_SELF = 'A node cannot witness itself. Choose another node.';
const WITNESS_RETIRED = 'This node is retired and cannot post a witness signal. Use another of your nodes.';
// The approved sentences of a pointer (D144 14 to 19, and 29 approved by the owner on 2026-11-08). 14 and 15 are shown
// before posting; no code prints them yet (they go with the CLI step).
export const POINTER_SENTENCES = Object.freeze({
  // L3 (D224): one line; the take-back sentence moved into the notice (N4)
  public: 'A pointer is public and can never be removed.',
  notWitness: 'A pointer is not a witness. It only makes the design easier to find.',
  noCopy: 'This folder holds no copy of that design. Copy it first. Nothing was written.',
  own: 'This design is yours. You cannot point to your own design. Nothing was written.',
  notOpen: 'This design is not open to pointers. Nothing was written.',
  retired: 'This node is retired and cannot post a pointer. Use another of your nodes.',
  nothingToTakeBack: 'You have no pointer to this design to take back. Nothing was written.',
});
// D171 W13 to W17 (step 15.6), approved by the owner: the refusals of the `home` writer.
const HOME_EXISTS = 'This node already has a home hall. Nothing was written.';
const HOME_RETIRED = 'This node is retired and cannot name a home hall. Use another of your nodes.';
const HOME_NOT_ADDED = "That base's hall does not hold this node. Nothing was written.";
const HOME_NO_COPY = 'You have not left a copy at this base. Nothing was written.';
const HOME_LOG_FAILED = "The base's logs could not be read. Nothing changed. Try again while you are checked in.";
const SIGNAL_NOT_HELD = 'This folder holds no copy of that signal. Copy the node first with sync --replicate.';
const SIGNAL_BELOW_ONE = 'The signal number must be 1 or more, for example 3.';
const INCOMPLETE_MESSAGE = 'this folder has a seed but no identity entry; setup did not finish';

// One data folder is a steward's or a base's, never both (D140 lines 36 and 37, E1). A base folder has a file named
// `kind` (written by src/base.js); a steward folder has a seed file and no such file.
export const HOLDS_A_BASE = 'This folder already holds a base. Your own identity needs another folder.';
export const HOLDS_A_STEWARD = "This folder already holds a steward's identity. A base needs its own folder.";

// 'base', 'steward' or null (nothing of either kind). Reads only.
export function folderKind(dir) {
  if (existsSync(path.join(dir, 'kind'))) return 'base';
  if (existsSync(path.join(dir, 'seed'))) return 'steward';
  return null;
}

function refuseBaseFolder(dir) {
  if (folderKind(dir) === 'base') {
    const err = new Error(HOLDS_A_BASE);
    err.code = 'EBASEFOLDER';
    throw err;
  }
}

function nowTs() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export class Store {
  #library = null;
  #holdLibrary = false;
  // key of a replicated log -> { stamp, ids }: the design ids its register entry cites, kept while the log's fork and
  // length are the same (14A.5, D150 (10)). Only a result that passed is kept. Memory only, never written.
  #citedCache = new Map();

  constructor(dir, seed, corestore) {
    this.dir = dir;
    this.seed = seed;
    this.corestore = corestore;
    this.queue = Promise.resolve(); // writes run one at a time
  }

  // The one Library of this process for this folder (D114 (j)): a second Library on the same folder would fail on
  // its lock. It is closed with the store.
  library() {
    if (this.#library === null) this.#library = openLibrary(this.dir, this.seed);
    return this.#library;
  }

  // Run fn after every earlier write has finished, whether those succeeded or failed.
  #serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // Looks at a folder and a client type the way init will, and writes nothing (step 14A.2). Throws what init throws.
  // `clientTypeOptional` (D160 (4), D184): the steward CLI writes no type; a type that is given is still checked.
  static checkInit(dir, clientType, { clientTypeOptional = false } = {}) {
    refuseBaseFolder(dir);
    // Check first: a refused client type must leave no folder contents and no seed file behind.
    // L9 (D219, owner decision 6 A): a missing client type is no longer refused anywhere; one that is given is still
    // checked. `clientTypeOptional` stays accepted for older callers and changes nothing.
    void clientTypeOptional;
    const checked = clientType === undefined ? { ok: true } : checkClientType(clientType);
    if (!checked.ok) throw new SchemaError(checked);
    // D69: a path that is an ordinary file is not a folder at all; say so in plain words (and not "already has an identity").
    if (existsSync(dir) && !statSync(dir).isDirectory()) {
      const err = new Error('this path is a file, not a folder; pick or create an empty folder');
      err.code = 'ENOTAFOLDER';
      throw err;
    }
    // A missing path below an ordinary file: the same ENOTDIR that mkdir gives (the CLI says it in its own words).
    if (!existsSync(dir)) {
      let nearest = path.dirname(path.resolve(dir));
      while (!existsSync(nearest) && path.dirname(nearest) !== nearest) nearest = path.dirname(nearest);
      if (existsSync(nearest) && !statSync(nearest).isDirectory()) {
        const err = new Error('a part of this path is a file, not a folder');
        err.code = 'ENOTDIR';
        throw err;
      }
    }
    // D44: only a missing or empty folder. A folder that holds a seed file is "already has an identity" (EEXIST).
    if (existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).length > 0) {
      if (existsSync(path.join(dir, 'seed'))) {
        const err = new Error('this folder already has an identity');
        err.code = 'EEXIST';
        throw err;
      }
      const err = new Error('this folder is not empty; pick or create an empty folder');
      err.code = 'ENOTEMPTY';
      throw err;
    }
  }

  // The identity node id a seed gives (public key only), so the CLI can show it before anything is written.
  static identityFor(seed) {
    if (!(Buffer.isBuffer(seed) && seed.length === 32)) throw new Error('the seed must be a 32-byte Buffer');
    return deriveSigner(seed, 'identity').pub;
  }

  // New data folder: make a seed (or take the one given, a 32-byte Buffer, as the CLI does after the retype), save it
  // owner-only, open Corestore with it, write the identity entry.
  static async init(dir, clientType, { seed: given, clientTypeOptional = false } = {}) {
    if (given !== undefined && !(Buffer.isBuffer(given) && given.length === 32)) {
      throw new Error('the seed must be a 32-byte Buffer');
    }
    Store.checkInit(dir, clientType, { clientTypeOptional });
    mkdirSync(dir, { recursive: true });
    const seed = given === undefined ? Buffer.alloc(32) : Buffer.from(given);
    if (given === undefined) sodium.randombytes_buf(seed);
    // 'wx' refuses to overwrite an existing seed file.
    writeFileSync(path.join(dir, 'seed'), seed.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    const store = await Store.#open(dir, seed);
    const log = store.#logFor('identity');
    log.append(clientType === undefined ? { type: 'identity', ts: nowTs() }
      : { type: 'identity', client_type: clientType, ts: nowTs() });
    const core = ownCore(store.corestore, 'identity');
    await core.ready();
    await core.append(log.getBlocks()[0].bytes);
    await core.close();
    return { store, seed };
  }

  // Restore: a new data folder for an existing seed, filled from export files (D16, D30).
  // Everything is checked before the folder is created: every file must verify, and no op/<n> or cm/<n>
  // below the highest restored n may be missing (it would be re-created with the same key: a fork).
  static async restore(dir, seed, files = []) {
    refuseBaseFolder(dir);
    // The data folder must not exist yet, or be empty: anything already there (even another seed's leftovers) is refused.
    if (existsSync(dir)) {
      if (!statSync(dir).isDirectory()) throw new Error(`Restore refused: ${dir} is not a folder. Use a new or empty folder.`);
      if (readdirSync(dir).length > 0) throw new Error(`Restore refused: ${dir} is not empty. Use a new or empty folder.`);
    }
    const seedBuf = Buffer.from(seed);
    const parsed = files.map((f) => parseExport(seedBuf, f));
    if (!parsed.some((p) => p.name === 'identity')) {
      throw new Error('Restore refused: the identity file is missing. Add identity.angx from the backup.');
    }
    for (const prefix of ['op', 'cm', 'ds']) {
      const have = new Set(parsed.map((p) => p.name));
      const highest = Math.max(-1, ...parsed.filter((p) => p.name.startsWith(prefix + '/')).map((p) => Number(p.name.split('/')[1])));
      for (let n = 0; n < highest; n++) {
        if (!have.has(`${prefix}/${n}`)) {
          throw new Error(`Restore refused: ${prefix}/${n} is missing (${prefix}/${highest} is present). Add its export file.`);
        }
      }
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'seed'), seedBuf.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    const store = await Store.#open(dir, seedBuf);
    try {
      for (const p of parsed) await store.importBlocks(p.name, p.entries);
    } catch (e) {
      await store.close();
      throw e;
    }
    return store;
  }

  static async open(dir) {
    refuseBaseFolder(dir);
    const seed = Buffer.from(readFileSync(path.join(dir, 'seed'), 'utf8').trim(), 'hex');
    return Store.#open(dir, seed);
  }

  static async #open(dir, seed) {
    const corestore = new Corestore(path.join(dir, 'corestore'), { primaryKey: seed, unsafe: true });
    await corestore.ready();
    return new Store(dir, seed, corestore);
  }

  // The key pair a node connects and signs with (public key = node id): used for the check-in handshake (step 14A.2).
  nodeKeyPair(name) {
    const s = deriveSigner(this.seed, name); // throws for a name that is not a log name
    return { publicKey: Buffer.from(s.pub, 'hex'), secretKey: Buffer.from(s.sec, 'hex') };
  }

  // The public node id (64 hex) for a log name. Derived from the seed; returns the public key only.
  nodeId(name) {
    return deriveSigner(this.seed, name).pub;
  }

  #logFor(name) {
    const s = isDesignLogName(name) ? deriveDesignSigner(this.seed, name) : deriveSigner(this.seed, name);
    return new Log(s.pub, s.sec);
  }

  async #readBlocks(name) {
    const core = ownCore(this.corestore, name);
    await core.ready();
    const blocks = [];
    for (let i = 0; i < core.length; i++) {
      blocks.push(blockFromBytes(Buffer.from(await core.get(i))));
    }
    await core.close();
    return blocks;
  }

  // The identity log must exist and verify before any node work (ENTRY-FORMAT section 5).
  async #requireIdentity() {
    const blocks = await this.#readBlocks('identity');
    const log = this.#logFor('identity');
    log.hydrate(blocks);
    if (blocks.length !== 1 || !log.verify('identity')) {
      throw new Error('No valid identity log: run init first');
    }
  }

  async #appendBlock(name, bytes) {
    const core = ownCore(this.corestore, name);
    await core.ready();
    await core.append(bytes);
    await core.close();
  }

  // Probe op/0, op/1, ... (or cm/...): the names that hold entries, in order, stopping at the first empty core.
  // Reads op/0, op/1, ... (or cm/...) and stops after LOOK_AHEAD empty names in a row (D84). Returns the names that
  // hold entries, including any after a gap; the empty names that sit before a later log (the gaps); and the number of
  // the highest name that holds entries (-1 if none). Looking at an empty name records an empty log for it in the
  // store, once (LIBRARIES.md 3a).
  async #scanSeries(prefix) {
    const names = [];
    const empty = [];
    let inARow = 0;
    for (let n = 0; inARow < LOOK_AHEAD; n++) {
      const name = `${prefix}/${n}`;
      const core = ownCore(this.corestore, name);
      await core.ready();
      const isEmpty = core.length === 0;
      await core.close();
      if (isEmpty) {
        empty.push(n);
        inARow++;
      } else {
        names.push(name);
        inARow = 0;
      }
    }
    const last = names.length === 0 ? -1 : Number(names[names.length - 1].split('/')[1]);
    return { names, gaps: empty.filter((n) => n < last).map((n) => `${prefix}/${n}`), highest: last };
  }

  async #namesWithEntries(prefix) {
    return (await this.#scanSeries(prefix)).names;
  }

  // The next name is one past the highest name in use (ENTRY-FORMAT.md section 9, D85). A gap is never reused: its name
  // belongs to a log that is missing, and writing there would sign with that log's key.
  async #nextName(prefix) {
    return `${prefix}/${(await this.#scanSeries(prefix)).highest + 1}`;
  }

  // The empty names that sit before a later log in the same series, operational first (D84). [] when there is no gap.
  async seriesGaps() {
    const gaps = [];
    for (const prefix of ['op', 'cm', 'ds']) gaps.push(...(await this.#scanSeries(prefix)).gaps);
    return gaps;
  }

  register(fields) {
    return this.#serial(async () => {
      await this.#requireIdentity();
      const prefix = fields.log === 'commons' ? 'cm' : 'op';
      const name = await this.#nextName(prefix);
      const log = this.#logFor(name);
      log.append({ ...fields, type: 'register', ts: nowTs() });
      await this.#appendBlock(name, log.getBlocks()[0].bytes);
      return { name, nodeId: log.nodeId };
    });
  }

  // ---- designs (step 14.3; D144, ENTRY-FORMAT section 15.3): a design is its own log ds/<n>, one writer. Library
  // functions only. A design is not a node: list(), status() and servedLogs() never show it.

  // The fields a caller may give for a design entry; the rest of the entry (type, id, seq, prev, ts) is made here.
  static #designFields(fields) {
    const allowed = ['description', 'domain', 'open_to_pointers', 'source', 'drive', 'drive_version', 'file_hash'];
    for (const key of Object.keys(fields ?? {})) {
      if (!allowed.includes(key)) {
        const message = `${key}: is not a known field of a design`;
        throw new SchemaError({ field: key, rule: 'unknown-field', message });
      }
    }
    return { ...fields };
  }

  // The name the next new design will have, so that a caller can put the design's file before the entry is written.
  nextDesignName() {
    return this.#serial(() => this.#nextName('ds'));
  }

  // The core's own check of a design entry, with nothing written (as checkSignal does for a signal): `name` is null
  // for a new design, or a design of this folder for a new version. A caller about to put a file passes stand-in
  // values for the three file fields, so that every other field the core would refuse is refused before the file is
  // put (D181).
  checkDesign(name, fields) {
    return this.#serial(async () => {
      const given = Store.#designFields(fields);
      await this.#requireIdentity();
      if (name === null) {
        this.#logFor(await this.#nextName('ds')).check({ ...given, type: 'design', ts: nowTs() });
        return;
      }
      if (!isDesignLogName(name)) throw new Error(NOT_A_DESIGN_NAME);
      const loaded = await this.#loadDesign(name);
      if (loaded.blocks.length === 0) throw new Error(`${name} is not a design of this folder`);
      if (!loaded.valid) throw new Error(`${name} failed its check: refusing to append`);
      loaded.log.check({ ...given, type: 'design-version', ts: nowTs() });
    });
  }

  // A new design: the next ds/<n>, one past the highest in use (a gap is never reused, as for nodes).
  createDesign(fields) {
    return this.#serial(async () => {
      const given = Store.#designFields(fields);
      await this.#requireIdentity();
      const name = await this.#nextName('ds');
      await this.#checkDesignFile(name, given);
      const log = this.#logFor(name);
      log.append({ ...given, type: 'design', ts: nowTs() });
      await this.#appendBlock(name, log.getBlocks()[0].bytes);
      return { name, designId: log.nodeId };
    });
  }

  // A new version of a design of this folder: the whole set again, the newest entry counts.
  addDesignVersion(name, fields) {
    return this.#serial(async () => {
      const given = Store.#designFields(fields);
      await this.#requireIdentity();
      if (!isDesignLogName(name)) throw new Error(NOT_A_DESIGN_NAME);
      const loaded = await this.#loadDesign(name);
      if (loaded.blocks.length === 0) throw new Error(`${name} is not a design of this folder`);
      if (!loaded.valid) throw new Error(`${name} failed its check: refusing to append`);
      await this.#checkDesignFile(name, given);
      const { body } = loaded.log.append({ ...given, type: 'design-version', ts: nowTs() });
      await this.#appendBlock(name, loaded.log.getBlocks()[loaded.log.getBlocks().length - 1].bytes);
      return { name, seq: body.seq };
    });
  }

  async readDesign(name) {
    const { blocks, valid } = await this.#loadDesign(name);
    return { name, blocks, valid };
  }

  // The designs of this folder, ds/0 first, each as its newest entry says.
  async designs() {
    const items = [];
    for (const name of await this.#namesWithEntries('ds')) {
      const { blocks, valid } = await this.#loadDesign(name);
      const newest = blocks[blocks.length - 1].body ?? {};
      items.push({
        name,
        designId: deriveDesignSigner(this.seed, name).pub,
        description: newest.description ?? null,
        domain: newest.domain ?? null,
        openToPointers: newest.open_to_pointers === 'yes',
        source: newest.source ?? null,
        versions: blocks.length,
        valid,
      });
    }
    return items;
  }

  // ---- the designs of other people that this folder keeps (step 14.4; D144 C13, ENTRY-FORMAT 15.3)
  // A copy is kept for every design that a held node cites (a node of this folder, or a replicated log that passes
  // its check). The id goes into the list in sync.json only after every check passed. The list is never a list of
  // node logs: `readReceived` and `receivedCore` look at the replicated list only, and no node writer takes a
  // design copy by name.

  // The design ids kept here, in the order they were added.
  async heldDesigns() {
    return readHeldDesigns(this.dir);
  }

  // The design ids cited by a held node, once each, sorted; the ids of this folder's own designs are left out.
  async citedDesignIds() {
    const own = new Set((await this.designs()).map((d) => d.designId));
    const cited = new Set();
    for (const node of await this.list()) {
      if (node.valid) for (const id of citedFromBlocks((await this.readNode(node.name)).blocks)) cited.add(id);
    }
    for (const key of readReplicated(this.dir)) {
      for (const id of await this.#citedFromReplicated(key)) cited.add(id);
    }
    return [...cited].filter((id) => !own.has(id)).sort();
  }

  // The ids cited by one replicated log. The log is read entry by entry only when its fork or length is not the one
  // the remembered result was made at, and only a log that passed its check is remembered (an incomplete log can
  // become complete without its length changing).
  async #citedFromReplicated(key) {
    const core = await this.receivedCore(key);
    let stamp;
    try {
      stamp = `${core.fork}:${core.length}`;
    } finally {
      await core.close();
    }
    const hit = this.#citedCache.get(key);
    if (hit !== undefined && hit.stamp === stamp) return hit.ids;
    const received = await this.readReceived(key);
    if (!received.ok) {
      this.#citedCache.delete(key);
      return [];
    }
    const ids = citedFromBlocks(received.blocks);
    this.#citedCache.set(key, { stamp, ids });
    return ids;
  }

  // What sync has still to fetch: cited and not yet kept.
  async designsToFetch() {
    const held = new Set(readHeldDesigns(this.dir));
    return (await this.citedDesignIds()).filter((id) => !held.has(id));
  }

  // { kind: 'own', name } for a design of this folder, { kind: 'held' } for a kept copy, or null.
  async knownDesign(id) {
    const own = (await this.designs()).find((d) => d.designId === id);
    if (own) return { kind: 'own', name: own.name };
    return readHeldDesigns(this.dir).includes(id) ? { kind: 'held' } : null;
  }

  // The checked entries of the design log of `id` held in the corestore, checked as a design log. `whole` (listing a
  // copy) wants every announced entry; a read of a kept copy takes the entries downloaded from the start, as the room's
  // copyOf does, because a version the designer appended later is announced but not brought in (14.6, finding 2).
  // `upTo` (14A.5, D147 (9b)) names the exact number of entries to read: the recorded length of a kept copy, or the
  // length a refresh has just downloaded. Every entry up to it must be held; entries after it are never looked at.
  async #designBlocks(id, { whole, upTo = null, maxBytes = MAX_DESIGN_BYTES }) {
    const core = this.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
    try {
      await core.ready();
      const length = upTo ?? (whole ? core.length : core.contiguousLength);
      if (length === 0 || ((whole || upTo !== null) && !(await core.has(0, length)))) {
        return { ok: false, reason: 'incomplete' };
      }
      if (length > MAX_DESIGN_ENTRIES) return { ok: false, reason: 'too-long' };
      // The announced byte length is looked at before any block is read when it describes exactly the entries read;
      // a read of a shorter prefix (a recorded length) is held to the limit block by block, below.
      if (length === core.length) {
        const info = await core.info();
        if (info.byteLength > maxBytes) return { ok: false, reason: 'too-big' };
      }
      const signers = core.manifest?.signers;
      if (!signers || signers.length !== 1 || Buffer.from(signers[0].publicKey).toString('hex') !== id) {
        return { ok: false, reason: 'bad-signer' };
      }
      const blocks = [];
      let bytes = 0;
      for (let i = 0; i < length; i++) {
        const raw = Buffer.from(await core.get(i, { wait: false }));
        bytes += raw.length;
        if (bytes > maxBytes) return { ok: false, reason: 'too-big' };
        blocks.push(blockFromBytes(raw));
      }
      if (!verifyEntries(id, blocks, 'design')) return { ok: false, reason: 'bad-entries' };
      return { ok: true, blocks };
    } catch {
      return { ok: false, reason: 'bad-entries' };
    } finally {
      await core.close();
    }
  }

  // Lists a design copy that sync has fetched, after the checks: the id is cited by a held node, the log is whole,
  // has the design id as its only signer and passes the design-log check. { ok: true } or { ok: false, reason }.
  // `length` (14A.6b, L3) is the number of entries sync downloaded and checked: exactly that many are checked and kept.
  keepDesign(id, { length = null, maxBytes = MAX_DESIGN_BYTES } = {}) {
    return this.#serial(async () => {
      if (!isLogKey(id) || !(await this.citedDesignIds()).includes(id)) return { ok: false, reason: 'not-cited' };
      const held = readHeldDesigns(this.dir);
      if (held.includes(id)) return { ok: true };
      // One key is never in both lists: the replicated list downloads without the design limits (14.6, finding 3).
      const replicated = readReplicated(this.dir);
      if (replicated.includes(id) || replicated.includes(logKeyFromNodeId(id))) {
        return { ok: false, reason: 'replicated' };
      }
      const checked = await this.#designBlocks(id, { whole: length === null, upTo: length, maxBytes });
      if (!checked.ok) return { ok: false, reason: checked.reason };
      writeHeldDesigns(this.dir, [...held, id], { ...readHeldDesignLengths(this.dir), [id]: checked.blocks.length });
      return { ok: true };
    });
  }

  // The entries of a kept design copy, checked again; nothing for an id that is not listed. A copy with a recorded
  // length is read at exactly that length; an old file without one is read as before, from the entries downloaded
  // from the start.
  async readHeldDesign(id, { maxBytes = MAX_DESIGN_BYTES } = {}) {
    if (!readHeldDesigns(this.dir).includes(id)) return { ok: false, reason: 'not-held' };
    return this.#designBlocks(id, { whole: false, upTo: readHeldDesignLengths(this.dir)[id] ?? null, maxBytes });
  }

  // How many entries the kept copy of `id` has: the recorded length, else what is read from the start; null when the
  // id is not kept or the copy cannot be read.
  async heldDesignLength(id) {
    const recorded = readHeldDesignLengths(this.dir)[id];
    if (recorded !== undefined) return recorded;
    const read = await this.readHeldDesign(id);
    return read.ok ? read.blocks.length : null;
  }

  // D147 (9b): a kept copy gets the longer log a peer announced. `length` is the number of entries sync has just
  // downloaded (takeDesign). The copy is replaced, which means its recorded length goes up, only if the whole log up
  // to that length passes the design-log check; otherwise nothing changes and the old copy stays.
  refreshDesign(id, length, { maxBytes = MAX_DESIGN_BYTES } = {}) {
    return this.#serial(async () => {
      const held = readHeldDesigns(this.dir);
      if (!isLogKey(id) || !held.includes(id)) return { ok: false, reason: 'not-held' };
      if (!Number.isInteger(length) || length < 1) return { ok: false, reason: 'bad-length' };
      if (!(await this.citedDesignIds()).includes(id)) return { ok: false, reason: 'not-cited' };
      const replicated = readReplicated(this.dir);
      if (replicated.includes(id) || replicated.includes(logKeyFromNodeId(id))) {
        return { ok: false, reason: 'replicated' };
      }
      // An old file has no recorded length: the entries downloaded from the start cannot say what was kept, so the
      // whole log up to `length` is checked and its length is recorded.
      const recorded = readHeldDesignLengths(this.dir)[id];
      if (recorded !== undefined && length <= recorded) return { ok: false, reason: 'not-longer' };
      const checked = await this.#designBlocks(id, { whole: false, upTo: length, maxBytes });
      if (!checked.ok) return { ok: false, reason: checked.reason };
      writeHeldDesigns(this.dir, held, { ...readHeldDesignLengths(this.dir), [id]: length });
      return { ok: true, length };
    });
  }

  // The design logs of this folder, as `servedLogs` lists the node logs: what sync serves. Held copies are not served.
  async servedDesigns() {
    const served = [];
    for (const name of await this.#namesWithEntries('ds')) served.push({ name, key: await this.#keyOf(name) });
    return served;
  }

  // Load a node log from disk and check it. Never throws on bad data; says valid: false instead.
  async #loadNode(name) {
    if (name !== 'identity' && !/^(op|cm)\//.test(name)) throw new Error(NOT_A_LOG_NAME);
    // The name rule comes before any log is opened: opening a log by name leaves a record (LIBRARIES.md 3a).
    const log = this.#logFor(name); // throws for names derivation.js rejects
    const blocks = await this.#readBlocks(name);
    log.hydrate(blocks);
    let valid = false;
    try { valid = blocks.length > 0 && log.verify(name === 'identity' ? 'identity' : 'node'); } catch { valid = false; }
    return { log, blocks, valid };
  }

  // Load a design log from disk and check it as a design log (D144). Never throws on bad data. Only a design name is
  // accepted here, and `#loadNode` above never accepts one, so no node writer can reach a design log (step 14.3).
  async #loadDesign(name) {
    if (!isDesignLogName(name)) throw new Error(NOT_A_DESIGN_NAME);
    const log = this.#logFor(name);
    const blocks = await this.#readBlocks(name);
    log.hydrate(blocks);
    let valid = false;
    try { valid = blocks.length > 0 && log.verify('design'); } catch { valid = false; }
    return { log, blocks, valid };
  }

  // Reads a log by name: identity, a node or (for the backup) a design. A reader only; no writer uses it.
  async readNode(name) {
    const { blocks, valid } = isDesignLogName(name) ? await this.#loadDesign(name) : await this.#loadNode(name);
    return { name, blocks, valid };
  }

  // Load and verify the node log; throw if a signal cannot be added to it. Appends nothing.
  // `retiredMessage` is the sentence for a node that is retired; a witness entry has its own (D128).
  async #loadForSignal(name, retiredMessage = `${name} is retired: refusing to append a signal after retirement`) {
    await this.#requireIdentity();
    const loaded = await this.#loadNode(name);
    if (loaded.blocks.length === 0) throw new Error(`${name} is not registered: register it first`);
    if (!loaded.valid) throw new Error(`${name} failed its check: refusing to append`);
    // D10: refuse on write only. Verify and import still accept a log that already has a signal after retired.
    if (loaded.blocks.some((b) => b.body?.signal_type === 'retired')) {
      throw new Error(retiredMessage);
    }
    return loaded;
  }

  // Throws unless this folder holds a copy of signal number `number` of the node `nodeIdHex` (D128 (4)): one of this
  // identity's own node logs, or a replicated log that passes readReceivedByNodeId. The register entry (0) is not a
  // signal, and an entry that is not of type signal does not count.
  async #requireHeldSignal(nodeIdHex, number) {
    if (number < 1) throw new Error(SIGNAL_BELOW_ONE);
    let blocks = null;
    const own = (await this.#ownNodes()).find((n) => n.nodeId === nodeIdHex);
    if (own !== undefined) {
      const loaded = await this.#loadNode(own.name);
      if (loaded.valid) blocks = loaded.blocks;
    } else {
      const copy = await this.readReceivedByNodeId(nodeIdHex).catch(() => ({ ok: false }));
      if (copy.ok) blocks = copy.blocks;
    }
    if (blocks === null || blocks[number]?.body?.type !== 'signal') throw new Error(SIGNAL_NOT_HELD);
    // the hash of the held block: exactly the value the next entry would store as `prev` (ENTRY-FORMAT 16.1)
    return blake2b256(blocks[number].bytes.toString('hex'));
  }

  // D165, D167: a new entry that cites a signal also carries the hash of the block it holds, `signal_hash` for a
  // witness entry and `resolved_via_hash` for a signal. The writer computes it; a value the caller passes is
  // replaced, and one passed without the cited field is left for the format to refuse. Old entries are never touched.
  async #withHashes(fields) {
    const out = { ...fields };
    for (const [cite, hashField] of [['signal', 'signal_hash'], ['resolved_via', 'resolved_via_hash']]) {
      if (typeof fields[cite] !== 'string') continue;
      const [id, number] = fields[cite].split(':');
      out[hashField] = await this.#requireHeldSignal(id, Number(number));
    }
    return out;
  }

  // Resolves if a signal could be added to this node now; otherwise throws the reason. Appends nothing.
  // Lets a caller refuse before asking anyone to type a signal.
  canSignal(name) {
    return this.#serial(async () => {
      await this.#loadForSignal(name);
    });
  }

  // Resolves if `fields` would be accepted by `signal` now, and writes nothing: the same checks of the node and of the
  // body (Log.check runs validateBody exactly as Log.append does), but not the writer rule for an attachment, which
  // needs the file in the drive. A caller that is about to put a file first passes stand-in values for the three
  // attachment fields, so that every other field the core would refuse is refused before the file is put (10.5b, M1).
  checkSignal(name, fields) {
    return this.#serial(async () => {
      const { log } = await this.#loadForSignal(name);
      log.check({ ...fields, type: 'signal', ts: nowTs() });
    });
  }

  // ---- attachments (D122, ENTRY-FORMAT sections 9 and 12): one Hyperdrive per node, in the Corestore namespace
  // dr/op/<n> or dr/cm/<n>. The drive is made only when a file is put. Whether one exists is looked at through its
  // index core, which Hyperdrive names 'db' (checked in source: makeBee in hyperdrive 13.3.4), because opening a
  // Hyperdrive that does not exist would make it.

  #driveNamespace(name) {
    if (name === 'identity') throw new Error(NOT_A_LOG_NAME);
    deriveSigner(this.seed, name); // throws for a name that is not a log name
    return `dr/${name}`;
  }

  async #hasDrive(namespace) {
    const session = this.corestore.namespace(namespace);
    try {
      const core = session.get({ name: 'db', allowFork: false }); // the drive's own index core (step 16.8b)
      await core.ready();
      const has = core.length > 0;
      await core.close();
      return has;
    } finally {
      await session.close();
    }
  }

  async #withDrive(namespace, fn) {
    const drive = new Hyperdrive(ownDriveStore(this.corestore, namespace));
    try {
      await drive.ready();
      return await fn(drive);
    } finally {
      await drive.close();
    }
  }

  // The bytes the drive of `namespace` holds at `path` as of `version`, or null (no drive, a version the drive has not
  // reached, or no file).
  async #fileAt(namespace, version, path) {
    if (!(await this.#hasDrive(namespace))) return null;
    return this.#withDrive(namespace, async (drive) => {
      if (!Number.isSafeInteger(version) || version < 1 || version > drive.version) return null;
      const view = drive.checkout(version);
      try {
        const bytes = await view.get(path, { wait: false });
        return bytes === null ? null : Buffer.from(bytes);
      } catch {
        return null;
      } finally {
        await view.close();
      }
    });
  }

  // Puts a file into the drive of node `name`, at the path "/" + its hash. The node must be able to take a signal now.
  // Returns { key, version, hash }: the drive key (64 hex), the drive's version after the put, and the hash (64 hex).
  putAttachment(name, bytes) {
    return this.#serial(async () => {
      const namespace = this.#driveNamespace(name);
      await this.#loadForSignal(name);
      const hash = attachmentHash(bytes);
      return this.#withDrive(namespace, async (drive) => {
        await drive.put(`/${hash}`, Buffer.from(bytes));
        return { key: Buffer.from(drive.key).toString('hex'), version: drive.version, hash };
      });
    });
  }

  // The bytes of a file in the drive of node `name`, as of `version`, or null.
  readAttachment(name, version, hash) {
    return this.#serial(() => this.#fileAt(this.#driveNamespace(name), version, `/${hash}`));
  }

  // The writer rule (owner 2026-10-28): an attachment is written only with both extra fields, in the form of
  // section 12, and only when the link is this node's own drive and the drive holds, at that version, a file with
  // that hash. A missing field on its own, and a signal that is not a learning signal, are left to the schema's
  // messages.
  async #checkAttachment(name, fields) {
    if (typeof fields.attachment !== 'string') return;
    const hasVersion = fields.attachment_version !== undefined;
    const hasHash = fields.attachment_hash !== undefined;
    if (!hasVersion && !hasHash) throw new Error('attachment: needs attachment_version and attachment_hash');
    if (!hasVersion || !hasHash) return;
    const form = /^hyper:\/\/([0-9a-f]{64})\/([0-9a-f]{64})$/.exec(fields.attachment);
    if (form === null) {
      throw new Error('attachment: must be hyper:// then 64 lowercase hex, a slash and 64 lowercase hex');
    }
    if (form[2] !== fields.attachment_hash) throw new Error('attachment: the path in the link must be attachment_hash');
    const namespace = this.#driveNamespace(name);
    if (!(await this.#hasDrive(namespace))) throw new Error('attachment: this node has no drive');
    const driveKey = await this.#withDrive(namespace, (drive) => Buffer.from(drive.key).toString('hex'));
    if (form[1] !== driveKey) throw new Error('attachment: the key in the link is not the drive of this node');
    const version = fields.attachment_version;
    const bytes = await this.#fileAt(namespace, version, `/${fields.attachment_hash}`);
    if (bytes === null) throw new Error('attachment: the drive holds no file with that hash at that version');
    if (attachmentHash(bytes) !== fields.attachment_hash) {
      throw new Error('attachment: the file in the drive does not have the hash in attachment_hash');
    }
  }

  // The cores `angx sync` serves for attachments (D122 (n)): the index core and the blobs core of the drive of every
  // served node that has a drive, never one for a node without. Returns { cores, close }; close ends the drives.
  async servedDrives() {
    const drives = [];
    const cores = [];
    try {
      // The drives of this folder's own nodes and of its own designs (D178 (1)); a kept copy of another's design has
      // no name here, so it has no drive that could be served.
      const namespaces = [
        ...(await this.servedLogs()).map(({ name }) => this.#driveNamespace(name)),
        ...(await this.#namesWithEntries('ds')).map((name) => this.#designDriveNamespace(name)),
      ];
      for (const namespace of namespaces) {
        if (!(await this.#hasDrive(namespace))) continue;
        const drive = new Hyperdrive(ownDriveStore(this.corestore, namespace));
        drives.push(drive);
        await drive.ready();
        cores.push(drive.core, drive.blobs.core);
      }
    } catch (e) {
      for (const drive of drives) await drive.close();
      throw e;
    }
    return { cores, close: async () => { for (const drive of drives) await drive.close(); } };
  }

  // ---- the file of a design version (D178; ENTRY-FORMAT section 15.3): the design's own drive, namespace dr/ds/<n>.

  #designDriveNamespace(name) {
    if (!isDesignLogName(name)) throw new Error(NOT_A_DESIGN_NAME);
    return `dr/${name}`;
  }

  // Puts a file into the drive of design `name`, at the path "/" + its hash. `name` is a design of this folder whose
  // log passes its check, or the next free design name (so the first entry can name a file too). Returns
  // { drive, drive_version, file_hash }: the three fields of the entry that names the file. The entry is written after
  // this, by createDesign or addDesignVersion, which check that the drive holds the file.
  putDesignFile(name, bytes) {
    return this.#serial(async () => {
      await this.#requireIdentity();
      const namespace = this.#designDriveNamespace(name);
      if (!(bytes instanceof Uint8Array)) throw new TypeError('a design file is given as bytes');
      // ENTRY-FORMAT 15.3: the limit is the store's too, not only the wrapper's (step FD.7, finding 4).
      if (bytes.length > ATTACHMENT_MAX) throw new AttachmentError('too-big', 'the file is over 10,000,000 bytes');
      if ((await this.#namesWithEntries('ds')).includes(name)) {
        if (!(await this.#loadDesign(name)).valid) throw new Error(`${name} failed its check: refusing to put a file`);
      } else if (name !== await this.#nextName('ds')) {
        throw new Error(`${name} is not a design of this folder`);
      }
      const hash = attachmentHash(bytes);
      return this.#withDrive(namespace, async (drive) => {
        await drive.put(`/${hash}`, Buffer.from(bytes));
        const key = Buffer.from(drive.key).toString('hex');
        return { drive: `hyper://${key}`, drive_version: drive.version, file_hash: hash };
      });
    });
  }

  // The bytes of a file in the drive of design `name` as of `version`, or null.
  readDesignFile(name, version, hash) {
    return this.#serial(() => this.#fileAt(this.#designDriveNamespace(name), version, `/${hash}`));
  }

  // The writer rule for the three fields of a design entry (D178 (10), as #checkAttachment for a node): when all three
  // are there and in their form, the drive must be this design's own and must hold, at that version, a file with that
  // hash. A missing field and a badly formed one are left to the schema's messages.
  async #checkDesignFile(name, fields) {
    const { drive, drive_version: version, file_hash: hash } = fields;
    if (drive === undefined || version === undefined || hash === undefined) return;
    const form = typeof drive === 'string' ? /^hyper:\/\/([0-9a-f]{64})$/.exec(drive) : null;
    if (form === null || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return;
    const namespace = this.#designDriveNamespace(name);
    if (!(await this.#hasDrive(namespace))) throw new Error('design file: this design has no drive');
    const driveKey = await this.#withDrive(namespace, (d) => Buffer.from(d.key).toString('hex'));
    if (form[1] !== driveKey) throw new Error('design file: the drive in the entry is not the drive of this design');
    const bytes = await this.#fileAt(namespace, version, `/${hash}`);
    if (bytes === null) throw new Error('design file: the drive holds no file with that hash at that version');
    if (attachmentHash(bytes) !== hash) throw new Error('design file: the file in the drive does not have that hash');
  }

  // Load and verify the existing log first; refuse if it fails. Only then append.
  signal(name, fields) {
    return this.#serial(async () => {
      const { log } = await this.#loadForSignal(name);
      if (fields.signal_type === 'learning') await this.#checkAttachment(name, fields);
      if (fields.resolved_via !== undefined) {
        // The schema check comes first, so a badly formed value keeps the schema's sentence; then the cited signal
        // must be held (D73 (e) as changed by D119 (5), D128 (4)).
        log.check({ ...fields, type: 'signal', ts: nowTs() });
        const [cited, number] = fields.resolved_via.split(':');
        await this.#requireHeldSignal(cited, Number(number));
      }
      const { body } = log.append({ ...(await this.#withHashes(fields)), type: 'signal', ts: nowTs() });
      await this.#appendBlock(name, log.getBlocks()[log.getBlocks().length - 1].bytes);
      return { name, seq: body.seq };
    });
  }

  // The checks of a witness entry, shared by checkWitness and witness. Returns the log, ready to append to.
  async #checkedWitness(name, fields) {
    const { log } = await this.#loadForSignal(name, WITNESS_RETIRED);
    if (fields.observed_node_id === this.nodeId(name)) throw new Error(WITNESS_SELF);
    // The register entry is not a signal: ":0" gets its own sentence, not the schema's format sentence.
    if (typeof fields.signal === 'string' && /^[0-9a-f]{64}:0$/.test(fields.signal)) throw new Error(SIGNAL_BELOW_ONE);
    log.check({ ...fields, type: 'witness', ts: nowTs() });
    if (fields.signal !== undefined) {
      const [observed, number] = fields.signal.split(':');
      await this.#requireHeldSignal(observed, Number(number));
    }
    return log;
  }

  // The checks of a witness entry that carries a proof (step 14.2; D144, ENTRY-FORMAT section 15.2): the retired and
  // self refusals of Task 11; then, for "real" and "not-real", a node of this seed is never the observed node (D136
  // S3, D144 C9) and the D130 (f) guard (another node of this seed already has a witness entry about it, whatever
  // the word); for "taken-back", this node's latest word on that id must be "real" or "not-real". Then the proof:
  // "real" needs a receipt (or, about a base, a stamp) and "not-real" a stamp that check (a missing or bad proof gives
  // the approved sentence). With `proofLater` the proof is not required yet (the witness act asks the base for it after
  // these checks). `ts` is the time the entry will carry (the stamp covers it). Returns the log ready to append to.
  async #checkedProven(name, fields, { proofLater = false, ts = nowTs() } = {}) {
    const loaded = await this.#loadForSignal(name, WITNESS_RETIRED);
    const observed = fields.observed_node_id;
    const word = fields.word;
    if (observed === this.nodeId(name)) throw new Error(WITNESS_SELF);
    // D144: a design carries no signals; a design of this folder or a kept copy of another person's is refused
    // first, for every word (step 14.4).
    if ((await this.knownDesign(observed)) !== null) throw new Error(WITNESS_SENTENCES.design);
    const own = await this.#ownNodes();
    if (word === 'real' || word === 'not-real') {
      if (own.some((n) => n.nodeId === observed)) {
        throw new Error(word === 'real' ? WITNESS_SENTENCES.ownReal : WITNESS_SENTENCES.ownNotReal);
      }
      for (const sibling of own) {
        if (sibling.name === name) continue;
        const other = await this.#loadNode(sibling.name);
        const about = (b) => b.body?.type === 'witness' && b.body.observed_node_id === observed;
        if (other.valid && other.blocks.some(about)) throw new Error(WITNESS_SENTENCES.guard);
      }
    } else if (word === 'taken-back') {
      const mine = loaded.blocks.filter((b) => b.body?.type === 'witness' && b.body.observed_node_id === observed);
      const latest = mine.length === 0 ? undefined : mine[mine.length - 1].body.word;
      if (latest !== 'real' && latest !== 'not-real') throw new Error(WITNESS_SENTENCES.nothingToTakeBack);
    }
    const missing = word === 'real' ? WITNESS_SENTENCES.noReceipt : WITNESS_SENTENCES.noStamp;
    if (!proofLater && (word === 'real' || word === 'not-real')) {
      const has = (keys) => keys.some((k) => fields[k] !== undefined);
      if (word === 'real' ? !has(RECEIPT_KEYS) && !has(STAMP_KEYS) : !has(STAMP_KEYS)) throw new Error(missing);
    }
    try {
      // the stamp covers the whole entry as it will be written, the hash of a cited signal included
      const hashed = fields.stamp_base !== undefined ? await this.#withHashes(fields) : fields;
      loaded.log.check({ ...hashed, type: 'witness', ts });
    } catch (e) {
      const proofField = e instanceof SchemaError && (RECEIPT_KEYS.includes(e.field) || STAMP_KEYS.includes(e.field));
      if (proofField && (word === 'real' || word === 'not-real')) throw new Error(missing);
      throw e;
    }
    if (fields.signal !== undefined) {
      const [cited, number] = fields.signal.split(':');
      await this.#requireHeldSignal(cited, Number(number));
    }
    return loaded.log;
  }

  // The checks of a pointer (step 14.5; D144 15.4, owner decisions of 2026-11-08). Halls are never checked (C7). A
  // "taken-back" runs only the retired check and the latest-word check and reads nothing from the design, so a pointer
  // can always be withdrawn. A "worth-seeing" also needs a design this folder holds (own: refused; a kept copy that
  // still checks), whose newest entry says "yes". Returns the log ready to append to.
  async #checkedPointer(name, fields) {
    const loaded = await this.#loadForSignal(name, POINTER_SENTENCES.retired);
    const id = fields.design_id;
    const isId = typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
    if (fields.stance === 'taken-back' && isId) {
      const mine = loaded.blocks.filter((b) => b.body?.type === 'pointer' && b.body.design_id === id);
      if (mine.length === 0 || mine[mine.length - 1].body.stance !== 'worth-seeing') {
        throw new Error(POINTER_SENTENCES.nothingToTakeBack);
      }
    } else if (fields.stance === 'worth-seeing' && isId) {
      const known = await this.knownDesign(id);
      if (known?.kind === 'own') throw new Error(POINTER_SENTENCES.own);
      const copy = known === null ? { ok: false } : await this.readHeldDesign(id);
      if (!copy.ok) throw new Error(POINTER_SENTENCES.noCopy);
      const newest = copy.blocks[copy.blocks.length - 1].body;
      if (newest.open_to_pointers !== 'yes') throw new Error(POINTER_SENTENCES.notOpen);
    }
    loaded.log.check({ ...fields, type: 'pointer', ts: nowTs() });
    return loaded.log;
  }

  // Resolves if `fields` would be accepted by `pointer` now, and writes nothing.
  checkPointer(name, fields) {
    return this.#serial(async () => {
      await this.#checkedPointer(name, fields);
    });
  }

  // The `home` entry of one of this folder's nodes (step 15.6; D171 (2), ENTRY-FORMAT 17.6): the hall the node names
  // once, fixed for ever. Written by itself, with no question, for the hall of a base where a copy of THIS node was
  // left in person (`copiesLeft`: the client's own record, base ids; a slip alone is not enough, and a base whose room
  // refused the copy is not in it). `halls` are the collection logs this folder holds:
  // [{ baseId, collectionId, blocks }]. Two or more such halls at once and no `choice`: nothing is written and the
  // list comes back, so the client can ask. The sentences are W13 to W17 of D171, approved by the owner; nothing
  // prints them yet except after "Error: ".
  home(name, { halls = [], copiesLeft = [], choice } = {}) {
    return this.#serial(async () => {
      await this.#requireIdentity();
      const loaded = await this.#loadNode(name);
      if (loaded.blocks.length === 0) throw new Error(`${name} is not registered: register it first`);
      if (!loaded.valid) throw new Error(`${name} failed its check: refusing to append`);
      const refuse = (code, message) => Object.assign(new Error(message), { code });
      const nodeId = this.nodeId(name);
      if (loaded.blocks.some((b) => b.body?.signal_type === 'retired')) throw refuse('node-retired', HOME_RETIRED);
      if (loaded.blocks.some((b) => b.body?.type === 'home')) throw refuse('home-exists', HOME_EXISTS);
      // a collection log that is not whole, or does not check, is not held
      // Step 15A.2 (reviewer LOW of 15.6): a hall that comes with the base's own identity entry is paired with it: the
      // entry must check, be the entry of the base id, and name this collection log. Both ids are taken from the entry.
      const paired = (h) => {
        if (h.identity === undefined) return true;
        const first = h.identity[0]?.body;
        return h.identity.length === 1 && Log.verifyBlocks(h.identity, 'base')
          && first.node_id === h.baseId && first.collection_node_id === h.collectionId;
      };
      const held = halls.filter((h) => {
        try {
          return paired(h) && h.blocks.length > 0 && h.blocks.every((b) => b.body?.node_id === h.collectionId)
            && Log.verifyBlocks(h.blocks, 'collection');
        } catch { return false; }
      });
      if (held.length === 0) throw refuse('log-failed', HOME_LOG_FAILED);
      // the base's `added` entry for this node, if no later `removed` of it comes after
      const standing = held.map((h) => {
        let at = -1;
        h.blocks.forEach((b, i) => {
          if (b.body.target_node_id !== nodeId) return;
          if (b.body.action === 'added') at = i;
          else if (b.body.action === 'removed') at = -1;
        });
        return { h, at };
      }).filter((e) => e.at >= 0);
      if (standing.length === 0) throw refuse('not-added-here', HOME_NOT_ADDED);
      const placed = standing.filter((e) => copiesLeft.includes(e.h.baseId));
      if (placed.length === 0) throw refuse('no-copy', HOME_NO_COPY);
      let chosen = placed[0];
      if (choice !== undefined) {
        chosen = placed.find((e) => e.h.baseId === choice);
        if (chosen === undefined) throw refuse('not-added-here', HOME_NOT_ADDED);
      } else if (placed.length > 1) {
        return { choose: placed.map((e) => e.h.baseId).sort() };
      }
      const cited = chosen.h.blocks[chosen.at].bytes.toString('hex');
      const hallEntry = `${chosen.h.collectionId}:${chosen.at}:${blake2b256(cited)}`;
      const { body } = loaded.log.append({
        type: 'home', hall_base_id: chosen.h.baseId, hall_entry: hallEntry, ts: nowTs(),
      });
      await this.#appendBlock(name, loaded.log.getBlocks()[loaded.log.getBlocks().length - 1].bytes);
      return { written: { name, seq: body.seq }, hall: chosen.h.baseId };
    });
  }

  // A pointer entry in the log of one of this folder's nodes: { design_id, stance, message? } (D144 15.4). Refused with
  // the approved sentence, nothing written.
  pointer(name, fields) {
    return this.#serial(async () => {
      const log = await this.#checkedPointer(name, fields);
      const { body } = log.append({ ...fields, type: 'pointer', ts: nowTs() });
      await this.#appendBlock(name, log.getBlocks()[log.getBlocks().length - 1].bytes);
      return { name, seq: body.seq };
    });
  }

  // Resolves if `fields` would be accepted by `witnessProven` now, and writes nothing.
  checkWitnessProven(name, fields, options) {
    return this.#serial(async () => {
      await this.#checkedProven(name, fields, options);
    });
  }

  // The fingerprint (src/stamp.js) of the witness entry `fields` would make now, and the time it will carry: what the
  // writer sends the base to be stamped (D195 (1)). Writes nothing. Give the same `ts` to `witnessProven`; `ts`, if
  // given, is used instead of the time now (to check a stamp asked for earlier).
  witnessStampFingerprint(name, fields, { ts = nowTs() } = {}) {
    return this.#serial(async () => {
      const log = await this.#checkedProven(name, fields, { proofLater: true, ts });
      const body = log.check({ ...(await this.#withHashes(fields)), type: 'witness', ts });
      return { fingerprint: entryFingerprint(body), ts };
    });
  }

  // A witness entry with its proof (D144, D195): the receipt group of a "real" about a node, the stamp group of a
  // "not-real" or of a word about a base, or a "taken-back". Refused with the approved sentence, nothing written.
  // `ts` is the time the stamp was made for. The Task 11 `witness` below is not changed.
  witnessProven(name, fields, { ts = nowTs() } = {}) {
    return this.#serial(async () => {
      const log = await this.#checkedProven(name, fields, { ts });
      const { body } = log.append({ ...(await this.#withHashes(fields)), type: 'witness', ts });
      await this.#appendBlock(name, log.getBlocks()[log.getBlocks().length - 1].bytes);
      return { name, seq: body.seq };
    });
  }

  // Resolves if `fields` would be accepted by `witness` now, and writes nothing: lets a caller refuse before it asks
  // anyone to confirm.
  checkWitness(name, fields) {
    return this.#serial(async () => {
      await this.#checkedWitness(name, fields);
    });
  }

  // A witness entry (D128, ENTRY-FORMAT section 13): written in the witness's own node log. Refused when the node is
  // retired, when it is the observed node, when the fields are not valid (an attachment is an unknown field), or when a
  // signal is given that no held copy has. Nothing is written on a refusal.
  witness(name, fields) {
    return this.#serial(async () => {
      const log = await this.#checkedWitness(name, fields);
      const { body } = log.append({ ...(await this.#withHashes(fields)), type: 'witness', ts: nowTs() });
      await this.#appendBlock(name, log.getBlocks()[log.getBlocks().length - 1].bytes);
      return { name, seq: body.seq };
    });
  }

  // Whether this folder holds signal number `number` of the node `nodeIdHex` (the same test the writer applies).
  holdsSignal(nodeIdHex, number) {
    return this.#serial(async () => {
      try {
        await this.#requireHeldSignal(nodeIdHex, number);
        return true;
      } catch {
        return false;
      }
    });
  }

  // Every witness word held about one node, from this identity's own node logs and from the replicated logs that pass
  // their checks. `replaced` is true for a word that is not the highest seq of its witness node for this observed node:
  // seq, never ts (D119 (4)). A pure read; nothing is counted. Sorted by witness node id, then seq.
  // `withProof` (step 17.2, D212) adds `proof` to each word: { kind: 'receipt' | 'stamp', baseId } when the entry
  // carries a receipt or a stamp group AND both signatures check right now (checkWitnessProofs), else null. Without
  // the option the words are exactly what they were.
  witnessWords(observedNodeId, { withProof = false } = {}) {
    return this.#serial(async () => {
      const logs = [];
      for (const { name } of await this.#ownNodes()) {
        const loaded = await this.#loadNode(name);
        if (loaded.valid) logs.push(loaded.blocks);
      }
      for (const key of readReplicated(this.dir)) {
        const copy = await this.readReceived(key).catch(() => ({ ok: false }));
        if (copy.ok) logs.push(copy.blocks);
      }
      // the same reading the nodes of a room are shown with (src/node-view.js, step 17.3b.2)
      return wordsAbout(logs, observedNodeId, { withProof });
    });
  }

  // The blocks of every log this folder holds that passes its checks: this identity's own node logs and the replicated
  // logs (step 17.4b, D221). The patterns of a node are counted from these, and only from these. A pure read.
  heldLogs() {
    return this.#serial(async () => {
      const logs = [];
      for (const { name } of await this.#ownNodes()) {
        const loaded = await this.#loadNode(name);
        if (loaded.valid) logs.push(loaded.blocks);
      }
      for (const key of readReplicated(this.dir)) {
        const copy = await this.readReceived(key).catch(() => ({ ok: false }));
        if (copy.ok) logs.push(copy.blocks);
      }
      return logs;
    });
  }

  // Add already-verified entries (byte arrays) to a log. Entries the store already holds must be identical;
  // any difference at a held position refuses everything. Only the missing tail is appended.
  importBlocks(name, newBytes) {
    return this.#serial(async () => {
      const held = await this.#readBlocks(name);
      const common = Math.min(held.length, newBytes.length);
      for (let i = 0; i < common; i++) {
        if (!held[i].bytes.equals(newBytes[i])) {
          throw new TransferError(`${name}: conflict at position ${i}: stored bytes differ from the imported bytes`, 'conflict', { log: name, position: i });
        }
      }
      for (let i = held.length; i < newBytes.length; i++) await this.#appendBlock(name, newBytes[i]);
      return { name, added: Math.max(0, newBytes.length - held.length) };
    });
  }

  async list() {
    const items = [];
    for (const prefix of ['op', 'cm']) {
      for (const name of await this.#namesWithEntries(prefix)) {
        const { blocks, valid } = await this.#loadNode(name);
        const reg = blocks[0].body ?? {};
        items.push({
          name,
          nodeId: deriveSigner(this.seed, name).pub,
          nodeType: reg.node_type ?? null,
          description: reg.description ?? null,
          // A readable registration with no location (optional since D182) gives '' (nothing to show); null stays
          // "could not be read".
          location: reg.location ?? (typeof reg.description === 'string' ? '' : null),
          entries: blocks.length,
          // Only entries that read as signals count (a tampered log may hold garbage); D58, D59.
          signalCount: blocks.filter((b) => b.body?.type === 'signal').length,
          retired: blocks.some((b) => b.body?.type === 'signal' && b.body.signal_type === 'retired'),
          valid,
        });
      }
    }
    return items;
  }

  async status() {
    const blocks = await this.#readBlocks('identity');
    const log = this.#logFor('identity');
    log.hydrate(blocks);
    let identityValid = false;
    try { identityValid = blocks.length === 1 && log.verify('identity'); } catch { identityValid = false; }
    const identity = deriveSigner(this.seed, 'identity').pub;
    // D40: a seed with an empty identity log means setup did not finish.
    if (blocks.length === 0) {
      return { state: 'incomplete', message: INCOMPLETE_MESSAGE, identity, clientType: null, identityValid: false, nodeCount: 0 };
    }
    const nodeCount = (await this.#namesWithEntries('op')).length + (await this.#namesWithEntries('cm')).length;
    return {
      state: 'ready',
      identity,
      clientType: identityValid ? (blocks[0].body.client_type ?? null) : null,
      identityValid,
      nodeCount,
    };
  }

  // The Hypercore keys of the owner's own logs: the identity log and every node log that holds entries.
  async #ownKeys() {
    const names = ['identity', ...(await this.#namesWithEntries('op')), ...(await this.#namesWithEntries('cm'))];
    const keys = new Set();
    for (const name of names) keys.add(await this.#keyOf(name));
    return keys;
  }

  // The Hypercore key (64 hex) of a log by name: what a peer asks with.
  async #keyOf(name) {
    const core = ownCore(this.corestore, name);
    await core.ready();
    const hex = Buffer.from(core.key).toString('hex');
    await core.close();
    return hex;
  }

  // The logs `angx sync` serves (D83): every node log of this identity, open or consent-required, even a retired
  // or damaged one; never the identity log and never a replicated log. Operational first, then commons.
  async servedLogs() {
    const served = [];
    for (const name of [...(await this.#namesWithEntries('op')), ...(await this.#namesWithEntries('cm'))]) {
      served.push({ name, key: await this.#keyOf(name) });
    }
    return served;
  }

  // The keys of the logs this folder replicates, in the order they were added (D77, D80).
  async replicated() {
    return readReplicated(this.dir);
  }

  // Adds a log key to the list to replicate. It starts no network. A bad key or one of the owner's own logs is refused
  // (D75 (c), D87 (e)); a key already in the list stays once, with no error.
  addReplicated(key) {
    return this.#serial(async () => {
      if (!isLogKey(key)) throw new Error(REPLICATE_BAD_KEY);
      if ((await this.#ownKeys()).has(key)) throw new Error(REPLICATE_OWN_KEY);
      // A design is not a node log: an own design (by its key or by its id) and a kept copy are refused (step 14.4).
      for (const design of await this.designs()) {
        if (key === design.designId || key === logKeyFromNodeId(design.designId)) throw new Error(REPLICATE_OWN_KEY);
      }
      for (const id of readHeldDesigns(this.dir)) {
        if (key === id || key === logKeyFromNodeId(id)) throw new Error(REPLICATE_HELD_DESIGN);
      }
      const list = readReplicated(this.dir);
      if (list.includes(key)) return;
      writeReplicated(this.dir, [...list, key]);
    });
  }

  // A replicated log as a read-only core (D75, D78). Only a key in the replicated list is opened. writable: false makes
  // the session refuse every append, even one that passes a signature or writable: true.
  async receivedCore(key) {
    if (!isLogKey(key) || !readReplicated(this.dir).includes(key)) {
      throw new Error('receivedCore: that key is not in the replicated list');
    }
    const core = this.corestore.get({ key, writable: false });
    await core.ready();
    return core;
  }

  // Checks a replicated core before anything is shown (D78 (c), D83): every entry must be held, the manifest must have
  // exactly one signer, and that signer's key must be the node_id of every entry. Returns { ok: true } or
  // { ok: false, reason } with an internal reason, not a sentence. It checks who signed the core; Log.verify() checks
  // the entries.
  // The limits (14A.5, D150 (10)) are looked at first, from the length and byte length the core knows, before any entry
  // is read. `limits` is for tests; every other caller gets 10000 entries and 64 MiB.
  async checkReceived(key, { maxEntries = MAX_NODE_ENTRIES, maxBytes = MAX_NODE_BYTES } = {}) {
    const core = await this.receivedCore(key);
    try {
      const tooLong = core.length > maxEntries;
      if (tooLong || (await core.info()).byteLength > maxBytes) return { ok: false, reason: 'too-large' };
      if (core.length === 0 || !(await core.has(0, core.length))) return { ok: false, reason: 'incomplete' };
      const signers = core.manifest?.signers;
      if (!signers || signers.length !== 1) return { ok: false, reason: 'bad-manifest' };
      const signer = Buffer.from(signers[0].publicKey).toString('hex');
      for (let i = 0; i < core.length; i++) {
        let nodeId;
        try {
          nodeId = JSON.parse(Buffer.from(await core.get(i, { wait: false })).toString('utf8'))?.body?.node_id;
        } catch { /* not readable: refused below */ }
        if (typeof nodeId !== 'string') return { ok: false, reason: 'unreadable-entry' };
        if (nodeId !== signer) return { ok: false, reason: 'signer-mismatch' };
      }
      return { ok: true };
    } finally {
      await core.close();
    }
  }

  // The only way to read the entries of a replicated log (D78 (c), D83): checkReceived first, then the entries are
  // verified for the signer's node_id. Returns { ok: true, nodeId, blocks } or { ok: false, reason } with no entries.
  async readReceived(key) {
    const checked = await this.checkReceived(key);
    if (!checked.ok) return checked;
    const core = await this.receivedCore(key);
    try {
      const blocks = [];
      for (let i = 0; i < core.length; i++) {
        blocks.push(blockFromBytes(Buffer.from(await core.get(i, { wait: false }))));
      }
      const nodeId = Buffer.from(core.manifest.signers[0].publicKey).toString('hex');
      // A replicated log is a node log: the identity log is not shared in Task 8 (D83 (c)).
      if (!verifyEntries(nodeId, blocks, 'node')) return { ok: false, reason: 'failed-verification' };
      return { ok: true, nodeId, blocks };
    } finally {
      await core.close();
    }
  }

  // A reader that holds only a node id (D108 (a), D111): the log key is worked out from it, and the log is read through
  // readReceived, so the same checks apply. The key must already be in the replicated list. A log fetched from the
  // calculated key is returned only if the signer, and the entries through verifyEntries, are tied to this node id.
  async readReceivedByNodeId(nodeIdHex) {
    const result = await this.readReceived(logKeyFromNodeId(nodeIdHex));
    if (result.ok && result.nodeId !== nodeIdHex) return { ok: false, reason: 'signer-mismatch' };
    return result;
  }

  // ---- the library (D114 (h)): library.json says which nodes are in it and whether it is on; the library is rebuilt
  // from library.json every time that changes, whether the switch is on or off. The answer is never written into a
  // node log.

  // Every node log of this identity that holds entries, with its public id.
  async #ownNodes() {
    const names = [...(await this.#namesWithEntries('op')), ...(await this.#namesWithEntries('cm'))];
    return names.map((name) => ({ name, nodeId: deriveSigner(this.seed, name).pub }));
  }

  // library.json for a change. A damaged file refuses the change: writing would replace a list that could not be read.
  #settingsForChange() {
    const settings = readLibrarySettings(this.dir);
    if (settings.problem !== null) {
      const error = new Error(LIBRARY_DAMAGED_SHOWN);
      error.code = 'LIBRARY_DAMAGED';
      throw error;
    }
    return settings;
  }

  // Makes the library match library.json exactly: a line for each id in it that is a node of this identity, signed
  // with that node's own secret (the first 32 bytes of its derived secret). An id that is no node here is skipped. The
  // library is the one of this process (see library()); serving it is src/sync.js.
  async #syncLibrary() {
    const inLibrary = new Set(readLibrarySettings(this.dir).nodes);
    const entries = [];
    for (const { name, nodeId } of await this.#ownNodes()) {
      if (inLibrary.has(nodeId)) entries.push({ nodeId, seedHex: deriveSigner(this.seed, name).sec.slice(0, 64) });
    }
    // the second kind of line (D217): nodes of others the steward replicates and put in the library; never an own node
    const own = new Set(entries.map((e) => e.nodeId));
    // 17.5d.2b (A17): only a node whose log is still on the replicated list. A stop between the two writes of
    // removeReplicated leaves a stale id in library.json; it never becomes a line.
    const stillReplicated = new Set(readReplicated(this.dir));
    for (const nodeId of readLibraryReplicates(this.dir)) {
      if (!own.has(nodeId) && stillReplicated.has(logKeyFromNodeId(nodeId))) entries.push({ nodeId, replicates: true });
    }
    const library = await this.library();
    await library.sync(entries);
    // A one-shot change leaves nothing open on the library folder; only a running sync keeps the library open.
    if (!this.#holdLibrary) await library.close();
  }

  // Set by src/sync.js while it serves the library, so that a change made in this process does not close it.
  holdLibrary(hold) {
    this.#holdLibrary = hold === true;
  }

  // Makes the library match library.json again, in order with every other change (D114 (h): when angx sync starts, and
  // when library.json was edited by hand while it runs).
  rebuildLibrary() {
    return this.#serial(() => this.#syncLibrary());
  }

  // What the library screens show: the switch, the nodes in the library, and the replicated list, which comes from
  // sync.json and not from library.json (D114 (f)). A damaged library.json reads as off with no nodes.
  async libraryView() {
    const settings = readLibrarySettings(this.dir);
    const inLibrary = new Set(settings.nodes);
    const nodes = (await this.list())
      .filter((n) => inLibrary.has(n.nodeId))
      .map((n) => ({
        name: n.name,
        nodeId: n.nodeId,
        nodeType: n.nodeType,
        description: n.description,
        location: n.location,
        signalCount: n.signalCount,
      }));
    const replicated = [];
    for (const key of readReplicated(this.dir)) replicated.push({ key, description: await this.#copyDescription(key) });
    // The library key is part of the answer only while the library is on (D114 (c)); it can always be worked out from
    // the seed, but it is given out only then.
    const view = { problem: settings.problem, on: settings.on, nodes, replicated };
    if (settings.on) view.key = deriveLibrary(this.seed).key;
    return view;
  }

  // The description of a replicated node, only when its copy is held and every check passes; otherwise null.
  async #copyDescription(key) {
    const result = await this.readReceived(key);
    if (!result.ok) return null;
    const body = result.blocks[0]?.body;
    return body?.type === 'register' && typeof body.description === 'string' ? body.description : null;
  }

  setLibraryOn(on) {
    return this.#serial(async () => {
      if (typeof on !== 'boolean') throw new Error('library: on must be true or false');
      const settings = this.#settingsForChange();
      writeLibrarySettings(this.dir, { on, nodes: settings.nodes });
      await this.#syncLibrary();
      return { on };
    });
  }

  // Adds a node to the library, or takes it out, by its log name. The id goes into library.json and the library is
  // rebuilt.
  setLibraryNode(name, inLibrary) {
    return this.#serial(async () => {
      if (typeof inLibrary !== 'boolean') throw new Error('library: inLibrary must be true or false');
      const node = typeof name === 'string' ? (await this.#ownNodes()).find((n) => n.name === name) : undefined;
      if (node === undefined) throw new Error('node: is not registered');
      const settings = this.#settingsForChange();
      const present = settings.nodes.includes(node.nodeId);
      if (inLibrary !== present) {
        const nodes = inLibrary ? [...settings.nodes, node.nodeId] : settings.nodes.filter((id) => id !== node.nodeId);
        writeLibrarySettings(this.dir, { on: settings.on, nodes });
      }
      // A node taken out that was never in leaves no trace; anything else rebuilds, which also heals a stopped
      // earlier change.
      if (inLibrary || present) await this.#syncLibrary();
      return { name, inLibrary };
    });
  }

  // Puts a node of someone else in the library, or takes it out (step 17.3b.3, D217; D209 (6); ENTRY-FORMAT section
  // 11.1). Only a node this folder replicates AND holds, whose log checks, can go in. The line says
  // "replicates" and carries
  // no claim. Taking it out when it was never in leaves no trace.
  setLibraryReplicated(nodeId, inLibrary) {
    return this.#serial(async () => {
      if (typeof inLibrary !== 'boolean') throw new Error('library: inLibrary must be true or false');
      const settings = this.#settingsForChange();
      const present = readLibraryReplicates(this.dir).includes(nodeId);
      if (inLibrary) {
        const key = isLogKey(nodeId) ? logKeyFromNodeId(nodeId) : null;
        const held = key !== null && readReplicated(this.dir).includes(key)
          ? await this.readReceived(key).catch(() => ({ ok: false })) : { ok: false };
        if (held.ok !== true || held.nodeId !== nodeId) throw new Error('library: that node is not one you replicate');
      }
      if (inLibrary !== present) {
        const list = readLibraryReplicates(this.dir);
        const replicates = inLibrary ? [...list, nodeId] : list.filter((id) => id !== nodeId);
        writeLibrarySettings(this.dir, { on: settings.on, nodes: settings.nodes, replicates });
      }
      if (inLibrary || present) await this.#syncLibrary();
      return { nodeId, inLibrary };
    });
  }

  // Takes a log key off the list to replicate (step 17.3b.3, D217, "stop replicating"). The copy already
  // held stays on disk (as a copy taken by `sync` does); it is no longer listed or kept up to date. If
  // the node was in the library, its line
  // comes out too: the library never says "replicates" for a node the steward no longer replicates.
  removeReplicated(key) {
    return this.#serial(async () => {
      const list = readReplicated(this.dir);
      if (!list.includes(key)) return;
      writeReplicated(this.dir, list.filter((k) => k !== key));
      const gone = readLibraryReplicates(this.dir).filter((id) => logKeyFromNodeId(id) === key);
      if (gone.length > 0) {
        const settings = readLibrarySettings(this.dir);
        const replicates = readLibraryReplicates(this.dir).filter((id) => !gone.includes(id));
        writeLibrarySettings(this.dir, { on: settings.on, nodes: settings.nodes, replicates });
        await this.#syncLibrary();
      }
    });
  }

  async close() {
    if (this.#library !== null) await (await this.#library).close();
    await this.corestore.close();
  }
}
