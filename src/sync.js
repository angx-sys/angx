import Hyperswarm from 'hyperswarm';
import DHT from 'hyperdht';
import Hypercore from 'hypercore';
import { readLibrarySettings } from './library-settings.js';
import { logKeyFromNodeId } from './derivation.js';
import { takeDesign, MAX_DESIGN_ENTRIES, MAX_DESIGN_BYTES, DESIGN_DOWNLOAD_MS } from './design-copy.js';
import { MAX_NODE_ENTRIES, MAX_NODE_BYTES } from './replicated.js';
import { ownCore } from './own-core.js';
import { refreshHalls, takeLog, limitsFor } from './hall-refresh.js';

// Sync (D78, D83, D87): serves the node logs of this identity and replicates the keys in the replicated list.
//
// Up to two swarms, each made only when it has work (D106), each with its own key, because Hyperswarm keeps one
// connection per peer key (LIBRARIES.md fact 12a):
//  - the serving swarm announces the topic of each log from servedLogs() and attaches exactly those logs, one by one, to
//    every connection. A Corestore would answer for any log on disk (fact 4a); an unattached core is never answered
//    (fact 9b). The identity log and the replicated logs are never attached to it.
//  - the replicating swarm only connects. It attaches a replicated log only on a connection it opened for that log's
//    topic (D87 (c): Hypercore has no switch to turn uploading off, fact 9c), and asks for every entry (D78 (d)).
//
// Designs (step 14.4, D144 C13): the serving swarm also serves the design logs of this folder (`servedDesigns`),
// never a copy of another person's design. The replicating swarm also fetches every design that a held node cites
// and this folder does not keep yet, one core at a time (never the whole store), only on a connection it opened
// for that design's topic. A fetched design is looked at for its length and size before any block is downloaded
// (design-copy.js), then checked and listed by store.keepDesign. Fetching is not recursive: the `source` of a
// design is never fetched.
//
// Limits (step 14A.5, D150 (10), D154): a replicated node log is looked at from its announced length and byte length
// BEFORE any block is asked for (the pattern of takeDesign; Hypercore commits both only after the signature over the
// tree is checked, as D147 (2)). A log is asked for up to the length that was looked at, and again when the peer
// announces more; a log over 10000 entries or 64 MiB gets no more requests for the rest of the run, and
// `onTooLarge({ key })` is called once for it. A kept design copy is fetched again when a peer announces a longer log
// (D147 (9b)), under the design limits; store.refreshDesign replaces it only if the whole longer log passes.
//
// While the library is switched on (library.json, D112), the serving swarm also announces the library's topic and
// attaches the library core to each connection (D115). library.json is read again on a short timer, so a hand edit is
// picked up; the library is rebuilt from it when sync starts and on each change (D114 (h), (j)).
//
// The saved halls (step 17.3b.1, D206 S4 and S5, D216): with the option `refresh`, sync also refreshes the saved
// halls of the steward's places, at the start and then every `everyMs` (ten minutes), and `refreshHalls()` does it
// on demand. Each log is taken by its key, read-only, one core at a time, on a connection opened for that log's
// topic, within the limits and time limits, and kept only when it checks (src/hall-refresh.js decides which logs
// may be asked for: the polite lock). `onHall({ baseId, name })` is told for each hall refreshed.
//
// Every swarm angx makes uses a DHT made with ephemeral: true (D115 (d)), so this machine never starts routing other
// nodes' lookups. Hyperswarm builds its own DHT without that option, so makeSwarm builds the DHT and hands it over.
//
// It uses the public network only when publicNetwork: true is passed. Without a bootstrap list and without that flag it
// refuses to start; tests never pass the flag and use the local test network (D87 (b)).

const noop = () => {};
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const POLL_MS = 200; // how often a log is asked whether a peer has announced more

