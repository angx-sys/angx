import path from 'node:path';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import Corestore from 'corestore';
import { blockFromBytes, verifyEntries } from './log.js';
import { logKeyFromNodeId } from './derivation.js';
import { ownCore } from './own-core.js';
import {
  PartnerRefusal, MAX_BASE_LOG_ENTRIES, writeAccepted, writeJoined, writeWithdrawn, writeCut,
} from './partners.js';
import { blockHash } from './partners-facts.js';
import { isHex64, MAX_ACTS, BUSY, BRING_FAILED, NO_PENDING, NOT_YOUR_ACT } from './room-wire.js';

// The base side of the lines over the room (step 15.5; D170; ENTRY-FORMAT 14.4, 16.2 to 16.8). A checked-in client
// may send a signed act (a proposal, an acceptance, a withdrawal, a cut, a `joined` request), ask for one of the
// base's three own logs, or bring the logs of ANOTHER base that the writer needs. The base device runs the 15.4
// writers (src/partners.js) on what it holds and answers `written` or `refused`; it writes nothing when it refuses.
// The base's logs are served one at a time with core.replicate(mux), never the whole store (guard:
// test/guard-room-local.test.js). Nothing here shows a trust indicator and no date or clock judges anything: "now"
// is the set of connections checked in here.

const CITATION = /^([0-9a-f]{64}):(\d+):([0-9a-f]{64})$/;
const PROPOSAL_KEYS = [
  'cited_1', 'cited_2', 'from_base_id', 'own_cited_1', 'own_cited_2', 'proposer_home', 'proposer_node_id',
  'proposer_real', 'proposer_sig',
  // D213 (1), S9: the second peer of the proposer's base
  'proposer2_home', 'proposer2_node_id', 'proposer2_sig', 'proposer2_slip_session', 'proposer2_slip_sig',
  'proposer2_slip_ts',
];
const PROPOSAL_OPTIONAL = ['replaces']; // D190: the acceptance of the earlier line a proposal remakes
// sorted, because the acceptance's keys are compared with this list as they sort (D213 (1), S9: the second peer of the
// receiving base is the six `accepter2_` keys, which sort before `accepter_`)
const ACCEPTANCE_KEYS = [
  'accepter2_home', 'accepter2_node_id', 'accepter2_sig', 'accepter2_slip_session', 'accepter2_slip_sig',
  'accepter2_slip_ts', 'accepter_home', 'accepter_node_id', 'accepter_sig', 'observed_sig', 'receipt_id',
  'receipt_sig', 'slip_base', 'slip_session', 'slip_sig', 'slip_ts',
];
// The signed object of a withdraw and of a cut: a fixed list of keys for each kind (D177 (2)),
// the optional ones named apart
const ENDING_KEYS = {
  withdraw: { required: ['by_home', 'by_node_id', 'by_sig', 'line'], optional: ['reason'] },
  cut: {
    required: ['by_home', 'by_node_id', 'by_sig', 'evidence_1', 'evidence_2', 'line', 'reason'], optional: ['reach'],
  },
};
const BASE_LOGS = ['identity', 'collection', 'partners'];

// seen.json is whole when it is a plain object of base ids, each with the three lengths as whole numbers
// (never negative)
const isWholeSeen = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.entries(v).every(([id, lengths]) => isHex64(id) && lengths !== null && typeof lengths === 'object'
    && !Array.isArray(lengths) && BASE_LOGS.every((k) => Number.isSafeInteger(lengths[k]) && lengths[k] >= 0));
// step 15A.3b (OWNER DECISION 3 C2): the logs behind every earlier line of a pair, not only one line's
const MAX_BRING_NODES = 24;
const MAX_LOG_REQUESTS = 10; // requests for the base's own logs on one connection (D187 (1))
// Step 15A.3c (part 6 review finding 3): sets of node-log frames on one connection, like MAX_LOG_REQUESTS. A set starts
// at its first `node-log` frame; one over the limit is ignored whole (nothing is kept) and refused as busy at its end.
const MAX_NODE_SETS = 10;
export const DEFAULT_MAX_BRING_BYTES = 64 * 1024 * 1024;

