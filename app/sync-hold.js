import { Store, folderKind } from '../src/store.js';
import { FOLDER_HELD, isFolderHeld } from '../src/folder-problems.js';
import { NOTHING_CHANGED } from '../src/library-settings.js';
import { SYNC_RUNNING, SYNC_PAUSED, SYNC_SESSION, SYNC_NOT_STARTED } from '../src/sync-sentences.js';
import { isPaused, setPaused } from './sync-flag.js';
import { exclusive, setSharedStore } from './service.js';
import { rememberPass } from './answered-memory.js';

// The automatic sync of the client (step 17.4e). Held in the main process, one for the window. It
// starts sync for the data folder in use, but never before the privacy notice was accepted for it (the handler asks
// only then), never for a folder that holds a base, and never for a folder that is paused. While it runs it keeps
// ONE open store, which sync and every action of the client share (app/service.js `setSharedStore`); the folder
// lock allows no second one (checked by probe, 17.4e).
//
// Three things stop sync, and each one starts it again by itself only when it was running before:
//  - a short stop around an act that opens a second handle on a drive that sync serves (: that put stalls):
//    a put, a refresh, "save the file". The store stays open and the bar keeps saying "running".
//  - a session of the command line (check in, witness, line, forget), which opens the folder itself: sync stops and the
//    store is closed when it starts, and sync starts again when it ends in any way. The bar says so (S5).
//  - the steward's own pause, which is remembered for the folder (src/sync-flag.js) and never undone by anything else.
// A start that fails is never saved as a pause: the next start tries again. Sync never starts for a folder that has no
// identity yet. The window sends no folder: the handler gives it. Nothing here reaches the network except the sync
// that `startSync` starts; tests give a stand-in for it.

const realStart = async (store, options) => (await import('../src/sync.js')).startSync(store, options);

const refusal = () => ({ ok: false, error: NOTHING_CHANGED });

