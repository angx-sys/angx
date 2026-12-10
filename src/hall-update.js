import { createHash } from 'node:crypto';
import { applyMoveRule, consentOffer, CollectionRefusal } from './collection.js';
import { blockHash } from './partners-facts.js';
import { isHex64 } from './room-wire.js';

// The base's own hall update (step 15.7; D171 (12), D172 (6)). The base applies the move rule itself, never the base
// steward, and never on a timer: only when it learns something new (the caller says so):
//   (1) a copy arrives or is updated in its room: `copyArrived` re-checks that node and the nodes its new entries are
//       about;
//   (2) logs of another base are brought in, and (3) the base writes an accepted, withdrawn or cut itself:
//       `note({ all: true })` with the logs in hand;
//   (4) the base device starts: `start`, one whole pass.
// One pass at a time; events that come while a pass runs are merged into one more pass. A pass is bounded in the
// number of judgments (a budget; the rest is chained into the next pass) and gives the event loop a turn before each
// judgment. Nothing here judges anything (the model does, through src/collection.js), reads a clock or sets a timer
// (D120 (d)); a failure is kept in `stats.lastError` and never thrown at the room. A retired base ends a pass quietly.
// A missing log adds and removes nothing.

const MAX_NAMED = 200; // more nodes named than this makes the event a whole pass
const CITATION = /^([0-9a-f]{64}):(\d+):([0-9a-f]{64})$/;
const headOf = (blocks) => (blocks.length === 0 ? '-' : blockHash(blocks.at(-1).bytes));
const aTurn = () => new Promise((resolve) => { setImmediate(resolve); });

// Who said what about whom, from the copies the room holds (a small summary in memory, never served): so a quick
// filter can skip a node without reading a log. Built once when the room starts and kept up to date when a copy
// arrives.
export class HallIndex {
  #logs = new Map(); // log id -> { length, head, observed: Set }
  #about = new Map(); // observed node -> Map(witness -> [{ seq, word }])
  #fingerprint = null;