// Step 15A.3c (part 6 review finding 1): which of two logs of one node the base judges on. A brought log is taken over
// the room's own copy only when the copy is an exact prefix of it (the same entries, byte for byte, in the same places)
// and it is at least as long; in every other case the room's own copy is kept, because two logs signed by one key that
// differ at one place both check, and the longer one is then a fork, not an extension. With no copy the brought log is
// used; with nothing brought the copy is.
export function pickNodeLog(brought, copy) {
  if (!brought) return copy;
  if (!copy) return brought;
  if (brought.length < copy.length) return copy;
  return copy.every((b, i) => Buffer.from(b.bytes).equals(Buffer.from(brought[i].bytes))) ? brought : copy;
}
const SCRATCH_NAME = /^[0-9a-f]{16}$/;

const plainStrings = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join() === keys.join() && keys.every((k) => typeof value[k] === 'string');
const endingShape = (value, { required, optional }) => value !== null && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).every((k) => required.includes(k) || optional.includes(k))
  && required.every((k) => k in value) && Object.values(value).every((v) => typeof v === 'string');
const isLength = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

// A folder this code made, directly inside <base folder>/bring/, with a name this code gave it, checked on its real
// path before it is deleted (as src/library-read.js does). No shell, nothing outside that folder.
function scratchRoot(dir) {
  const root = path.join(dir, 'bring');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const real = realpathSync(root);
  if (real !== path.join(realpathSync(dir), 'bring') || lstatSync(root).isSymbolicLink()) {
    throw new Error('bring: not a plain folder');
  }
  return real;
}

function removeScratch(dir, folder) {
  const root = scratchRoot(dir);
  const given = path.resolve(folder);
  if (path.dirname(given) !== root || !SCRATCH_NAME.test(path.basename(given))) {
    throw new Error('bring: not a scratch folder');
  }
  if (!existsSync(given)) return;
  const info = lstatSync(given);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('bring: not a plain folder');
  rmSync(given, { recursive: true });
}

export class LineActs {
  #room;
  #pending = new Map(); // proposer node id -> { proposal, noise }: in memory only (D170 (2))
  #brings = 0;

  constructor(room) {
    this.#room = room;
  }

  // The state of one connection.
  connection(nodeId, noise, mux, out) {
    return {
      nodeId, noise, mux, out, acts: 0, busy: false, brought: null, served: new Map(), logAsks: 0, nodeSets: 0,
      cores: [],
    };
  }

