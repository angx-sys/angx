import { mkdirSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import Corestore from 'corestore';
import Hypercore from 'hypercore';
import { openForeignLibrary } from './library.js';
import { makeSwarm } from './sync.js';

// Reading someone else's library from the network (D115 (g), (h)): `angx library read <key>`.
//
// What is downloaded goes into <data folder>/library-read/run-<32 lowercase hex>/, a new random name for each run,
// in a Corestore of its own that nothing else uses. The folder is removed when the run ends, on success and on every
// failure, so nothing about the library read stays on this computer (D113: deleted data can stay inside a database
// file, which is why the whole folder is removed). A run that was killed leaves its folder; the next run removes it.
//
// Guard 1, the delete: removeRunFolder removes a path only if it resolves directly inside the real path of
// <data folder>/library-read/, its name is run- plus exactly 32 lowercase hex characters, and it is a real directory
// (lstat), never a link. It never goes through a link: a link inside the folder is removed as a link.
// Guard 2, leftovers: cleanLeftovers removes a leftover only if it passes guard 1, it was last changed more than 60
// seconds ago, and a Corestore opened on it is not refused. A live run holds its store's lock, and the lock goes away
// with a dead process (checked by probe, 2026-10-26, corestore 7.15.0, two processes).

const noop = () => {};
const RUN_NAME = /^run-[0-9a-f]{32}$/;
const AGE_MS = 60 * 1000;
// Every run folder is opened with this key, so the cleanup can open a leftover. It protects nothing: the store only
// holds a copy of public data.
// unsafe: true only allows passing a key (corestore 7.15.0 index.js 272); cores are opened by key, so none is writable.
export const RUN_PRIMARY_KEY = Buffer.alloc(32);

const refused = (why) => new Error(`library-read: refused, ${why}`);

export function runRoot(dataDir) {
  return path.join(dataDir, 'library-read');
}

// The real path of <data folder>/library-read/, only if it is a real folder inside the real data folder.
function checkedRoot(dataDir) {
  const wanted = path.join(realpathSync(dataDir), 'library-read');
  let real;
  try {
    const info = lstatSync(runRoot(dataDir));
    if (info.isSymbolicLink() || !info.isDirectory()) throw refused('library-read is not a plain folder');
    real = realpathSync(runRoot(dataDir));
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('library-read: refused')) throw e;
    throw refused('library-read cannot be read');
  }
  if (real !== wanted) throw refused('library-read is not directly inside the data folder');
  return real;
}

// Guard 1. Returns true when the folder was removed; throws a refusal, and removes nothing, otherwise.
export function removeRunFolder(dataDir, target) {
  const root = checkedRoot(dataDir);
  const given = path.resolve(target);
  if (path.dirname(given) !== root) throw refused('that path is not directly inside library-read');
  if (!RUN_NAME.test(path.basename(given))) throw refused('that name is not a run folder name');
  let info;
  try {
    info = lstatSync(given);
  } catch {
    throw refused('that folder cannot be read');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw refused('that is not a plain folder');
  rmSync(given, { recursive: true });
  return true;
}

// Guard 2. Returns { removed, kept }: the names, for the callers and the tests.
// A damaged CORESTORE file (a run killed while Corestore was writing it) makes the open throw an error whose code is
// exactly DEVICE_FILE. That is judged by the code alone, never by the words of the message. Corestore takes the lock
// before it reads the file (device-file 2.3.1 index.js lines 119 to 130), so this code cannot come from a folder a live
// run holds, which gives a lock error with another code. Any other error still keeps the folder.
// `openStore` is only for tests: a function that makes the store to open.
const openRunStore = (folder) => new Corestore(folder, { primaryKey: RUN_PRIMARY_KEY, unsafe: true });

export async function cleanLeftovers(dataDir, { now = Date.now(), openStore = openRunStore } = {}) {
  const result = { removed: [], kept: [] };
  let names;
  try {
    checkedRoot(dataDir);
    names = readdirSync(runRoot(dataDir));
  } catch {
    return result;
  }
  for (const name of names.filter((n) => RUN_NAME.test(n)).sort()) {
    const folder = path.join(runRoot(dataDir), name);
    try {
      const info = lstatSync(folder);
      if (info.isSymbolicLink() || !info.isDirectory() || now - info.mtimeMs <= AGE_MS) throw new Error('keep');
      const store = openStore(folder);
      try {
        await store.ready(); // refused while a live run holds the folder
      } catch (e) {
        if (e?.code !== 'DEVICE_FILE') throw e; // damaged by a killed run: nobody holds it, it goes on to be removed
      } finally {
        await store.close().catch(noop);
      }
      removeRunFolder(dataDir, folder);
      result.removed.push(name);
    } catch {
      result.kept.push(name); // too new, held by a live run, or not removable: left as it is
    }
  }
  return result;
}

// Reads the library with this key from the network. Never throws for a library problem: the answer is
// { lines, skipped, problem } as openForeignLibrary's read gives it. `bootstrap` is a list of "host:port". `stop` is an
// optional promise: when it resolves the read ends at once with problem 'stopped', and the run folder is removed as it
// is after every other ending (review 9.12, L2).
// The data folder is resolved to its real path once, here, so every check below compares real paths with real paths
// even when the folder was reached through a symbolic link (review 9.12, M1).
export async function readLibraryByKey({ dataDir: givenDir, keyHex, bootstrap, timeoutMs, stop = new Promise(noop) }) {
  const dataDir = realpathSync(givenDir);
  await cleanLeftovers(dataDir);
  mkdirSync(runRoot(dataDir), { recursive: true, mode: 0o700 });
  const folder = path.join(runRoot(dataDir), `run-${randomBytes(16).toString('hex')}`);
  mkdirSync(folder, { mode: 0o700 });
  let store = null;
  let foreign = null;
  let swarm = null;
  try {
    store = new Corestore(folder, { primaryKey: RUN_PRIMARY_KEY, unsafe: true });
    foreign = await openForeignLibrary(store, keyHex);
    swarm = makeSwarm(bootstrap);
    swarm.on('connection', (conn) => {
      conn.on('error', noop);
      foreign.attach(conn);
    });
    swarm.join(Hypercore.discoveryKey(Buffer.from(keyHex, 'hex')), { client: true, server: false });
    const stopped = stop.then(() => ({ lines: [], skipped: 0, problem: 'stopped' }));
    return await Promise.race([foreign.read({ timeoutMs, settle: swarm.flush() }), stopped]);
  } finally {
    if (swarm !== null) await swarm.destroy().catch(noop);
    if (foreign !== null) await foreign.close().catch(noop);
    if (store !== null) await store.close().catch(noop);
    removeRunFolder(dataDir, folder);
  }
}
