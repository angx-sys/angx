import { loadHeld } from './held-view.js';
import { walkFrom } from './resolver.js';
import { LogsTooLong } from './partners-facts.js';
import { readHeldBase, saveHeldBase, saveHeldLogs } from './held-logs.js';
import { blockFromBytes, verifyEntries } from './log.js';
import { MAX_BASE_LOG_ENTRIES, MAX_BASE_LOG_BYTES } from './partners.js';

// The client refreshes the saved halls of its places by key (step 17.3b.1; D206 S4 and S5, the owner's answer 3 B
// of D206, D216). Whenever the client syncs or refreshes it asks, over the swarm, for the logs it is allowed to ask
// for and for nothing else.
// THE POLITE LOCK (S5): the allowed set is every base the steward's own walk names (the halls of own places, and
// the bases reachable from them along lines that stand, which is what the walk of src/resolver.js returns), and the
// hall nodes of those bases. A base that is no place and on no line from a place is never asked for; the normal
// client refuses, a modified one could bypass it (a real lock is a question for Task 17A).
// WHAT IS TAKEN. For each such base: its identity log by the Base ID (a base held already is not asked for its
// identity again), then its collection and partner logs by the ids the identity entry names, then every node its
// hall holds (an `added` entry and no later `removed`), each by its node id.
// Nothing is trusted as it arrives: a log is checked again before it is saved (src/held-logs.js: signatures, chain,
// the identity entry naming the other two logs; a fork is noted and the held copy kept as first seen; a shorter
// copy never replaces a longer one). A log that does not arrive, or does not check, leaves what is held as it was
// and stops nothing else.
// The fetch itself (the swarm) is `fetchLog`, given by the caller: src/sync.js gives one that opens the log by its
// key, read-only, and takes it through `takeLog` below. `takeLog` reads the clock and sets timers (its waits).

export const REFRESH_LIMITS = Object.freeze({ maxBases: 100, maxNodes: 2000, concurrency: 8, rounds: 4 });

const HEX64 = /^[0-9a-f]{64}$/;

// The node ids a hall holds now: the targets of its `added` entries, in order, each once, minus those whose last
// entry about them is a `removed`. The base's own move rule decided what the entries are; this only reads them.
export function hallNodeIds(collection) {
  const last = new Map();
  for (const b of collection ?? []) {
    const body = b?.body;
    if (body?.type !== 'collection' || !HEX64.test(String(body.target_node_id))) continue;
    if (body.action === 'added' || body.action === 'removed') last.set(body.target_node_id, body.action);
  }
  return [...last].filter(([, action]) => action === 'added').map(([id]) => id);
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Takes one log from a core that a peer may serve: waits until a peer has told its length (or `waitMs` passes),
// looks at the length and the byte length BEFORE any block is downloaded, downloads within `downloadMs`, and checks
// the single signer and the entries as a log of `kind` ('base', 'collection', 'partners' or 'node') of `id`.
// Resolves { ok: true, blocks } or { ok: false, reason }.
export async function takeLog(core, id, kind, {
  maxEntries, maxBytes, waitMs = 10000, downloadMs = 60000, stopped = () => false,
}) {
  try {
    await core.ready();
    // An update with no peer connected returns at once (checked by probe, step 17.3b.1), so the wait is a poll up
    // to `waitMs`. A log of no entries counts only when a connected peer has told its length and it is zero
    // (`remoteSynced` is set by the peer's first sync message: checked in source, hypercore lib/replicator.js).
    const until = Date.now() + waitMs;
    for (;;) {
      if (stopped()) return { ok: false, reason: 'stopped' };
      await core.update({ wait: true }).catch(() => {});
      if (core.length > 0 || core.peers.some((p) => p.remoteSynced && p.remoteLength === 0)) break;
      if (Date.now() >= until) return { ok: false, reason: 'timeout' };
      await wait(50);
    }
    const info = await core.info();
    if (info.length > maxEntries) return { ok: false, reason: 'too-long' };
    if (info.byteLength > maxBytes) return { ok: false, reason: 'too-big' };
    const signers = core.manifest?.signers;
    if (!signers || signers.length !== 1 || Buffer.from(signers[0].publicKey).toString('hex') !== id) {
      return { ok: false, reason: 'bad-signer' };
    }
    if (info.length > 0) {
      const range = core.download({ start: 0, end: info.length });
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, downloadMs)); });
      const outcome = await Promise.race([range.done().then(() => 'done'), late]).finally(() => clearTimeout(timer));
      if (outcome === 'timeout') {
        range.destroy();
        return { ok: false, reason: stopped() ? 'stopped' : 'timeout' };
      }
    }
    const blocks = [];
    for (let i = 0; i < info.length; i++) blocks.push(blockFromBytes(Buffer.from(await core.get(i, { wait: false }))));
    if (blocks.length > 0 && !verifyEntries(id, blocks, kind)) return { ok: false, reason: 'bad-entries' };
    return { ok: true, blocks };
  } catch {
    return { ok: false, reason: stopped() ? 'stopped' : 'bad-entries' };
  }
}