  // The connection ended: its proposal is gone and the logs it was served are closed.
  async ended(conn) {
    if (this.#pending.get(conn.nodeId)?.noise === conn.noise) this.#pending.delete(conn.nodeId);
    for (const core of conn.cores.splice(0)) await core.close().catch(() => {});
  }

  // One frame from a checked-in connection. Never throws.
  async handle(conn, frame) {
    const refuse = (code, message) => {
      conn.out.send({ t: 'refused', why: 'act', code, ...(message === undefined ? {} : { message }) });
    };
    try {
      if (frame.t === 'log') return await this.#log(conn, frame, refuse);
      if (frame.t === 'hall-logs') return await this.#hallLogs(conn, refuse);
      // node logs sent as frames before a bring (D186 (1)): not counted as acts, bounded by their own limits and, step
      // 15A.3c, by MAX_NODE_SETS sets on one connection
      if (frame.t === 'node-log') return this.#nodeLog(conn, frame);
      if (frame.t === 'node-block') return this.#nodeBlock(conn, frame);
      if (frame.t === 'bring-nodes-done') return this.#nodesDone(conn, frame, refuse);
      if (conn.busy || ++conn.acts > MAX_ACTS) return refuse('busy', BUSY);
      conn.busy = true;
      try {
        switch (frame.t) {
          case 'propose': return this.#propose(conn, frame, refuse);
          case 'pending': return this.#list(conn, frame, refuse);
          case 'accept': return await this.#accept(conn, frame, refuse);
          case 'withdraw': return await this.#ending(conn, frame, refuse, 'withdraw');
          case 'cut': return await this.#ending(conn, frame, refuse, 'cut');
          case 'joined': return await this.#joined(conn, frame, refuse);
          default: return await this.#bring(conn, frame, refuse);
        }
      } finally {
        conn.busy = false;
      }
    } catch (e) {
      if (e instanceof PartnerRefusal) return refuse(e.code, e.message === e.code ? undefined : e.message);
      if (e?.name === 'SchemaError') return refuse('format', e.message);
      return refuse('failed');
    }
  }

  // ---- the base's own logs, read only (D170 (3)) ----
  // Step 15A.2c (D187 (1)): a log is served again on the same connection only when it has grown since it was served,
  // and at most MAX_LOG_REQUESTS requests for the logs are answered on one connection, every request counted, refused
  // or not. The core is attached to the connection once (checked by probe: attaching it again breaks the growth that
  // the client waits for); the second answer only says the new length.
  async #log(conn, frame, refuse) {
    const which = frame.which;
    if (++conn.logAsks > MAX_LOG_REQUESTS || !BASE_LOGS.includes(which)) return refuse('log-failed');
    const before = conn.served.get(which);
    if (before === undefined) {
      const core = ownCore(this.#room.base.corestore, `base/${which}`);
      conn.cores.push(core);
      await core.ready();
      conn.served.set(which, { core, length: core.length });
      conn.out.send({ t: 'log-ok', length: core.length });
      core.replicate(conn.mux);
      return undefined;
    }
    if (before.core.length <= before.length) return refuse('log-failed');
    before.length = before.core.length;
    conn.out.send({ t: 'log-ok', length: before.length });
    return undefined;
  }

  // ---- the node logs of this base's hall and of the witnesses behind them (step 15A.2, D185 S1 B) ----
  // Only to a client that holds a copy in this room, once on a connection, and only logs this room holds and checked:
  // the nodes the hall holds now, then the witnesses its `added` entries cite. Public logs only, each at most so many
  // entries and bytes and no block larger than one frame, at most so many logs and bytes in all; a log over a limit is
  // left out whole, never cut. Sent as one frame for each block, then `hall-logs-done`.
  async #hallLogs(conn, refuse) {
    if (conn.hallServed === true || !this.#room.left().includes(conn.nodeId)) return refuse('log-failed');
    conn.hallServed = true;
    const standing = new Map();
    for (const b of (await this.#room.base.readLog('base/collection')).blocks) {
      if (b.body?.action === 'added') standing.set(b.body.target_node_id, b.body);
      else if (b.body?.action === 'removed') standing.delete(b.body.target_node_id);
    }
    const witnesses = [];
    for (const body of standing.values()) {
      for (const c of [body.real_1, body.real_2]) if (typeof c === 'string') witnesses.push(c.split(':')[0]);
    }
    const ids = [...new Set([...standing.keys(), ...witnesses])].filter(isHex64);
    // the limits and the sending are the room's own (step 17.3b.2 moved them there; the room for a local uses them too)
    const items = await this.#room.logsWithinLimits(ids);
    this.#room.sendLogs(conn.out, items);
    return conn.out.send({ t: 'hall-logs-done', count: items.length });
  }

  // ---- node logs as frames, for a bring (step 15A.2, D186 (1)) ----
  // A client hands the node logs behind a line as frames: `node-log` names a log and its length, `node-block`
  // brings one block, `bring-nodes-done` closes the list. At most MAX_BRING_NODES logs, each within the limits of
  // the hall logs (entries, bytes, one block in one frame) and all within their total. Any frame that breaks a
  // limit spoils the whole list: it is refused at `bring-nodes-done`. Each log is checked against its own node id.
  // What is kept is kept in memory for the next
  // `bring` of this connection and for that one act (a failed or finished bring forgets it).
  #nodeLog(conn, frame) {
    const o = this.#room.options;
    if (!conn.incoming) {
      // the first frame of a set: count it; a set over the limit keeps nothing and is refused at its end
      const over = ++conn.nodeSets > MAX_NODE_SETS;
      conn.incoming = { logs: new Map(), bytes: 0, failed: over, over };
    }
    const inc = conn.incoming;
    if (inc.failed) return;
    if (!isHex64(frame.id) || inc.logs.has(frame.id) || !Number.isInteger(frame.length) || frame.length < 1
      || frame.length > o.maxHallLogEntries || inc.logs.size >= MAX_BRING_NODES) {
      inc.failed = true;
      return;
    }
    inc.logs.set(frame.id, { length: frame.length, hex: [], bytes: 0 });
  }

  #nodeBlock(conn, frame) {
    const o = this.#room.options;
    const inc = conn.incoming;
    if (!inc || inc.failed) return;
    const entry = inc.logs.get(frame.id);
    const hex = frame.hex;
    const bytes = typeof hex === 'string' ? hex.length / 2 : 0;
    if (!entry || frame.n !== entry.hex.length || entry.hex.length >= entry.length || typeof hex !== 'string'
      || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex) || bytes > o.maxHallBlockBytes
      || entry.bytes + bytes > o.maxHallLogBytes || inc.bytes + bytes > o.maxHallTotalBytes) {
      inc.failed = true;
      return;
    }
    entry.hex.push(hex);
    entry.bytes += bytes;
    inc.bytes += bytes;
  }

  #nodesDone(conn, frame, refuse) {
    const inc = conn.incoming;
    conn.incoming = null;
    conn.pendingNodes = null;
    if (inc?.over) return refuse('busy', BUSY);
    if (!inc || inc.failed || frame.count !== inc.logs.size) return refuse('bring-failed', BRING_FAILED);
    const list = [];
    for (const [id, entry] of inc.logs) {
      if (entry.hex.length !== entry.length) return refuse('bring-failed', BRING_FAILED);
      const blocks = entry.hex.map((h) => blockFromBytes(Buffer.from(h, 'hex')));
      if (!verifyEntries(id, blocks, 'node')) return refuse('bring-failed', BRING_FAILED);
      list.push(blocks);
    }
    conn.pendingNodes = list;
    return conn.out.send({ t: 'bring-nodes-ok' });
  }

  // ---- proposals wait in memory while their proposer stays checked in (D170 (2)) ----
  #propose(conn, frame, refuse) {
    const proposal = frame.proposal;
    if (!endingShape(proposal, { required: PROPOSAL_KEYS, optional: PROPOSAL_OPTIONAL })) return refuse('format');
    if (proposal.proposer_node_id !== conn.nodeId) return refuse('not-your-act', NOT_YOUR_ACT);
    this.#pending.set(conn.nodeId, { proposal, noise: conn.noise, out: conn.out });
    return conn.out.send({ t: 'proposed' });
  }

  #waiting(id) {
    const entry = this.#pending.get(id);
    const here = entry !== undefined && this.#room.isConnection(id, entry.noise);
    return here ? entry : undefined;
  }

  #list(conn, frame, refuse) {
    if (frame.proposer === undefined) {
      const proposers = [...this.#pending.keys()].filter((id) => this.#waiting(id) !== undefined);
      return conn.out.send({ t: 'pending-ok', proposers });
    }
    const entry = isHex64(frame.proposer) ? this.#waiting(frame.proposer) : undefined;
    if (!entry) return refuse('no-pending', NO_PENDING);
    return conn.out.send({ t: 'pending-ok', proposal: entry.proposal });
  }

  // ---- the writers ----
  async #accept(conn, frame, refuse) {
    const acceptance = frame.acceptance;
    if (!plainStrings(acceptance, ACCEPTANCE_KEYS)) return refuse('format');
    if (acceptance.accepter_node_id !== conn.nodeId) return refuse('not-your-act', NOT_YOUR_ACT);
    const entry = isHex64(frame.proposer) ? this.#waiting(frame.proposer) : undefined;
    if (!entry) return refuse('no-pending', NO_PENDING);
    const held = await this.#held(conn, [entry.proposal, acceptance]);
    const done = await writeAccepted(this.#room.base, held, { proposal: entry.proposal, acceptance });
    if (this.#pending.get(frame.proposer) === entry) this.#pending.delete(frame.proposer);
    // step 15A.2: the proposer, still checked in, is told that a peer accepted (a limited number of requests on one
    // connection rules out asking again and again); it is told nothing more than that and the line's citation
    try { entry.out.send({ t: 'accepted', line: done.citation }); } catch { /* the proposer's connection is gone */ }
    this.#hallUpdate(conn); // event 3 of D171 (12): the base wrote an accepted itself
    conn.brought = null;
    return conn.out.send({ t: 'written', line: done.citation });
  }

  async #ending(conn, frame, refuse, kind) {
    const signed = frame.signed;
    if (!endingShape(signed, ENDING_KEYS[kind])) return refuse('format');
    if (signed.by_node_id !== conn.nodeId) return refuse('not-your-act', NOT_YOUR_ACT);
    const held = await this.#held(conn, [signed]);
    const session = this.#room.sessionOf(conn.nodeId);
    const write = kind === 'withdraw' ? writeWithdrawn : writeCut;
    const done = await write(this.#room.base, held, { signed, session });
    this.#hallUpdate(conn); // event 3 of D171 (12): the base wrote a withdrawn or a cut itself
    conn.brought = null;
    return conn.out.send({ t: 'written', line: done.citation });
  }

  async #joined(conn, frame, refuse) {
    const line = frame.line;
    if (typeof line !== 'string' || !CITATION.test(line)) return refuse('format');
    // only the proposer named in that line may ask his own base; a line this base cannot see is left to the
    // writer's own refusal
    const found = this.#locate(conn, line);
    if (found && found.body.proposer_node_id !== conn.nodeId) return refuse('not-your-act', NOT_YOUR_ACT);
    const held = await this.#held(conn, [{ line }]);
    const done = await writeJoined(this.#room.base, held, { line });
    conn.brought = null;
    return conn.out.send({ t: 'written', line: done.citation });
  }

  #locate(conn, citation) {
    const [, id, seq, hash] = CITATION.exec(citation) ?? [];
    const base = conn.brought?.bases.find((b) => b.partnersId === id);
    const block = base?.partners[Number(seq)];
    return block && blockHash(block.bytes) === hash ? block : undefined;
  }

  // What the writer is given (ENTRY-FORMAT 16, the "held" of src/partners-facts.js): the other base's brought logs,
  // the room's copies of the nodes the act names (and the nodes the base's own cited entries name, however deep),
  // the brought node logs, the connections checked in now and the copies this room holds. A node log the room does
  // not hold is simply not there: the writer refuses with the "does not hold a log" sentence.
  async #held(conn, objects) {
    const room = this.#room;
    const base = room.base;
    const ids = new Set();
    const collect = (values) => {
      for (const v of values) {
        if (typeof v !== 'string') continue;
        const m = CITATION.exec(v);
        if (m) ids.add(m[1]);
        else if (isHex64(v)) ids.add(v);
      }
    };
    for (const o of objects) collect(Object.values(o));
    // An entry of the base's own logs that the act cites names more nodes (its own citations, its witnesses): read
    // them too, each entry once, however deep they go (a line cites hall entries, which cite the witnesses).
    const own = {
      [room.ownLogIds().collection]: (await base.readLog('base/collection')).blocks,
      [room.ownLogIds().partners]: (await base.readLog('base/partners')).blocks,
    };
    const visited = new Set();
    const work = objects.map((o) => Object.values(o));
    while (work.length > 0) {
      for (const v of work.pop()) {
        const m = typeof v === 'string' ? CITATION.exec(v) : null;
        if (!m || !own[m[1]] || visited.has(`${m[1]}:${m[2]}`)) continue;
        visited.add(`${m[1]}:${m[2]}`);
        const block = own[m[1]][Number(m[2])];
        if (block) {
          collect(Object.values(block.body));
          work.push(Object.values(block.body));
        }
      }
    }
    // Step 15A.3b (F37, OWNER DECISION 2 A1): the base judges all of its own logs again at every act, so it reads
    // the node logs behind every entry of its own collection and partner logs that it holds, not only those the act
    // names. Without
    // them an older line of its own hall is judged unproven and a line that names it falls with it.
    for (const blocks of Object.values(own)) for (const b of blocks) collect(Object.values(b.body));
    const brought = conn.brought;
    // a node log is taken once. A log brought from a device that last saw the node a while ago never shadows the
    // longer copy this room holds (step 15A.2), and, step 15A.3c, a brought log wins over the room's copy only when the
    // copy is its exact prefix (`pickNodeLog`): a longer log that differs from the copy is a fork and the copy is kept.
    // An id the room does not list answers { ok: false }; room.json is read once, each folder opened once.
    const byId = new Map((brought?.nodes ?? []).map((b) => [b[0].body.node_id, b]));
    const copies = await room.copiesOf([...ids]);
    for (const [id, copy] of copies) {
      if (copy.ok && copy.blocks.length > 0) byId.set(id, pickNodeLog(byId.get(id), copy.blocks));
    }
    const nodes = [...byId.values()];
    return {
      bases: brought ? brought.bases : [], nodes, stewards: {},
      checkins: room.presentNow().map(({ node, session }) => ({ session, base: base.baseId, node })),
      copies: room.left().map((node) => ({ node, base: base.baseId })),
    };
  }

  // ---- the logs of another base, brought by a client (D170 (5), (6)) ----
  async #bring(conn, frame, refuse) {
    const room = this.#room;
    const asked = this.#checkedBring(frame, room.base.baseId);
    if (!asked) return refuse('bring-failed', BRING_FAILED);
    const seen = this.#readSeen()[asked.base] ?? {};
    // never a log shorter than the longest one seen of this base (the record never goes down)
    const lengthOf = (kind) => asked.logs.find((l) => l.kind === kind).length;
    if (BASE_LOGS.some((kind) => lengthOf(kind) < (seen[kind] ?? 0))) return refuse('bring-failed', BRING_FAILED);
    if (this.#brings >= room.options.maxBrings) return refuse('busy', BUSY);
    this.#brings++;
    let folder = null;
    let store = null;
    let taken = null;
    const control = { stopped: false };
    const cores = [];
    try {
      const root = scratchRoot(room.base.dir);
      folder = path.join(root, randomBytes(8).toString('hex'));
      store = new Corestore(folder);
      await store.ready();
      conn.out.send({ t: 'bring-ok' });
      for (const l of asked.logs) {
        if (l.length === 0) { cores.push(null); continue; }
        const core = store.get({ key: Buffer.from(logKeyFromNodeId(l.id), 'hex'), writable: false });
        cores.push(core);
        core.replicate(conn.mux);
      }
      const deadline = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('timeout')), room.options.bringTimeoutMs).unref();
      });
      taken = await Promise.race([this.#take(asked, cores, control), deadline]);
      // The record of the longest length seen guards the next bring. When it cannot be written, this bring still
      // stands: its logs were taken in full and checked (A15). The next bring reads the record again, and a damaged
      // or missing one is rebuilt from the logs the base holds.
      try { this.#record(asked); } catch { /* the bring stands */ }
    } catch {
      taken = null;
    } finally {
      control.stopped = true;
      for (const core of cores) if (core) await core.close().catch(() => {});
      if (store) await store.close().catch(() => {});
      if (folder) {
        try { removeScratch(room.base.dir, folder); } catch { /* a folder that is not ours is left alone */ }
      }
      this.#brings--;
    }
    // the answer is sent only after the scratch folder is gone, so a client that has the answer finds nothing left
    if (taken === null) {
      conn.pendingNodes = null;
      return refuse('bring-failed', BRING_FAILED);
    }
    // the node logs that came as frames join the ones the cores gave (D186 (1)), once each
    if (conn.pendingNodes) {
      const have = new Set(taken.nodes.map((b) => b[0].body.node_id));
      for (const blocks of conn.pendingNodes) if (!have.has(blocks[0].body.node_id)) taken.nodes.push(blocks);
      conn.pendingNodes = null;
    }
    conn.brought = taken;
    this.#hallUpdate(conn); // event 2 of D171 (12): logs of another base were brought in
    return conn.out.send({ t: 'brought' });
  }

  // a whole pass of the hall update, with the logs this connection brought in hand (never throws, never waits)
  #hallUpdate(conn) {
    this.#room.hall.note({ all: true, bases: conn.brought?.bases, logs: conn.brought?.nodes });
    // step 15.7b: a line written or ended here changes which bases are replicated (never awaited, never throws)
    this.#room.replicator?.refreshTargets().catch(() => {});
  }

  // The frame's own shape: the base named, then its identity, collection and partner logs, then at most
  // MAX_BRING_NODES node logs.
  #checkedBring(frame, ownBaseId) {
    const logs = frame.logs;
    if (!isHex64(frame.base) || frame.base === ownBaseId || !Array.isArray(logs)) return null;
    if (logs.length < 3 || logs.length > 3 + MAX_BRING_NODES) return null;
    const maxNode = this.#room.options.maxEntries;
    const lengthOk = (l) => {
      if (l.kind === 'node') return isLength(l.length, maxNode) && l.length >= 1;
      return isLength(l.length, MAX_BASE_LOG_ENTRIES) && (l.kind !== 'identity' || l.length === 1);
    };
    const ok = logs.every((l, i) => l !== null && typeof l === 'object' && isHex64(l.id)
      && l.kind === (BASE_LOGS[i] ?? 'node') && lengthOk(l));
    if (!ok || logs[0].id !== frame.base) return null;
    if (new Set(logs.map((l) => l.id)).size !== logs.length) return null;
    return { base: frame.base, logs: logs.map((l) => ({ kind: l.kind, id: l.id, length: l.length })) };
  }

  // The logs one at a time, each to the length that was named before any block came. Throws when anything fails.
  async #take(asked, cores, control) {
    const { maxBringBytes, maxEntries } = this.#room.options;
    let bytes = 0;
    const pinned = [];
    for (let i = 0; i < cores.length; i++) {
      const core = cores[i];
      const { kind, length } = asked.logs[i];
      if (core === null) { pinned.push(0); continue; }
      await core.ready();
      while (core.length < length) {
        if (control.stopped) throw new Error('stopped');
        await Promise.race([core.update({ wait: true }), wait(50)]);
        if (core.length < length) await wait(20);
      }
      const info = await core.info();
      if (info.length > (kind === 'node' ? maxEntries : MAX_BASE_LOG_ENTRIES)) throw new Error('too long');
      bytes += info.byteLength;
      if (bytes > maxBringBytes) throw new Error('too big');
      pinned.push(length);
    }
    const blocksOf = [];
    for (let i = 0; i < cores.length; i++) {
      const core = cores[i];
      const length = pinned[i];
      const { kind, id } = asked.logs[i];
      if (core === null) { blocksOf.push([]); continue; }
      await core.download({ start: 0, end: length }).done();
      const signers = core.manifest?.signers;
      const signedBy = signers?.length === 1 ? Buffer.from(signers[0].publicKey).toString('hex') : null;
      if (signedBy !== id) throw new Error('signer');
      const blocks = [];
      for (let n = 0; n < length; n++) blocks.push(blockFromBytes(Buffer.from(await core.get(n, { wait: false }))));
      if (!verifyEntries(id, blocks, kind === 'identity' ? 'base' : kind)) throw new Error('entries');
      blocksOf.push(blocks);
    }
    // the identity entry names the other two logs of the base; the ids the client gave must be those
    const named = blocksOf[0][0].body;
    const [, collection, partners] = asked.logs;
    if (named.collection_node_id !== collection.id || named.partners_node_id !== partners.id) {
      throw new Error('identity');
    }
    return {
      bases: [{
        id: asked.base, collectionId: collection.id, partnersId: partners.id,
        collection: blocksOf[1], partners: blocksOf[2],
      }],
      nodes: blocksOf.slice(3),
    };
  }

  // ---- seen.json: the longest length ever seen of each other base's three logs (D170 (5)) ----
  // A missing file is the normal first start (nothing seen). A file that is there but damaged is never read as
  // empty (that would let a shorter, older log through again): it is rebuilt from the other bases' logs the base
  // holds (D175 OD3 B).
  #readSeen() {
    const file = path.join(this.#room.base.dir, 'seen.json');
    if (!existsSync(file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (isWholeSeen(parsed)) return parsed;
    } catch { /* damaged: rebuilt below */ }
    const rebuilt = {};
    for (const held of this.#room.partnerLogs.bases()) {
      rebuilt[held.id] = {
        identity: held.identity.length, collection: held.collection.length, partners: held.partners.length,
      };
    }
    try { this.#writeSeen(rebuilt); } catch { /* the rebuilt record still holds for this call */ }
    return rebuilt;
  }

  #writeSeen(all) {
    const file = path.join(this.#room.base.dir, 'seen.json');
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(temp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }

  #record(asked) {
    const all = this.#readSeen();
    const was = all[asked.base] ?? {};
    const next = {};
    for (const kind of BASE_LOGS) {
      next[kind] = Math.max(was[kind] ?? 0, asked.logs.find((l) => l.kind === kind).length);
    }
    all[asked.base] = next;
    this.#writeSeen(all);
  }
}
