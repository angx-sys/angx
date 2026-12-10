import path from 'node:path';
import Corestore from 'corestore';
import Hyperbee from 'hyperbee';
import { sign, verify } from './crypto.js';
import { deriveLibrary } from './derivation.js';
import { ownCore } from './own-core.js';
import { readLibrarySettings, writeLibrarySettings } from './library-settings.js';

// The library (D108 (c) to (e), D110 (d), (i), D112, ENTRY-FORMAT section 11): a Hyperbee in its own Hypercore,
// one line for each node on it: the node id as key and the node's signed claim as value, both strict lowercase
// hex. It is rebuildable data and is not signed as a whole. Nothing read from a library is trusted until its
// claim checks, and a library never feeds a log result: it is only a list of node ids.
//
// Where it lives, and why. Corestore answers for any core on its disk when a peer asks for it by its discovery key,
// announced or not (corestore 7.15.0, index.js 487-504 and 521-524). So the library is kept in a Corestore of its own
// (library-corestore in the data folder), which nothing replicates as a whole, and the library core is attached to a
// connection only by serve(), only while library.json says the switch is on. Switching off closes that Corestore, which
// ends the serving on connections that are open. While the switch is off the core is opened only for the moment a
// local call needs it and is closed again, and it is never attached to a connection.

export const MAX_LINES = 10000; // the most lines a reader looks at; more is refused, not cut (step 9.7, decision 8)
// The most bytes a reader downloads from one library: 16 MiB. An honest library of 10,000 lines measured 3,392,843
// bytes (339 for each line, 2026-10-26), so this is about five times that. A few lines with huge blocks stay under
// the line cap, so the size is checked as well (D112 (c)).
export const MAX_BYTES = 16 * 1024 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const LABEL = Buffer.from('angx/library-claim/v1', 'ascii'); // 21 bytes
const SEPARATOR = Buffer.from([0]);
const NOT_THEIRS = 'library: that secret does not belong to that node id';
const TOO_MANY = 'library: more nodes than the line limit';
export const BAD_KEY = 'library: a library key is 64 lowercase hex characters';

// The 86 signed bytes of a claim, as hex (ENTRY-FORMAT section 11). Both keys must already be checked.
function claimMessageHex(libraryKeyHex, nodeIdHex) {
  const parts = [LABEL, SEPARATOR, Buffer.from(libraryKeyHex, 'hex'), Buffer.from(nodeIdHex, 'hex')];
  return Buffer.concat(parts).toString('hex');
}

// The node signs "this node belongs to the library with this key". `nodeSeedHex` is the node's 32-byte secret seed.
export function signClaim(nodeSeedHex, libraryKeyHex, nodeIdHex) {
  if (typeof nodeSeedHex !== 'string' || !HEX64.test(nodeSeedHex)) throw new Error(NOT_THEIRS);
  if (typeof libraryKeyHex !== 'string' || !HEX64.test(libraryKeyHex)) throw new Error(BAD_KEY);
  if (typeof nodeIdHex !== 'string' || !HEX64.test(nodeIdHex)) throw new Error(NOT_THEIRS);
  return sign(nodeSeedHex, claimMessageHex(libraryKeyHex, nodeIdHex));
}

// True only for a strict-hex claim that checks under the node id over the bytes built from the library key held.
export function verifyClaim(libraryKeyHex, nodeIdHex, claimHex) {
  if (typeof libraryKeyHex !== 'string' || !HEX64.test(libraryKeyHex)) return false;
  if (typeof nodeIdHex !== 'string' || !HEX64.test(nodeIdHex)) return false;
  if (typeof claimHex !== 'string' || !HEX128.test(claimHex)) return false;
  return verify(nodeIdHex, claimMessageHex(libraryKeyHex, nodeIdHex), claimHex);
}

// The value of a line of the second kind, a node the steward replicates (ENTRY-FORMAT section 11.1, D217).
export const REPLICATES_VALUE = 'replicates';

// One Hyperbee pair read as a library line, or null. A line of the first kind has a claim that checks; a line of the
// second kind has the exact value `replicates` and no claim; nothing else is a line. `{ nodeId, claim }` or
// `{ nodeId, claim: null, replicates: true }`.
export function lineOf(key, value, libraryKeyHex) {
  if (typeof key !== 'string' || !HEX64.test(key)) return null;
  if (value === REPLICATES_VALUE) return { nodeId: key, claim: null, replicates: true };
  return verifyClaim(libraryKeyHex, key, value) ? { nodeId: key, claim: value } : null;
}