  setLog(id, blocks) {
    this.removeLog(id);
    const observed = new Set();
    blocks.forEach((block, seq) => {
      const body = block.body;
      if (body?.type !== 'witness' || typeof body.observed_node_id !== 'string') return;
      observed.add(body.observed_node_id);
      if (!this.#about.has(body.observed_node_id)) this.#about.set(body.observed_node_id, new Map());
      const byWitness = this.#about.get(body.observed_node_id);
      if (!byWitness.has(id)) byWitness.set(id, []);
      byWitness.get(id).push({ seq, word: body.word });
    });
    this.#logs.set(id, { length: blocks.length, head: headOf(blocks), observed });
    this.#fingerprint = null;
  }

  removeLog(id) {
    const old = this.#logs.get(id);
    if (!old) return;
    for (const node of old.observed) {
      const byWitness = this.#about.get(node);
      byWitness?.delete(id);
      if (byWitness?.size === 0) this.#about.delete(node);
    }
    this.#logs.delete(id);
    this.#fingerprint = null;
  }

  lengthOf(id) { return this.#logs.get(id)?.length ?? 0; }

  // A copy of this index with extra node logs in it (a pass's brought logs, which the room does not hold); the index
  // itself is not changed.
  with(extra) {
    const copy = new HallIndex();
    for (const [id, log] of this.#logs) copy.#logs.set(id, { ...log, observed: new Set(log.observed) });
    for (const [node, byWitness] of this.#about) copy.#about.set(node, new Map(byWitness));
    for (const [id, blocks] of extra) copy.setLog(id, blocks);
    return copy;
  }

  // the witnesses that have at least one "real" about the node
  realWitnesses(node) {
    const found = new Set();
    for (const [witness, items] of this.#about.get(node) ?? []) {
      if (witness !== node && items.some((item) => item.word === 'real')) found.add(witness);
    }
    return found;
  }

  // does this witness have an entry about the node after entry `seq` that is not "real"?
  hasLaterWord(witness, node, seq) {
    return (this.#about.get(node)?.get(witness) ?? []).some((item) => item.seq > seq && item.word !== 'real');
  }

  witnessesAbout(node) { return [...(this.#about.get(node)?.keys() ?? [])]; }

  // a short name for everything the index was made from: it changes when any held log changes
  fingerprint() {
    if (this.#fingerprint === null) {
      const lines = [...this.#logs].map(([id, log]) => `${id}:${log.length}:${log.head}`).sort();
      this.#fingerprint = createHash('sha256').update(lines.join('\n')).digest('hex');
    }
    return this.#fingerprint;
  }
}

export class HallUpdate {
  #room;
  #budget;
  #enabled;
  #index = new HallIndex();
  #memory = new Map(); // node -> { fp, code }: refused on exactly these facts
  #pending = null;
  #running = false;
  #building = null;
  #ready = false;
  #buildDone = false;
  #inflight = 0;
  #closed = false;

  constructor(room, { budget = 50, enabled = true } = {}) {
    this.#room = room;
    this.#budget = budget;
    this.#enabled = enabled;
    this.stats = { passes: 0, wholePasses: 0, judged: 0, maxJudged: 0, lastError: null };
  }

  get index() { return this.#index; }

  #usable() { return this.#enabled && !this.#closed; }

  // Event 4: once, when the base device starts. The index is built first (each copy read once), then one whole pass.
  // `pass: false` (step 15A.2, `base hall`) builds the index and asks for no pass: nothing can be written.
  start({ pass = true } = {}) {
    if (!this.#usable() || this.#building !== null) return;
    this.#building = this.#build();
    if (pass) this.note({ all: true });
  }

  // What the rule calls for now, with nothing written (step 15A.2, `base hall --check`): { added, removed, skipped }
  // as a dry pass reports them, or { retired: true, ... } for a retired base.
  async check() {
    await this.idle();
    const none = { added: [], removed: [], skipped: [] };
    if (!this.#ready) return none;
    const request = { all: true, nodes: new Set(), bases: new Map(), logs: new Map() };
    const { held, index } = await this.#world(request, new Map());
    try {
      const result = await applyMoveRule(this.#room.base, held, { index, dry: true });
      return { added: result.added, removed: result.removed, skipped: result.skipped };
    } catch (e) {
      if (e instanceof CollectionRefusal) return { ...none, retired: true };
      throw e;
    }
  }

  async #build() {
    try {
      const room = this.#room;
      const ids = [...new Set([...room.left(), ...room.evidence()])];
      let count = 0;
      for (const id of ids) {
        if (this.#closed) return;
        const copy = await room.copyOf(id);
        if (copy.ok) this.#index.setLog(id, copy.blocks);
        if ((count += 1) % 20 === 0) await aTurn();
      }
      this.#ready = true;
    } catch (e) {
      this.stats.lastError = e;
    } finally {
      this.#buildDone = true;
    }
  }

  // Event 1: a copy arrived or was updated. The node, and the nodes the new entries of each log that arrived are
  // about, are re-checked. Resolves when the index is refreshed and the pass is asked for; never throws.
  async copyArrived({ nodeId, ids }) {
    if (!this.#usable()) return;
    this.#inflight += 1;
    try {
      await this.#building;
      const named = new Set([nodeId]);
      for (const id of ids) {
        const before = this.#index.lengthOf(id);
        const copy = await this.#room.copyOf(id);
        if (!copy.ok) continue;
        this.#index.setLog(id, copy.blocks);
        for (const block of copy.blocks.slice(before)) {
          const observed = block.body?.type === 'witness' ? block.body.observed_node_id : undefined;
          if (isHex64(observed)) named.add(observed);
        }
      }
      this.note({ nodes: [...named] });
    } catch (e) {
      this.stats.lastError = e;
    } finally {
      this.#inflight -= 1;
    }
  }

  // Ask for a pass. `all`: every node; `nodes`: these; `bases`: the held logs of other bases (as src/room-lines.js
  // `bring` takes them) and `logs`: brought node logs, in hand for this pass only. Merged with a pass already asked
  // for.
  note({ all = false, nodes = [], bases = [], logs = [] } = {}) {
    if (!this.#usable()) return;
    const pending = this.#pending ??= { all: false, nodes: new Set(), bases: new Map(), logs: new Map() };
    // D175 OD5 B: an index build that failed at the start is tried again at the next event, so the update is
    // never silent for ever; the first pass after it is a whole one
    if (this.#buildDone && !this.#ready && this.#building !== null && !this.#running) {
      this.#buildDone = false;
      this.#building = this.#build();
      pending.all = true;
    }
    if (all) pending.all = true;
    for (const node of nodes) pending.nodes.add(node);
    if (pending.nodes.size > MAX_NAMED) pending.all = true;
    for (const base of bases) pending.bases.set(base.id, base);
    for (const blocks of logs) if (blocks[0]?.body?.node_id) pending.logs.set(blocks[0].body.node_id, blocks);
    if (!this.#running) {
      this.#running = true;
      this.#loop();
    }
  }

  async #loop() {
    try {
      await this.#building;
      while (this.#pending && !this.#closed) {
        const request = this.#pending;
        this.#pending = null;
        if (this.#ready) await this.#run(request);
      }
    } catch (e) {
      this.stats.lastError = e;
    } finally {
      this.#running = false;
    }
  }

  // What a node waiting for its steward's consent is asked about (step 15A.2): the pair the base would use.
  // Resolves with { real_1, real_2 }, or null when the node is not waiting for a consent (it needs none, the rule
  // is not met, it is already in). Writes nothing.
  async consentFor(nodeId) {
    await this.idle(); // what a copy just brought is in the index, and a pass in progress is done
    if (!this.#ready) return null;
    const request = { all: false, nodes: new Set([nodeId]), bases: new Map(), logs: new Map() };
    const { held, index } = await this.#world(request, new Map());
    const base = this.#room.base;
    let waiting;
    try {
      const result = await applyMoveRule(base, held, { among: [nodeId], index, dry: true, limits: undefined });
      waiting = result.skipped.some((s) => s.node === nodeId && s.code === 'waiting-for-consent');
      if (!waiting) return null;
      const offer = await consentOffer(base, held, { target: nodeId });
      return { real_1: offer.real_1, real_2: offer.real_2 };
    } catch (e) {
      if (e instanceof CollectionRefusal) return null;
      throw e;
    }
  }

  // A node judged and refused is not judged again until what the judgment rested on changes; a Steward Sig that arrives
  // changes that, so its refusal is forgotten (step 15A.2).
  forget(nodeId) { this.#memory.delete(nodeId); }

  async #run(request) {
    const room = this.#room;
    const base = room.base;
    const cache = new Map(); // node id -> blocks or null, for this request
    let among = request.all ? undefined : [...request.nodes];
    if (request.all) this.stats.wholePasses += 1;
    const { held, index, worldFp } = await this.#world(request, cache);
    for (;;) {
      let result;
      try {
        this.stats.passes += 1;
        // step 15A.2: the Steward Sigs the room holds in memory; each is dropped once its node has been judged with it
        const stewardSigs = room.stewardSigsNow?.() ?? {}; // a room with no signatures to hold has none
        result = await applyMoveRule(base, held, {
          among, index, budget: this.#budget, memory: this.#memory, worldFp, yieldTurn: aTurn, stewardSigs,
        });
        const unreached = new Set(result.leftover ?? []);
        for (const node of Object.keys(stewardSigs)) {
          if ((among === undefined || among.includes(node)) && !unreached.has(node)) room.dropConsent(node);
        }
      } catch (e) {
        if (!(e instanceof CollectionRefusal)) this.stats.lastError = e; // a retired base is not an error
        for (const node of Object.keys(room.stewardSigsNow?.() ?? {})) {
          if (among === undefined || among.includes(node)) room.dropConsent(node);
        }
        return;
      }
      this.stats.judged += result.judged;
      this.stats.maxJudged = Math.max(this.stats.maxJudged, result.judged);
      if (result.leftover.length === 0 || this.#closed) return;
      among = result.leftover; // the next pass starts with what this one did not reach
    }
  }

  // The held world of one request: the logs of the bases held, the node logs one judgment needs (fetched when needed),
  // who is checked in, and the copies this room holds.
  async #world(request, cache) {
    const room = this.#room;
    const base = room.base;
    // step 15.7b (D174): the partner logs the base holds are in every pass; a base brought with the request is used
    // instead when it is at least as long (it can only have grown), so a brought log is never older than a held one
    const merged = new Map();
    for (const held of (await room.partnerLogs?.bases?.()) ?? []) merged.set(held.id, held);
    const longOf = (b) => b.collection.length + b.partners.length;
    for (const brought of request.bases.values()) {
      const held = merged.get(brought.id);
      if (!held || longOf(brought) >= longOf(held)) merged.set(brought.id, brought);
    }
    const bases = [...merged.values()];
    // the quick filter sees the brought node logs too, as the judgment does
    const index = request.logs.size > 0 ? this.#index.with(request.logs) : this.#index;
    // what a refused node was judged on: every log held (the index), the logs brought, and who is checked in now (the
    // model reads check-ins: src/rules-model.js `sessions`, filled from the checkin facts of src/partners-facts.js)
    const present = room.presentNow().map(({ node, session }) => `${session}:${node}`).sort().join(',');
    const worldFp = [
      index.fingerprint(),
      present,
      ...bases.map((b) => `${b.id}:${headOf(b.collection)}:${headOf(b.partners)}`),
      ...[...request.logs.values()].map((blocks) => `${blocks[0].body.node_id}:${headOf(blocks)}`),
    ].join('|');
    const held = {
      bases, nodes: [], stewards: {},
      checkins: room.presentNow().map(({ node, session }) => ({ session, base: base.baseId, node })),
      copies: room.left().map((node) => ({ node, base: base.baseId })),
      loadNodes: (target, withOwn) => this.#load(target, withOwn, request, cache, index),
    };
    return { held, index, worldFp };
  }

  // The node logs one judgment needs: the node, the witnesses that spoke about it, and the node logs that the lines of
  // the bases held (and the entries those cite) rest on: the same reach as scopeHeld in src/collection.js, but read
  // from the room only now. A log the room does not hold is simply not there.
  async #load(target, bases, request, cache, index) {
    const room = this.#room;
    const listed = new Set([...room.left(), ...room.evidence()]);
    const need = new Set();
    const queue = [];
    const take = (id) => {
      if (typeof id !== 'string' || !isHex64(id) || need.has(id) || !(listed.has(id) || request.logs.has(id))) return;
      need.add(id);
      queue.push(id);
    };
    const collections = new Map(bases.map((b) => [b.collectionId, b.collection]));
    const trace = (value) => {
      const m = typeof value === 'string' ? CITATION.exec(value) : null;
      if (!m) return;
      take(m[1]);
      const entry = collections.get(m[1])?.[Number(m[2])]?.body;
      if (entry?.action === 'added') {
        take(entry.target_node_id);
        trace(entry.real_1);
        trace(entry.real_2);
      }
    };
    take(target);
    for (const witness of index.witnessesAbout(target)) take(witness);
    for (const b of bases) {
      for (const block of b.partners) {
        for (const value of Object.values(block.body)) trace(value);
        for (const key of ['proposer_node_id', 'accepter_node_id', 'by_node_id']) take(block.body[key]);
      }
    }
    const blocksOf = async (id) => {
      if (!cache.has(id)) {
        const brought = request.logs.get(id);
        if (brought) cache.set(id, brought);
        else {
          const copy = await room.copyOf(id);
          cache.set(id, copy.ok ? copy.blocks : null);
        }
      }
      return cache.get(id);
    };
    const found = [];
    while (queue.length > 0) {
      const blocks = await blocksOf(queue.pop());
      if (!blocks) continue;
      found.push(blocks);
      for (const block of blocks) for (const value of Object.values(block.body)) trace(value);
    }
    return found;
  }

  // resolves when no pass is running or asked for and the index is not being built or refreshed (for tests and for
  // close)
  async idle() {
    const buildOpen = () => this.#building !== null && !this.#buildDone;
    while (this.#running || this.#pending !== null || this.#inflight > 0 || buildOpen()) {
      if (this.#closed && !this.#running && this.#inflight === 0) break;
      await aTurn();
    }
  }

  async close() {
    this.#closed = true;
    this.#pending = null;
    await this.idle();
  }
}