// D89, LIBRARIES.md fact 12e: a DHT node is firewalled by default, and a server on a firewalled node cannot be reached by
// a client in another process on the local test network. When every bootstrap address is exactly 127.0.0.1, that is the
// local test network, and the serving swarm gets its own DHT with firewalled: false. Any other list (empty, mixed, any
// other host) gets nothing here, so Hyperswarm builds its default DHT and nothing changes on the real internet, where a
// peer behind a router really is firewalled.
const LOCAL_HOST = '127.0.0.1';

function hostOf(entry) {
  if (typeof entry === 'string') {
    const i = entry.lastIndexOf(':');
    return i === -1 ? null : entry.slice(0, i);
  }
  if (entry !== null && typeof entry === 'object') return typeof entry.host === 'string' ? entry.host : null;
  return null;
}

export function serverDhtOptions(bootstrap) {
  if (!Array.isArray(bootstrap) || bootstrap.length === 0) return null;
  if (!bootstrap.every((entry) => hostOf(entry) === LOCAL_HOST)) return null;
  return { bootstrap, firewalled: false };
}

// D115 (c): true when any bootstrap host is not exactly 127.0.0.1. "localhost" counts as not local, on purpose. No list
// at all is the public network, so it warns too (review 9.12, L1).
export function needsAddressWarning(bootstrap) {
  if (!Array.isArray(bootstrap) || bootstrap.length === 0) return true;
  return bootstrap.some((entry) => hostOf(entry) !== LOCAL_HOST);
}

// The one place that makes a swarm (D115 (d)). A serving swarm on the local test network gets the D89 DHT options.
// With no bootstrap list the DHT would use the public network, so a list is required unless publicNetwork: true is
// passed, as startSync requires (review 9.12, L1).
export function makeSwarm(bootstrap, { serving = false, publicNetwork = false } = {}) {
  const hasBootstrap = Array.isArray(bootstrap) && bootstrap.length > 0;
  if (!hasBootstrap && publicNetwork !== true) {
    throw new Error('makeSwarm: a bootstrap list is required; '
      + 'the public network is used only when publicNetwork: true is passed');
  }
  const options = (serving ? serverDhtOptions(bootstrap) : null) ?? (hasBootstrap ? { bootstrap } : {});
  return new Hyperswarm({ dht: new DHT({ ...options, ephemeral: true }) });
}