// The same store, but its close does nothing: the hold closes it. Methods are bound to the real store, because a store
// keeps private fields.
function shareable(real) {
  return new Proxy(real, {
    get(target, key) {
      if (key === 'close') return async () => {};
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// How long the client waits for sync to start before the bar says it could not (user 2026-12-12, F30). The start
// itself goes on in the background; if it answers after it was given up, its sync is stopped, never used.
const START_LIMIT_MS = 10 * 1000;

export function createSyncHold({
  flagFile, network = {}, startSync = realStart, refreshEveryMs = 10 * 60 * 1000, startLimitMs = START_LIMIT_MS,
}) {
  let generation = 0; // counts the starts and stops; a start whose number is no longer current was given up
  let gaveUp = false; // a start was given up at the limit: the bar says so, and only "resume" tries again
  let folder = null; // the folder this hold last worked for
  let store = null; // the real open store, or null
  let sync = null; // the running sync, or null
  let phase = 'off'; // off, running, paused, session, failed, held
  let inSession = false;
  let resumeAfter = false; // a session stopped a sync that was running
  let stopper = null; // stops the window's running session, set by the handlers

  // step 17.5b (user decision B): the automatic sync also refreshes the saved halls of the steward's places,
  // at its start and every ten minutes, as the command line's sync does; each finished pass is remembered for
  // the search
  const options = () => {
    const dir = folder; // the pass belongs to the folder this sync was started for
    return {
      ...(Array.isArray(network?.bootstrap) && network.bootstrap.length > 0
        ? { bootstrap: network.bootstrap } : (network?.publicNetwork === true ? { publicNetwork: true } : {})),
      refresh: { everyMs: refreshEveryMs, onPass: (result) => rememberPass(dir, result.bases) },
    };
  };

  const SENTENCES = {
    running: { text: SYNC_RUNNING, canPause: true, canResume: false },
    paused: { text: SYNC_PAUSED, canPause: false, canResume: true },
    session: { text: SYNC_SESSION, canPause: false, canResume: false },
    failed: { text: SYNC_NOT_STARTED, canPause: false, canResume: true },
    held: { text: FOLDER_HELD, canPause: false, canResume: true },
    off: { text: null, canPause: false, canResume: false },
  };
  const view = () => ({ ok: true, state: phase, ...SENTENCES[phase] });

  // Stops sync and lets the folder go. Nothing here throws: a store that cannot close is let go as it is.
  async function stopNow() {
    generation += 1; // a start that is still waiting is given up: its late answer stops its own sync
    setSharedStore(null);
    const running = sync;
    const open = store;
    sync = null;
    store = null;
    try { await running?.stop(); } catch { /* stopped as far as it can be */ }
    try { await open?.close(); } catch { /* let go */ }
  }

  // Opens the folder and starts sync on it. The phase says what came of it.
  async function begin(dir) {
    if (store !== null || sync !== null) await stopNow();
    folder = dir;
    const mine = (generation += 1);
    let real;
    try {
      real = await Store.open(dir);
    } catch (e) {
      phase = isFolderHeld(e) ? 'held' : (e.code === 'ENOENT' ? 'off' : 'failed');
      return;
    }
    if (mine !== generation) { // given up while the folder was opening
      try { await real.close(); } catch { /* let go */ }
      return;
    }
    store = real; // held from here, so that giving up the start can close it
    let started;
    try {
      started = await startSync(real, options());
    } catch {
      try { await real.close(); } catch { /* let go */ }
      if (mine === generation) {
        store = null;
        phase = 'failed';
      }
      return;
    }
    if (mine !== generation) { // the start answered after it was given up: its sync is not wanted
      try { await started.stop(); } catch { /* stopped as far as it can be */ }
      return;
    }
    sync = started;
    phase = 'running';
    setSharedStore({ dir, store: shareable(real), around: (job) => around(dir, job) });
  }

  // `begin`, but the caller waits at most `startLimitMs` for it. After the limit the start is given up: the folder is
  // let go, the bar says sync could not start, and the client goes on. The start itself keeps waiting; when it
  // answers at last, its sync is stopped (see `begin`). Only "resume" tries again.
  async function beginWithin(dir) {
    gaveUp = false;
    const run = begin(dir);
    let timer = null;
    const limit = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), startLimitMs); });
    const first = await Promise.race([run.then(() => 'done'), limit]);
    clearTimeout(timer);
    if (first !== 'late') return;
    generation += 1;
    const open = store;
    store = null;
    try { await open?.close(); } catch { /* let go */ }
    gaveUp = true;
    phase = 'failed';
  }

  // What ensure does, inside a turn: the state for `dir`, starting sync when it should run.
  async function settle(dir) {
    if (phase === 'running' && folder === dir) return view();
    if (phase === 'running') await stopNow();
    folder = dir;
    if (folderKind(dir) !== 'steward') {
      phase = 'off';
      return view();
    }
    if (isPaused(flagFile, dir)) {
      phase = 'paused';
      return view();
    }
    await beginWithin(dir);
    return view();
  }

  // Sync is stopped before the job and started again after it, if it was running and the folder is still the same.
  // Called inside a turn of the service, so the acts are done one at a time. The bar keeps saying "running".
  async function around(dir, job) {
    if (phase !== 'running' || folder !== dir || sync === null) return job();
    const running = sync;
    sync = null;
    try { await running.stop(); } catch { /* stopped as far as it can be */ }
    try {
      return await job();
    } finally {
      if (phase === 'running' && folder === dir && store !== null) {
        // the same limit as a first start: after it the bar says sync could not start, the act answers, and a late
        // answer of the start is stopped (only "resume" tries again)
        const pending = startSync(store, options());
        let timer = null;
        const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(null), startLimitMs); });
        try {
          const got = await Promise.race([pending, limit]);
          if (got === null) {
            gaveUp = true;
            phase = 'failed';
            pending.then((late) => late.stop(), () => {}).catch(() => {});
          } else {
            sync = got;
          }
        } catch {
          phase = 'failed'; // the store stays open until the turn ends; the next start closes it first
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }

  return {
    view,
    // The state for the folder in use; starts sync when it should run. Never inside a session.
    // A start given up at the limit is not started again by reading the line: "resume" tries again.
    ensure: (dir) => exclusive(async () => (inSession || gaveUp ? view() : settle(dir))),
    // The steward's pause: saved first, so a pause that cannot be saved changes nothing.
    pause: (dir) => exclusive(async () => {
      if (inSession || phase !== 'running' || folder !== dir) return refusal();
      try { setPaused(flagFile, dir, true); } catch { return refusal(); }
      await stopNow();
      phase = 'paused';
      return view();
    }),
    // The steward's resume, also the way to try again after a failed start or a held folder.
    resume: (dir) => exclusive(async () => {
      if (inSession || !['paused', 'failed', 'held'].includes(phase)) return refusal();
      if (isPaused(flagFile, dir)) {
        try { setPaused(flagFile, dir, false); } catch { return refusal(); }
      }
      if (phase === 'failed' || phase === 'held') phase = 'off';
      gaveUp = false;
      return settle(dir);
    }),
    around,
    // A session of the command line starts: sync stops and the store is closed, so the command can open the folder.
    sessionBegin: (dir) => exclusive(async () => {
      if (inSession) return view();
      inSession = true;
      resumeAfter = false;
      if (store !== null || sync !== null) {
        const wasRunning = phase === 'running';
        await stopNow();
        if (wasRunning) {
          phase = 'session';
          resumeAfter = true;
        }
      }
      return view();
    }),
    // The session ended in any way: sync starts again, only if it was running before. A pause is never touched.
    sessionEnd: () => exclusive(async () => {
      if (!inSession) return view();
      inSession = false;
      const again = resumeAfter;
      resumeAfter = false;
      if (phase === 'session') {
        if (again) await beginWithin(folder);
        else phase = 'off';
      }
      return view();
    }),
    setSessionStopper(fn) {
      stopper = typeof fn === 'function' ? fn : null;
    },
    // The window closes or the folder changes: a running session is stopped first, then sync, then the store.
    closeAll: () => exclusive(async () => {
      if (inSession && stopper !== null) {
        try { await stopper(); } catch { /* the session ends by itself */ }
      }
      inSession = false;
      resumeAfter = false;
      gaveUp = false;
      await stopNow();
      phase = 'off';
      folder = null;
      return view();
    }),
  };
}