function newBee(core, readonly) {
  return new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'utf-8', extension: false, readonly });
}

// Reads every line of a Hyperbee whose blocks are all held here, and keeps the lines whose claim checks. Never throws:
// a core that is not a Hyperbee, or has a block it cannot decode, gives problem 'unreadable'.
//   { lines: [{ nodeId, claim }] in key order, skipped: lines that did not check, problem }
// problem: null, 'too-large' (more than maxLines), 'no-lines-checkable' (lines, none of which check) or 'unreadable'.
async function readLines(bee, libraryKeyHex, maxLines) {
  try {
    await bee.ready();
    // one block is the header
    if (bee.core.length > maxLines + 1) return { lines: [], skipped: 0, problem: 'too-large' };
    const lines = [];
    let skipped = 0;
    for await (const { key, value } of bee.createReadStream({ limit: maxLines + 1 }, { wait: false })) {
      const line = lineOf(key, value, libraryKeyHex);
      if (line !== null) lines.push(line);
      else skipped++;
    }
    return { lines, skipped, problem: lines.length === 0 && skipped > 0 ? 'no-lines-checkable' : null };
  } catch {
    return { lines: [], skipped: 0, problem: 'unreadable' };
  }
}

function within(promise, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// The owner's library, in a data folder. `seed` is the 32-byte seed buffer; it stays in this process.
export async function openLibrary(dir, seed) {
  const library = new Library(dir, seed);
  return library;
}

class Library {
  #dir;
  #seed;
  #cs = null;
  #bee = null;
  #queue = Promise.resolve();

  constructor(dir, seed) {
    this.#dir = dir;
    this.#seed = seed;
    this.key = deriveLibrary(seed).key; // 64 lowercase hex
  }

  // One call at a time, in order, whether or not an earlier one failed.
  #serial(fn) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #open() {
    if (this.#bee) return this.#bee;
    const cs = new Corestore(path.join(this.#dir, 'library-corestore'), { primaryKey: this.#seed, unsafe: true });
    try {
      const core = ownCore(cs, 'library');
      await core.ready();
      if (Buffer.from(core.key).toString('hex') !== this.key) {
        throw new Error('library: the core does not have the expected key');
      }
      const bee = newBee(core, false);
      await bee.ready();
      this.#cs = cs;
      this.#bee = bee;
      return bee;
    } catch (e) {
      await cs.close();
      throw e;
    }
  }

  async #shut() {
    const bee = this.#bee;
    const cs = this.#cs;
    this.#bee = null;
    this.#cs = null;
    if (bee) await bee.close();
    if (cs) await cs.close();
  }

  // Runs fn with the open Hyperbee. Kept open only while the switch is on.
  async #use(fn) {
    try {
      return await fn(await this.#open());
    } finally {
      if (!readLibrarySettings(this.#dir).on) await this.#shut();
    }
  }

  // Makes the library match the entries { nodeId, seedHex } exactly (D113): a line for each entry, and no other line.
  // Missing lines are added. If any line has to go (a node taken off, or a line that is not one of ours), the
  // library's Hypercore is truncated to 0 and every wanted line is written again, in key order. Claims are
  // deterministic, so the lines written again are the same bytes. Because the result depends only on the entries,
  // a stop at any point (after the cut, half way through the rewrite, or after library.json changed and before the
  // library did) is healed by the next sync with the entries built from library.json. Every entry is checked before
  // anything is changed: the secret must be the node's own. Returns { added }: the lines that were not there before.
  sync(entries) {
    return this.#serial(async () => {
      const wanted = new Map();
      for (const { nodeId, seedHex, replicates } of entries) {
        if (replicates === true) {
          // the second kind (D217): no secret, no claim; only a node id
          if (typeof nodeId !== 'string' || !HEX64.test(nodeId) || wanted.has(nodeId)) throw new Error(NOT_THEIRS);
          wanted.set(nodeId, REPLICATES_VALUE);
          continue;
        }
        if (typeof nodeId !== 'string' || !HEX64.test(nodeId) || typeof seedHex !== 'string' || !HEX64.test(seedHex)) {
          throw new Error(NOT_THEIRS);
        }
        const claim = signClaim(seedHex, this.key, nodeId);
        if (!verifyClaim(this.key, nodeId, claim)) throw new Error(NOT_THEIRS);
        wanted.set(nodeId, claim);
      }
      if (wanted.size > MAX_LINES) throw new Error(TOO_MANY);
      return this.#use(async (bee) => {
        // A core longer than the line limit is not read: it is cut and written again from the entries.
        const tooLong = bee.core.length > MAX_LINES + 1;
        const present = new Map();
        if (!tooLong) {
          for await (const { key, value } of bee.createReadStream({}, { wait: false })) present.set(key, value);
        }
        const added = [...wanted.keys()].filter((id) => !present.has(id)).length;
        const mustCut = tooLong || [...present].some(([id, claim]) => wanted.get(id) !== claim);
        const keys = [...wanted.keys()].sort();
        if (mustCut) {
          await bee.core.truncate(0);
          for (const id of keys) await bee.put(id, wanted.get(id));
        } else {
          for (const id of keys) if (!present.has(id)) await bee.put(id, wanted.get(id));
        }
        return { added };
      });
    });
  }

  // The lines of this library, checked.
  read() {
    return this.#serial(() => this.#use((bee) => readLines(bee, this.key, MAX_LINES)));
  }

  // Attaches the library core to one connection, only while the switch is on. Returns true when it did. A missing
  // or damaged library.json means off.
  serve(conn) {
    return this.#serial(async () => {
      if (!readLibrarySettings(this.#dir).on) return false;
      const bee = await this.#open();
      bee.core.replicate(conn);
      return true;
    });
  }

  // Switches the library on or off in library.json. Off also closes the library core, which ends serving on every
  // open connection.
  setOn(on) {
    return this.#serial(async () => {
      const current = readLibrarySettings(this.#dir);
      writeLibrarySettings(this.#dir, { on: on === true, nodes: current.nodes });
      // On opens the core now, so that serve() has nothing slow left to do when a peer connects.
      if (on === true) await this.#open();
      else await this.#shut();
    });
  }

  close() {
    return this.#serial(() => this.#shut());
  }
}