// How many entries and bytes each kind of log may have: the limits of a base's own logs, one entry for an identity,
// the node limits for a node. A caller of `takeLog` uses these.
export const limitsFor = (kind, { maxNodeEntries, maxNodeBytes }) => {
  if (kind === 'identity') return { maxEntries: 1, maxBytes: MAX_BASE_LOG_BYTES };
  if (kind === 'node') return { maxEntries: maxNodeEntries, maxBytes: maxNodeBytes };
  return { maxEntries: MAX_BASE_LOG_ENTRIES, maxBytes: MAX_BASE_LOG_BYTES };
};

// One base: its three logs, saved when all arrive and check. Returns { name } when kept, else null.
async function refreshBase(dir, id, { fetchLog, stopped }) {
  const held = readHeldBase(dir, id);
  let identity = held?.identity;
  if (identity === undefined) {
    const got = await fetchLog('identity', id);
    if (!got.ok || stopped() || got.blocks.length !== 1 || !verifyEntries(id, got.blocks, 'base')) return null;
    identity = got.blocks;
  }
  const named = identity[0].body;
  if (!HEX64.test(named.collection_node_id) || !HEX64.test(named.partners_node_id)) return null;
  const [collection, partners] = await Promise.all([
    fetchLog('collection', named.collection_node_id), fetchLog('partners', named.partners_node_id),
  ]);
  if (!collection.ok || !partners.ok || stopped()) return null;
  // the base itself answered just now: its time is noted in heard.json (step 17.5b, D198 decision 1)
  const saved = saveHeldBase(dir, id, identity, collection.blocks, { partners: partners.blocks, answered: true });
  return saved.kept ? { name: named.name } : null;
}

// Runs `jobs` (functions returning promises) at most `limit` at a time.
async function pool(jobs, limit, stopped) {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length && !stopped()) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
}

// One refresh. `fetchLog(kind, id)` resolves { ok: true, blocks } or { ok: false }; kind is 'identity' (id: a Base
// ID), 'collection', 'partners' (ids named by an identity entry) or 'node' (a node id). `onHall({ baseId, name })`
// is told for each base whose three logs arrived and were kept. Resolves { bases: [ids kept], nodes: the number of
// node logs kept }, with `tooLong: true` added when the pass ended because the held logs are over the model's limit
// (D241). Never throws for a log that does not arrive; an error of the folder itself is the caller's.
export async function refreshHalls(dir, store, {
  fetchLog, onHall = () => {}, stopped = () => false, limits = {},
}) {
  const { maxBases, maxNodes, concurrency, rounds } = { ...REFRESH_LIMITS, ...limits };
  const kept = [];
  const tried = new Set();
  const nodesTried = new Set();
  let nodes = 0;
  for (let round = 0; round < rounds && !stopped(); round++) {
    let view = await loadHeld(dir, store);
    // D241: logs over the model's limit (D240) end the pass here, before anything is asked; the caller tells it
    let walk;
    try {
      walk = walkFrom(view.held, 'self', { heard: view.heard });
    } catch (e) {
      if (e instanceof LogsTooLong) return { bases: kept, nodes, tooLong: true };
      throw e;
    }
    // A base that a held line names is asked for only when the base that names it is itself on the walk (S5): a
    // held base that is no place and on no line from a place does not make the bases it names allowed.
    const onWalk = new Set(walk.rows.map((r) => r.base));
    const named = walk.notReachedYet.filter((n) => onWalk.has(n.namedBy)).map((n) => n.base);
    const targets = [...onWalk, ...named]
      .filter((id, i, all) => HEX64.test(id) && !tried.has(id) && all.indexOf(id) === i)
      .slice(0, Math.max(0, maxBases - tried.size));
    if (targets.length === 0) break;
    await pool(targets.map((id) => async () => {
      tried.add(id);
      const done = await refreshBase(dir, id, { fetchLog, stopped });
      if (done !== null) {
        kept.push(id);
        try { onHall({ baseId: id, name: done.name }); } catch { /* the caller's problem */ }
      }
    }), concurrency, stopped);
    // the hall node logs of the bases refreshed now: by key, each once, never an own node
    view = await loadHeld(dir, store);
    const own = new Set(view.ownIds);
    const wanted = [];
    for (const id of targets) {
      const b = view.held.bases.find((x) => x.id === id);
      for (const nodeId of hallNodeIds(b?.collection)) {
        if (!own.has(nodeId) && !nodesTried.has(nodeId) && !wanted.includes(nodeId)) wanted.push(nodeId);
      }
    }
    const fetched = new Map();
    const jobs = wanted.slice(0, Math.max(0, maxNodes - nodesTried.size)).map((nodeId) => async () => {
      nodesTried.add(nodeId);
      const got = await fetchLog('node', nodeId);
      if (got.ok && got.blocks.length > 0 && !stopped()) fetched.set(nodeId, got.blocks);
    });
    await pool(jobs, concurrency, stopped);
    if (fetched.size > 0) nodes += saveHeldLogs(dir, fetched).kept;
  }
  return { bases: kept, nodes };
}
