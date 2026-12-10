import path from 'node:path';
import { mkdirSync } from 'node:fs';
import Corestore from 'corestore';
import { makeSwarm } from './sync.js';
import { logKeyFromNodeId } from './derivation.js';
import { blockFromBytes, verifyEntries } from './log.js';
import { partnerLines } from './partner-logs.js';
import { estimateBytes } from './room-store.js';
import { MAX_BASE_LOG_ENTRIES, MAX_BASE_LOG_BYTES } from './partners.js';

// The base replicates, over the swarm, the logs it holds and its partners' three logs, and takes news as it comes
// (step 15.7b, D174; D130 (g), D165 (6), D101: only what is strictly necessary). The word is "replicate" (D87 (d)).
// Checked by probe (~/angx/review/15.7b-S1.md sections 3 and 8): a client-only join announces nothing; any holder
// that serves the log can deliver it; a joined topic is looked up again by Hyperswarm every ten minutes.
//
// WHAT IT REPLICATES (D174 Q2), and nothing else: the node logs in the room's `left` list (copies left in person),
// the witness logs in its `evidence` list (the direct witnesses that came with them, never the witnesses of those
// witnesses), and, for each base with which the base has a standing line (src/partner-logs.js `partnerLines`), that
// base's identity, collection and partner logs. A line that has ended is replicated no more; what is held stays.
// Designs are not replicated here.
//
// HOW. One log at a time. Each log is a core in this class's own small store (<base folder>/replicate/), joined as
// a CLIENT ONLY (`server: false`, never an announce) and attached to a connection only when that connection was
// found for its topic. A news item is taken like this: only the blocks beyond what the room holds are downloaded,
// within the limits and a time limit, the whole log (held blocks + new blocks) is checked, and only then is the
// copy changed (the room's copy by a local copy of those blocks, a partner's logs by a new file). A log that does
// not extend the copy, fails its check, passes a limit or does not fit the room keeps the copy as it was. A held
// copy is never deleted by this code.
//
// THE ORDER (step 15.8c, D177 (4)): the three logs of the partner bases (and the logs learned from their `joined`
// lines) come first, then the copies and the witness logs. The logs that strangers name (every witness id of every
// copy) can be many; they must never push the news of a line ending behind them.
//
// THE CEILING. At most `ceiling` topics are joined at once; with more logs than that, rotate() moves the window on
// (on a timer of `roundMs` when there are more logs than the ceiling, 0 for no timer). The number is a default to be
// measured on a real base.
//
// The room never imports this file and never touches a swarm (R1, T5): the room only has a `replicator` field that
// this class fills in, so the acts of the room can ask it to look at its targets again. Guards:
// test/guard-base-replicate.test.js and test/guard-room-local.test.js.

const BASE_KINDS = ['identity', 'collection', 'partners'];
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
const noop = () => {};
const keyOf = (id) => Buffer.from(logKeyFromNodeId(id), 'hex');
const sameHex = (a, b) => Buffer.from(a).toString('hex') === b;

export class BaseReplicator {
  #room;
  #opts;
  #store = null;
  #swarm = null;
  #entries = new Map(); // log id -> { target, core, joined }
  #units = []; // the targets in groups: a node is a group of one, a partner base a group of up to three
  #targets = [];
  #named = new Map(); // base id -> { collectionId, partnersId } (read from a fetched identity entry)
  #boot = new Map(); // partner log id -> blocks (a partner log fetched to learn which base a `joined` entry names)
  #pointer = 0;
  #pending = new Set();
  #running = false;
  #stopped = false;
  #timer = null;
  #refreshing = Promise.resolve();
  #attachers = new Set();
  stats = {
    absorbed: 0, refusedNotExtending: 0, refusedLimit: 0, refusedFull: 0, failed: 0, noHolder: 0,
    everJoined: new Set(),
  };

  constructor(room, {
    bootstrap, publicNetwork = false, ceiling = 100, roundMs = 600000, fetchTimeoutMs = 30000,
    maxBaseLogEntries = MAX_BASE_LOG_ENTRIES, maxBaseLogBytes = MAX_BASE_LOG_BYTES, // lowered only by tests
  } = {}) {
    this.#room = room;
    this.#opts = { bootstrap, publicNetwork, ceiling, roundMs, fetchTimeoutMs, maxBaseLogEntries, maxBaseLogBytes };
  }