// Another person's library, opened by its key in a Corestore of the caller's. Read-only: nothing here writes, and the
// lines are only a list of node ids whose claims checked (a log is still read through Store.readReceivedByNodeId).
export async function openForeignLibrary(corestore, keyHex) {
  if (typeof keyHex !== 'string' || !HEX64.test(keyHex)) throw new Error(BAD_KEY);
  const core = corestore.get({ key: Buffer.from(keyHex, 'hex') });
  await core.ready();
  return {
    // Attach the library core to a connection (a swarm connection, or false/true for a stream pair in a test).
    attach(conn) {
      return core.replicate(conn);
    },
    // Asks the peers connected so far, then reads. `settle` is an optional promise (a swarm flush) to wait for first.
    // Never throws and never waits longer than timeoutMs for each of the two network steps.
    // problem: 'not-available' (no peer served it), 'empty' (a peer serves it and it has no line), 'incomplete' (not
    // all of it arrived), plus those of readLines.
    async read({ timeoutMs = 15000, maxLines = MAX_LINES, maxBytes = MAX_BYTES, settle } = {}) {
      const none = (problem) => ({ lines: [], skipped: 0, problem });
      try {
        const doneFinding = core.findingPeers();
        try {
          if (settle) await settle;
        } catch { /* a failed flush only means no peer was found */ } finally {
          doneFinding();
        }
        await within(core.update({ wait: true }), timeoutMs);
        // A peer that holds this core and has no block of it is a library that is served and has no line (D115 (i));
        // no such peer means nobody served it (checked by probe, 2026-10-26).
        if (core.length === 0) return none(core.peers.length > 0 ? 'empty' : 'not-available');
        if (core.length > maxLines + 1) return none('too-large');
        // The total size comes with the peer's signed head, before any block is downloaded; blocks that arrive are
        // checked against that head, so they cannot add up to more than this.
        if ((await core.info()).byteLength > maxBytes) return none('too-large');
        const fetched = await within(core.download({ start: 0, end: core.length }).done(), timeoutMs);
        if (fetched?.timedOut) return none('incomplete');
        const bee = newBee(core.session(), true);
        try {
          return await readLines(bee, keyHex, maxLines);
        } finally {
          await bee.close();
        }
      } catch {
        return none('unreadable');
      }
    },
    close() {
      return core.close();
    },
  };
}