export async function startSync(store, options) {
  const {
    bootstrap, publicNetwork, onComplete, onTooLarge, onDesign,
    libraryCheckMs = 2000, designLimits = {}, nodeLimits = {},
    designTimeoutMs = DESIGN_DOWNLOAD_MS, refresh,
    // step 17.3b.3 (D217, owner decision 1 A): the client's refresh takes logs and serves nothing of the steward's own
    // (no log, no drive, no library)
    fetchOnly = false,
  } = options ?? {};
  const maxDesignEntries = designLimits.maxEntries ?? MAX_DESIGN_ENTRIES;
  const maxDesignBytes = designLimits.maxBytes ?? MAX_DESIGN_BYTES;
  const maxNodeEntries = nodeLimits.maxEntries ?? MAX_NODE_ENTRIES;
  const maxNodeBytes = nodeLimits.maxBytes ?? MAX_NODE_BYTES;
  const hasBootstrap = Array.isArray(bootstrap) && bootstrap.length > 0;
  if (!hasBootstrap && publicNetwork !== true) {
    throw new Error('startSync: a bootstrap list is required; the public network is used only when publicNetwork: true is passed');
  }

  const servedCores = [];
  // D122 (n): the index core and the blobs core of the drive of each served node that has a drive. Served like the
  // logs, one core at a time, each with its own topic; a node without a drive has none. Never replicated from other
  // machines here.
  let drives = null;
  const driveCores = [];
  const replicatedCores = [];
  const designCores = []; // design logs being fetched, each opened read-only by the key worked out from its id
  const designsTried = new Set(); // a design is tried once per run, whatever came of it
  const refreshCores = []; // the logs being taken for a refresh of the saved halls, each by its key, read-only
  let hallPass = null;
  let hallTimer = null;
  const ranges = [];
  let serving = null;
  let replicating = null;
  let stopped = false;

  // D90: tells the caller once per log, per run, when that log's copy is complete and store.checkReceived says ok.
  // The open-ended download range below does not end (replicator.js: only a range with an end resolves), so
  // completeness is looked at on every received block (the 'download' event, LIBRARIES.md fact 9d) and once at the
  // start, for a copy finished in an earlier run. The cheap
  // core.has check comes first; the full check (every entry read) runs only when every block is held. A check that is
  // still running when another block arrives is run again afterwards, so the last block is never missed.
  const completed = new Set();
  function watchComplete(core, key) {
    let busy = false;
    let again = false;
    async function check() {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          if (stopped || completed.has(key)) return;
          if (core.length === 0 || !(await core.has(0, core.length))) continue;
          if (!(await store.checkReceived(key, { maxEntries: maxNodeEntries, maxBytes: maxNodeBytes })).ok) continue;
          if (stopped || completed.has(key)) return;
          completed.add(key);
          if (typeof onComplete === 'function') onComplete({ complete: completed.size, total: replicatedCores.length });
          fetchDesigns(); // a node log that is whole may cite a design
        } while (again);
      } catch {
        // a check that fails (the store was closed under it) is not a completion
      } finally {
        busy = false;
      }
    }
    core.on('download', check);
    check();
  }

  // One replicated node log (14A.5): asks the peer what it has announced, looks at the length and the byte length,
  // and only then asks for the blocks up to that length. Over the limit: told once, never asked again this run.
  const tooLarge = new Set();
  async function askForNodeBlocks(core, key) {
    let asked = 0;
    while (!stopped) {
      await core.update({ wait: true }).catch(noop);
      if (stopped) return;
      const info = await core.info();
      if (info.length > maxNodeEntries || info.byteLength > maxNodeBytes) {
        if (!tooLarge.has(key)) {
          tooLarge.add(key);
          if (typeof onTooLarge === 'function') onTooLarge({ key });
        }
        return;
      }
      if (info.length > asked) {
        ranges.push(core.download({ start: asked, end: info.length }));
        asked = info.length;
      } else {
        await wait(POLL_MS);
      }
    }
  }

  // The library (D115, D114 (h), (j)): the one Library of this process serves it while library.json says on. The
  // serving swarm is made when there is a log to serve, or when the library goes on. library.json is looked at again
  // every libraryCheckMs (2 seconds), so a hand edit is picked up: the library is rebuilt and its topic is joined or
  // left.
  let library = null;
  let libraryTopic = null;
  let libraryJoined = false;
  let librarySeen = null;
  let libraryTimer = null;
  let libraryBusy = false;

  function ensureServing() {
    if (serving !== null) return;
    serving = makeSwarm(bootstrap, { serving: true, publicNetwork });
    serving.on('connection', (conn) => {
      conn.on('error', noop);
      for (const core of servedCores) core.replicate(conn);
      for (const core of driveCores) core.replicate(conn);
      library.serve(conn).catch(noop); // attaches the library core only while library.json says on
    });
  }

  async function applyLibrary(on) {
    if (stopped) return;
    if (on) {
      ensureServing();
      if (!libraryJoined) {
        libraryJoined = true;
        serving.join(libraryTopic, { server: true, client: false });
      }
    } else {
      if (libraryJoined) {
        libraryJoined = false;
        await serving.leave(libraryTopic);
      }
      await library.close(); // ends the serving on connections that are open
    }
  }

  async function recheckLibrary() {
    if (stopped || libraryBusy) return;
    libraryBusy = true;
    try {
      const settings = readLibrarySettings(store.dir);
      const seen = JSON.stringify(settings);
      if (seen === librarySeen) return;
      librarySeen = null; // a failure below is tried again on the next look
      await store.rebuildLibrary();
      await applyLibrary(settings.on && settings.problem === null);
      librarySeen = seen;
    } catch {
      // the folder was closed under it, or the library could not be rebuilt just now; the next look tries again
    } finally {
      libraryBusy = false;
    }
  }

  function ensureReplicating() {
    if (replicating !== null) return;
    replicating = makeSwarm(bootstrap, { publicNetwork });
    replicating.on('connection', (conn, info) => {
      conn.on('error', noop);
      if (!info.client) return; // a peer that connected to us gets none of the replicated logs
      const entry = { conn, info };
      clientConnections.add(entry);
      // Hyperswarm keeps one connection for each peer: a topic found later (a design cited by a log fetched from this
      // same peer) adds no new connection, only a 'topic' event on the peer, so the cores are attached again then.
      const attachAll = () => {
        for (const core of [...replicatedCores, ...designCores, ...refreshCores]) attachCore(entry, core);
      };
      info.on('topic', attachAll);
      conn.once('close', () => { clientConnections.delete(entry); info.off('topic', attachAll); });
      attachAll();
    });
  }

  // One core on one connection, once, and only when the peer was found for that core's topic (14.6, finding 1).
  const attachedCores = new WeakMap(); // connection -> the cores already attached to it
  const clientConnections = new Set(); // { conn, info } of the connections this client opened
  function attachCore({ conn, info }, core) {
    let done = attachedCores.get(conn);
    if (!done) { done = new Set(); attachedCores.set(conn, done); }
    if (done.has(core) || conn.destroyed) return;
    if (!info.topics.some((topic) => Buffer.from(topic).equals(core.discoveryKey))) return;
    done.add(core);
    core.replicate(conn);
  }

  // One cited design: its core is opened by key, read-only, joined as a client, taken within the limits and listed only
  // when every check passed. Runs in the background; a design nobody serves just keeps waiting until sync stops.
  // `designTimeoutMs` is a number, or (a test hook) a function of the attempt number for this design.
  const attemptsOf = new Map();
  // D157: what happened to a design is told to the caller through onDesign({ id, status }); a failing callback never
  // stops the sync.
  const LEFT_OUT_REASONS = new Set(['too-long', 'too-big', 'bad-signer', 'bad-entries']);
  const timeoutTold = new Set();
  const tell = (id, status) => {
    try { if (typeof onDesign === 'function') onDesign({ id, status }); } catch { /* the caller's problem */ }
  };
  async function fetchDesign(id) {
    const attempt = attemptsOf.get(id) ?? 0;
    attemptsOf.set(id, attempt + 1);
    const core = store.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
    await core.ready();
    designCores.push(core);
    ensureReplicating();
    replicating.join(core.discoveryKey, { client: true, server: false });
    for (const entry of clientConnections) attachCore(entry, core); // a peer already connected for another topic
    const result = await takeDesign(core, id, {
      maxEntries: maxDesignEntries, maxBytes: maxDesignBytes, stopped: () => stopped,
      downloadMs: typeof designTimeoutMs === 'function' ? designTimeoutMs(attempt) : designTimeoutMs,
    });
    if (result.ok && !stopped) {
      if ((await store.keepDesign(id, { length: result.length })).ok) {
        tell(id, 'kept');
        watchRefresh(core, id);
      } else {
        tell(id, 'left-out');
      }
    } else if (LEFT_OUT_REASONS.has(result.reason) && !stopped) {
      tell(id, 'left-out');
    }
    if (result.reason === 'timeout' && !stopped) {
      if (!timeoutTold.has(id)) {
        timeoutTold.add(id);
        tell(id, 'timeout'); // once per design per run, however often it is tried again
      }
      // Not tried for good: a later peer may serve it in this run.
      await wait(POLL_MS);
      designsTried.delete(id);
      fetchDesigns();
    }
  }

  // D147 (9b): a kept copy is taken again when a peer announces a longer log, under the same limits. One try for each
  // announced length: a failed one is not repeated, a still longer announcement is tried. store.refreshDesign replaces
  // the copy only if the whole log passes; on any failure the old copy and its recorded length stay.
  const refreshing = new Set();
  function watchRefresh(core, id) {
    if (refreshing.has(id)) return;
    refreshing.add(id);
    (async () => {
      let tried = (await store.heldDesignLength(id)) ?? 0;
      if (tried === 0) return;
      while (!stopped) {
        await core.update({ wait: true }).catch(noop);
        if (stopped) return;
        const announced = core.length;
        if (announced > tried) {
          const result = await takeDesign(core, id, {
            maxEntries: maxDesignEntries, maxBytes: maxDesignBytes, stopped: () => stopped, minLength: announced,
            downloadMs: typeof designTimeoutMs === 'function' ? designTimeoutMs(0) : designTimeoutMs,
          });
          if (result.ok && !stopped && (await store.refreshDesign(id, result.length)).ok) tell(id, 'updated');
          tried = Math.max(announced, result.ok ? result.length : 0);
        } else {
          await wait(POLL_MS);
        }
      }
    })().catch(noop);
  }

  // At the start of a run: each kept design that a held node still cites is opened, joined and watched.
  async function refreshKept() {
    const cited = new Set(await store.citedDesignIds());
    for (const id of await store.heldDesigns()) {
      if (stopped) return;
      if (!cited.has(id) || refreshing.has(id)) continue;
      const core = store.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
      await core.ready();
      designCores.push(core);
      ensureReplicating();
      replicating.join(core.discoveryKey, { client: true, server: false });
      for (const entry of clientConnections) attachCore(entry, core);
      watchRefresh(core, id);
    }
  }

  // One log of a hall, by key (kind: 'identity', 'collection', 'partners' or 'node'; `id` is the id that names it).
  const KIND_OF = { identity: 'base', collection: 'collection', partners: 'partners', node: 'node' };
  async function fetchKeyed(kind, id) {
    if (stopped) return { ok: false };
    const core = store.corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
    try {
      await core.ready();
      refreshCores.push(core);
      ensureReplicating();
      replicating.join(core.discoveryKey, { client: true, server: false });
      for (const entry of clientConnections) attachCore(entry, core); // a peer already connected for another topic
      const got = await takeLog(core, id, KIND_OF[kind], {
        ...limitsFor(kind, { maxNodeEntries, maxNodeBytes }),
        waitMs: refresh?.lengthWaitMs, downloadMs: refresh?.downloadMs, stopped: () => stopped,
      });
      return got.ok ? { ok: true, blocks: got.blocks } : { ok: false };
    } catch {
      return { ok: false };
    } finally {
      // only this fetch's own core, and only if it was added: indexOf is -1 when `core.ready()` threw first (A7)
      const added = refreshCores.indexOf(core);
      if (added !== -1) refreshCores.splice(added, 1);
      await replicating?.leave(core.discoveryKey).catch(noop);
      await core.close().catch(noop);
    }
  }

  // One refresh of the saved halls; a call while one runs gets the one that runs. Resolves { bases, nodes }.
  function refreshHallsNow() {
    if (hallPass !== null) return hallPass;
    hallPass = refreshHalls(store.dir, store, {
      fetchLog: fetchKeyed, onHall: refresh?.onHall, stopped: () => stopped, limits: refresh?.limits,
    }).catch(() => ({ bases: [], nodes: 0 })).then((result) => {
      // step 17.5b: a pass that ran to its end says what it found (the bases that answered); a pass cut short by a stop
      // says nothing, so a base that was never asked is not taken for one that did not answer
      if (!stopped) { try { refresh?.onPass?.(result); } catch { /* the caller's problem */ } }
      return result;
    }).finally(() => { hallPass = null; });
    return hallPass;
  }

  let designsBusy = false;
  let designsAgain = false;
  async function fetchDesigns() {
    if (stopped) return;
    if (designsBusy) {
      designsAgain = true;
      return;
    }
    designsBusy = true;
    try {
      do {
        designsAgain = false;
        for (const id of await store.designsToFetch()) {
          if (stopped) return;
          if (designsTried.has(id)) continue;
          designsTried.add(id);
          fetchDesign(id).catch(noop);
        }
      } while (designsAgain && !stopped);
    } catch {
      // the folder was closed under it; nothing to fetch
    } finally {
      designsBusy = false;
    }
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(libraryTimer);
    clearInterval(hallTimer);
    store.holdLibrary(false);
    for (const range of ranges) range.destroy();
    await Promise.all([serving?.destroy(), replicating?.destroy()]);
    await drives?.close();
    for (const core of [...servedCores, ...replicatedCores, ...designCores]) await core.close();
  }

  try {
    if (!fetchOnly) {
      for (const { name } of await store.servedLogs()) {
        const core = ownCore(store.corestore, name);
        await core.ready();
        servedCores.push(core);
      }
      for (const { name } of await store.servedDesigns()) {
        const core = ownCore(store.corestore, name);
        await core.ready();
        servedCores.push(core);
      }
      drives = await store.servedDrives();
      driveCores.push(...drives.cores);
    }
    const replicatedKeys = await store.replicated();
    for (const key of replicatedKeys) replicatedCores.push(await store.receivedCore(key));

    // D106: a swarm starts to contact the network as soon as it is made, so each is made only when it has work.
    if (!fetchOnly) {
      library = await store.library();
      libraryTopic = Hypercore.discoveryKey(Buffer.from(library.key, 'hex'));
      if (servedCores.length > 0) {
        ensureServing();
        for (const core of servedCores) serving.join(core.discoveryKey, { server: true, client: false });
        for (const core of driveCores) serving.join(core.discoveryKey, { server: true, client: false });
      }
      // D114 (h): the library is made to match library.json now, whether the switch is on or off.
      store.holdLibrary(true);
      await store.rebuildLibrary();
      const settings = readLibrarySettings(store.dir);
      await applyLibrary(settings.on && settings.problem === null);
      librarySeen = JSON.stringify(settings);
      libraryTimer = setInterval(recheckLibrary, libraryCheckMs);
      libraryTimer.unref();
    }

    if (replicatedCores.length > 0) {
      ensureReplicating();
      for (const core of replicatedCores) replicating.join(core.discoveryKey, { client: true, server: false });
    }
    // Every entry, now and later (D78 (d)), up to the limits (14A.5): blocks are asked for only after the
    // announced length and byte length have been looked at.
    replicatedCores.forEach((core, i) => askForNodeBlocks(core, replicatedKeys[i]).catch(noop));
    replicatedCores.forEach((core, i) => watchComplete(core, replicatedKeys[i]));
    fetchDesigns(); // the designs cited by the nodes held now
    refreshKept().catch(noop); // and the kept copies that a peer may have longer logs of
    if (refresh !== undefined) {
      refreshHallsNow(); // the saved halls of the places, at the start and then now and again
      const everyMs = refresh.everyMs ?? 10 * 60 * 1000;
      if (everyMs > 0) {
        hallTimer = setInterval(refreshHallsNow, everyMs);
        hallTimer.unref();
      }
    }
  } catch (e) {
    await stop();
    throw e;
  }

  return {
    // The swarms are made on demand (the serving one when the library goes on), so these are read when asked for.
    get serving() { return serving; },
    get replicating() { return replicating; },
    get servedDriveCount() { return driveCores.length; },
    get servingPublicKey() { return serving === null ? null : serving.keyPair.publicKey; },
    // Waits until each swarm that was made has announced and connected to the peers found so far.
    flush: () => Promise.all([serving?.flush(), replicating?.flush()]).then(noop),
    // the saved halls of the places, refreshed now (needs the option `refresh`); { bases: [Base IDs], nodes: number }
    refreshHalls: refreshHallsNow,
    stop,
  };
}