  async start() {
    const folder = path.join(this.#room.base.dir, 'replicate');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#store = new Corestore(folder);
    await this.#store.ready();
    this.#swarm = makeSwarm(this.#opts.bootstrap, { publicNetwork: this.#opts.publicNetwork });
    this.#swarm.on('connection', (conn, info) => this.#onConnection(conn, info));
    this.#room.replicator = this;
    await this.refreshTargets();
    if (this.#opts.roundMs > 0) {
      this.#timer = setInterval(() => { this.rotate().catch(noop); }, this.#opts.roundMs).unref();
    }
  }

  // the logs replicated now (a copy of the list; `of` is the base id for the logs of a partner base)
  targets() { return this.#targets.map((t) => ({ ...t })); }

  joinedCount() { return [...this.#entries.values()].filter((e) => e.joined).length; }

  // A connection found for a topic gets exactly the cores of the topics it was found for (never a whole store).
  #onConnection(conn, info) {
    conn.on('error', noop);
    const done = new Set();
    const attach = () => {
      if (conn.destroyed) return;
      for (const { core } of this.#entries.values()) {
        if (done.has(core) || !core.opened) continue;
        if (!info.topics.some((topic) => Buffer.from(topic).equals(core.discoveryKey))) continue;
        done.add(core);
        core.replicate(conn);
      }
    };
    info.on('topic', attach);
    this.#attachers.add(attach);
    conn.once('close', () => {
      info.off('topic', attach);
      this.#attachers.delete(attach);
    });
    attach();
  }

  // ---- what to replicate ----

  async #compute() {
    const room = this.#room;
    const nodeUnits = [];
    const units = []; // the partner bases first
    for (const id of [...new Set([...room.left(), ...room.evidence()])]) nodeUnits.push([{ kind: 'node', id }]);
    const ownLog = await room.base.readLog('base/partners');
    // D177 (11): with an own partner log that does not check, no partner line is read (as the writers refuse it)
    if (ownLog.blocks.length > 0 && !ownLog.valid) throw new Error('the own partner log failed its check');
    const own = ownLog.blocks;
    const held = room.partnerLogs.bases();
    const extra = [...this.#boot].map(([partnersId, partners]) => ({ partnersId, partners }));
    const lines = partnerLines({
      ownBaseId: room.base.baseId, ownPartnersId: room.ownLogIds().partners, ownPartners: own,
      held: [...held, ...extra],
    });
    for (const { partnersId } of lines.pending) {
      if (!this.#boot.has(partnersId)) units.push([{ kind: 'boot', id: partnersId }]);
    }
    for (const base of [...lines.standing].sort()) {
      const named = this.#named.get(base) ?? held.find((h) => h.id === base) ?? null;
      const group = [{ kind: 'identity', id: base, of: base }];
      if (named) {
        group.push(
          { kind: 'collection', id: named.collectionId, of: base },
          { kind: 'partners', id: named.partnersId, of: base },
        );
      }
      units.push(group);
    }
    return [...units, ...nodeUnits];
  }

  refreshTargets() {
    this.#refreshing = this.#refreshing.then(() => this.#refresh()).catch(() => { this.stats.failed += 1; });
    return this.#refreshing;
  }

  async #refresh() {
    if (this.#stopped) return;
    this.#units = await this.#compute();
    this.#targets = this.#units.flat();
    const keep = new Set(this.#targets.map((t) => t.id));
    for (const id of [...this.#entries.keys()]) if (!keep.has(id)) await this.#leave(id);
    await this.#fill();
  }

  // the window of units joined now: all of them, or `ceiling` topics from the pointer on
  async #fill() {
    const ceiling = this.#opts.ceiling;
    const total = this.#targets.length;
    let window = this.#units;
    if (total > ceiling && this.#units.length > 0) {
      window = [];
      let count = 0;
      for (let i = 0; i < this.#units.length && count < ceiling; i++) {
        const unit = this.#units[(this.#pointer + i) % this.#units.length];
        window.push(unit);
        count += unit.length;
      }
    }
    const want = new Set(window.flat().map((t) => t.id));
    for (const [id, e] of [...this.#entries]) if (e.joined && !want.has(id)) await this.#leave(id);
    for (const target of window.flat()) if (!this.#entries.get(target.id)?.joined) await this.#join(target);
  }

  async rotate() {
    if (this.#stopped || this.#targets.length <= this.#opts.ceiling) return;
    let count = 0;
    let moved = 0;
    while (moved < this.#units.length && count < this.#opts.ceiling) {
      count += this.#units[(this.#pointer + moved) % this.#units.length].length;
      moved += 1;
    }
    this.#pointer = (this.#pointer + Math.max(1, moved)) % this.#units.length;
    await this.#fill();
  }

  async #join(target) {
    if (this.#stopped) return;
    const core = this.#store.get({ key: keyOf(target.id), writable: false });
    await core.ready();
    const entry = { target, core, joined: true };
    this.#entries.set(target.id, entry);
    core.on('append', () => this.#schedule(entry));
    this.#swarm.join(core.discoveryKey, { client: true, server: false });
    this.stats.everJoined.add(target.id);
    for (const attach of this.#attachers) attach();
    this.#schedule(entry);
  }

  async #leave(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    entry.joined = false;
    this.#swarm.leave(entry.core.discoveryKey);
    await entry.core.close().catch(noop);
  }

  // ---- taking news, one log at a time ----

  #schedule(entry) {
    if (this.#stopped || !entry.joined) return;
    this.#pending.add(entry);
    if (!this.#running) {
      this.#running = true;
      this.#drain();
    }
  }

  async #drain() {
    try {
      while (this.#pending.size > 0 && !this.#stopped) {
        const [entry] = this.#pending;
        this.#pending.delete(entry);
        if (!entry.joined) continue;
        try {
          await this.#consider(entry);
        } catch {
          this.stats.failed += 1;
        }
      }
    } finally {
      this.#running = false;
    }
  }

  async idle() {
    while (this.#running || this.#pending.size > 0) await wait(20);
    await this.#refreshing;
  }

  // wait for a holder and its length (a log nobody serves just stays as it is)
  async #settle(core) {
    const end = Date.now() + this.#opts.fetchTimeoutMs;
    while (core.peers.length === 0 && Date.now() < end && !this.#stopped) await wait(50);
    if (core.peers.length === 0) return false;
    // bounded: an update that never answers must not hold the queue; a length that arrives later raises 'append'
    const limit = this.#limit();
    try {
      await Promise.race([core.update({ wait: true }).catch(noop), limit.promise]);
    } finally {
      limit.clear();
    }
    return true;
  }

  // a wait of at most the fetch time limit that can be cleared (no timer is left running)
  #limit() {
    let timer;
    const promise = new Promise((resolve) => { timer = setTimeout(resolve, this.#opts.fetchTimeoutMs); });
    return { promise, clear: () => clearTimeout(timer) };
  }

  #race(promise) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), this.#opts.fetchTimeoutMs);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
  }

  // D177 (12): a download that runs out of time is destroyed, so its range does not go on pulling blocks
  async #blocksOf(core, from, to) {
    const range = core.download({ start: from, end: to });
    try {
      await this.#race(range.done());
    } catch (e) {
      range.destroy?.();
      throw e;
    }
    const out = [];
    for (let n = from; n < to; n++) out.push(blockFromBytes(Buffer.from(await core.get(n, { wait: false }))));
    return out;
  }

  async #consider(entry) {
    const { target, core } = entry;
    if (!(await this.#settle(core))) {
      this.stats.noHolder += 1;
      return;
    }
    if (this.#stopped || !entry.joined) return;
    if (target.kind === 'node') await this.#considerNode(target, core);
    else if (target.kind === 'boot') await this.#considerBoot(target, core);
    else await this.#considerBase(target.of);
  }

  async #considerNode(target, core) {
    const room = this.#room;
    const copy = await room.copyOf(target.id);
    if (!copy.ok) return;
    const held = copy.blocks;
    const length = core.length;
    if (length <= held.length) return;
    const info = await core.info();
    if (info.length > room.options.maxEntries || info.byteLength > room.options.maxCopyBytes) {
      this.stats.refusedLimit += 1;
      return;
    }
    const estimate = estimateBytes({
      sizeSoFar: room.store.sizeNow(), ownBytes: room.store.ownBytes(target.id),
      logs: [{ byteLength: info.byteLength, length: info.length }],
    });
    if (estimate > room.limits().max_bytes) {
      this.stats.refusedFull += 1;
      return;
    }
    const fresh = await this.#blocksOf(core, held.length, length);
    const signers = core.manifest?.signers;
    if (!signers || signers.length !== 1 || !sameHex(signers[0].publicKey, target.id)) {
      this.stats.failed += 1;
      return;
    }
    if (!verifyEntries(target.id, [...held, ...fresh], 'node')) {
      this.stats.refusedNotExtending += 1;
      return;
    }
    const taken = await room.store.absorb(target.id, core, {
      start: held.length, length, timeoutMs: this.#opts.fetchTimeoutMs,
    });
    if (!taken) {
      this.stats.failed += 1;
      return;
    }
    await core.clear(held.length, length).catch(noop);
    this.stats.absorbed += 1;
    await room.hall.copyArrived({ nodeId: target.id, ids: [target.id] });
  }

  // a partner log fetched only to learn which base a `joined` entry of this base names
  async #considerBoot(target, core) {
    const length = core.length;
    if (length === 0) return;
    // D177 (5): the entry count and the announced bytes are looked at before any block is read
    if (length > this.#opts.maxBaseLogEntries || (await core.info()).byteLength > this.#opts.maxBaseLogBytes) {
      this.stats.refusedLimit += 1;
      return;
    }
    const blocks = await this.#blocksOf(core, 0, length);
    const signers = core.manifest?.signers;
    if (!signers || signers.length !== 1 || !sameHex(signers[0].publicKey, target.id)) return;
    if (!verifyEntries(target.id, blocks, 'partners')) return;
    this.#boot.set(target.id, blocks);
    await this.refreshTargets();
  }

  // a partner base: its three logs, assembled from the blocks held and the new blocks, checked, written as one file
  async #considerBase(baseId) {
    const room = this.#room;
    const cores = Object.fromEntries(
      BASE_KINDS.map((k) => [k, this.#entries.get(this.#idOfKind(baseId, k))?.core]),
    );
    if (!cores.identity?.opened) return;
    if (!this.#named.has(baseId) && room.partnerLogs.read(baseId) === null) {
      // the first thing taken of a base is its identity entry: it names the other two logs
      if (cores.identity.length < 1) return;
      if ((await cores.identity.info()).byteLength > this.#opts.maxBaseLogBytes) {
        this.stats.refusedLimit += 1;
        return;
      }
      const [block] = await this.#blocksOf(cores.identity, 0, 1);
      const body = block.body ?? {};
      if (!verifyEntries(baseId, [block], 'base')) {
        this.stats.refusedNotExtending += 1;
        return;
      }
      this.#named.set(baseId, { collectionId: body.collection_node_id, partnersId: body.partners_node_id });
      await this.refreshTargets();
      return;
    }
    if (!cores.collection?.opened || !cores.partners?.opened) return;
    for (const kind of BASE_KINDS) {
      if (!(await this.#settle(cores[kind]))) {
        this.stats.noHolder += 1;
        return;
      }
    }
    const held = room.partnerLogs.read(baseId) ?? { identity: [], collection: [], partners: [] };
    const next = {};
    let bytes = 0;
    for (const kind of BASE_KINDS) {
      const core = cores[kind];
      const length = core.length;
      const was = held[kind];
      if (length < was.length) {
        next[kind] = was;
        continue;
      }
      if (length > this.#opts.maxBaseLogEntries) {
        this.stats.refusedLimit += 1;
        return;
      }
      bytes += (await core.info()).byteLength;
      if (bytes > this.#opts.maxBaseLogBytes) {
        this.stats.refusedLimit += 1;
        return;
      }
      const fresh = await this.#blocksOf(core, was.length, length);
      const signers = core.manifest?.signers;
      if (!signers || signers.length !== 1 || !sameHex(signers[0].publicKey, this.#idOfKind(baseId, kind))) {
        this.stats.failed += 1;
        return;
      }
      next[kind] = [...was, ...fresh];
    }
    const grown = BASE_KINDS.some((k) => next[k].length > held[k].length);
    if (!grown && held.identity.length > 0) return;
    const result = await room.partnerLogs.write(baseId, next);
    if (!result.ok) {
      if (result.why === 'cap') this.stats.refusedFull += 1;
      else if (result.why === 'shorter') this.stats.failed += 1;
      else this.stats.refusedNotExtending += 1;
      return;
    }
    for (const kind of BASE_KINDS) await cores[kind].clear(held[kind].length, next[kind].length).catch(noop);
    this.stats.absorbed += 1;
    await this.refreshTargets(); // the new entries may end the line, or name more
    this.#room.hall.note({ all: true });
  }

  #idOfKind(baseId, kind) {
    if (kind === 'identity') return baseId;
    const named = this.#named.get(baseId) ?? this.#room.partnerLogs.read(baseId);
    if (!named) return null;
    return kind === 'collection' ? named.collectionId : named.partnersId;
  }

  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    if (this.#room.replicator === this) this.#room.replicator = null;
    for (const id of [...this.#entries.keys()]) await this.#leave(id);
    const give = Date.now() + 3000; // a fetch that is still running is given a moment, then left behind
    while (this.#running && Date.now() < give) await wait(20);
    // not forced: a forced destroy leaves the ten-minute lookup timers of the joined topics running
    await this.#swarm?.destroy().catch(noop);
    await this.#store?.close().catch(noop);
  }
}
