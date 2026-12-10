import net from 'node:net';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import NoiseSecretStream from '@hyperswarm/secret-stream';
import sodium from 'sodium-universal';
import { blockFromBytes, verifyEntries } from './log.js';
import { deriveBaseSigner, logKeyFromNodeId } from './derivation.js';
import {
  RoomStore, estimateBytes, readRoomLimits, roomLimitsDamaged, DEFAULT_NEW_PER_HOUR, DEFAULT_MAX_BYTES,
  DEFAULT_MAX_COPIES,
} from './room-store.js';
import { HallUpdate } from './hall-update.js';
import { PartnerLogs } from './partner-logs.js';
import { makeSlip } from './slip.js';
import { makeStamp } from './stamp.js';
import { verify } from './crypto.js';
import { receiptBody, receiptMessageHex, signReceipt } from './witness-proof.js';
import { muxOf, openChannel, isHex64, ACT_FRAMES, ROOM_FRAMES, MAX_ROOM_ASKS } from './room-wire.js';
import { LineActs, DEFAULT_MAX_BRING_BYTES } from './room-lines.js';
import { takeDesign, citedFromBlocks } from './design-copy.js';
import { isPrivateHost } from './private-address.js';

// The room of a base (D140 R1, ENTRY-FORMAT section 14.3 and 14.4): a plain socket on a private address, a check-in
// code that changes every minute, the slip, and the copies left in `room/`. It serves on 127.0.0.1 or on a private
// address of the device (step 17.4.2, D219 (2): the base's own Wi-Fi), never the any-address and never a public one; no
// swarm, no DHT (guard: test/guard-room-local.test.js). The trial on a second device is after the prototype.

const LOCAL_HOST = '127.0.0.1';
const MINUTE = 60000;
const WRONG_TRIES = 5; // on one connection: it is closed and the code is changed
const WRONG_PER_MINUTE = 10; // in the whole room, over all connections, until the minute changes (D142)
const MAX_CONNECTIONS = 32;
const MAX_CONSENT_FRAMES = 6; // on one connection (step 15A.2)
const MAX_STAMPS = 20; // stamp requests on one connection (step B, D195)
const IDLE_MS = 60000;
// The most bytes one copy may hold, all its logs added together (step 13.6, review finding C). The longest entry the
// schema allows (ENTRY-FORMAT section 6: every text field at its longest limit, each character taking 4 bytes) measured
// 1668 bytes (a register entry; a learning signal 1357). Budgeting 4 KiB for an entry, a log of the most entries the
// room takes (10000) is about 41 MB, and 64 MiB lets that one longest log in with room for witness logs. It is only a
// ceiling: the time limit still ends a slow copy.
const DEFAULT_MAX_COPY_BYTES = 64 * 1024 * 1024;

// Six digits that change every minute, from a random secret held in memory only, never from the seed (D140 T4). The
// code is the dynamic truncation of RFC 4226 section 5.3 over HMAC-SHA-512-256 (libsodium crypto_auth) of the minute
// number, 8 bytes big-endian. The previous minute's code is also accepted.
export class CheckInCodes {
  #secret;
  #now;
  #random;

  constructor({ now = Date.now, random = defaultRandom } = {}) {
    this.#now = now;
    this.#random = random;
    this.#secret = this.#draw();
  }

  #draw() {
    const secret = Buffer.from(this.#random());
    if (secret.length !== sodium.crypto_auth_KEYBYTES) throw new Error('room: the secret must be 32 bytes');
    return secret;
  }

  #codeFor(minute) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(minute));
    const mac = Buffer.alloc(sodium.crypto_auth_BYTES);
    sodium.crypto_auth(mac, counter, this.#secret);
    const offset = mac[mac.length - 1] & 0x0f;
    const value = mac.readUInt32BE(offset) & 0x7fffffff;
    return String(value % 1000000).padStart(6, '0');
  }

  current() {
    return this.#codeFor(Math.floor(this.#now() / MINUTE));
  }

  // The whole seconds until this minute's code stops being the one shown, from 60 down to 1 (step 17.4.3, D219 (1)).
  // It is still accepted for one more minute (checked by probe, 2026-11-29).
  timeLeft() {
    return 60 - Math.floor((this.#now() % MINUTE) / 1000);
  }

  // True for this minute's code or the previous minute's. Both are always compared, in constant time.
  check(code) {
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return false;
    const minute = Math.floor(this.#now() / MINUTE);
    const given = Buffer.from(code);
    const now = sodium.sodium_memcmp(given, Buffer.from(this.#codeFor(minute)));
    const before = sodium.sodium_memcmp(given, Buffer.from(this.#codeFor(minute - 1)));
    return now || before;
  }

  // A fresh secret: every earlier code stops working.
  rotate() {
    this.#secret = this.#draw();
  }
}

function defaultRandom() {
  const secret = Buffer.alloc(32);
  sodium.randombytes_buf(secret);
  return secret;
}

const nowTs = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export class Room {
  #server;
  #sockets = new Set();
  #queue = Promise.resolve();
  #limitMinute = -1;
  #limitWrong = 0;
  // node id -> { noise, out, session } of its newest checked-in connection (kept only in memory, R6)
  #present = new Map();
  #pendingSigns = new Map(); // receipt id -> { observed, finish }: a sign request the observed node has not answered
  // step 15.7 (D172): copies being taken (a node at most once at a time), the turns (at most two copies at once) and
  // the count of new copies in the current hour (the room's own clock, as the wrong-code limit reads it; it decides
  // nobody's standing)
  #taking = new Set();
  #turns = 0;
  #waiting = [];
  #hourBucket = -1;
  #hourCount = 0;
  // step 15.8c (D177): the copies in flight (close() waits for them), a signal that ends them when the room
  // closes, and the last whole room.json this process knew (a damaged file at run time reads as this, never empty)
  #inflight = new Set();
  #closeSignal = null;
  #known = null;
  // step 15A.2 (D184 OD2): the Steward Sigs held for a hall addition: node id -> { real_1, real_2, sig }. In memory
  // only, never written to disk, at most one for a node. Dropped when the node has been judged with it (the addition
  // is written, or it turns out not to be needed) and gone with the process when the room restarts.
  #stewardSigs = new Map();

  // True when the room takes no new copy: it holds as many as the limit says or more bytes, or its limits file is
  // damaged (step 15A.2, the base's own screen).
  full() {
    const limits = this.limits();
    return this.left().length >= limits.max_copies || this.store.sizeNow() >= limits.max_bytes;
  }

  consentCount() { return this.#stewardSigs.size; }

  stewardSigsNow() { return Object.fromEntries(this.#stewardSigs); }

  dropConsent(nodeId) { this.#stewardSigs.delete(nodeId); }

  // What the lines need to know of the connections checked in here now (D170; the only "now", no clock): the session
  // of a node's newest connection, whether a given connection is that one, and every node checked in with its session.
  sessionOf(nodeId) { return this.#present.get(nodeId)?.session; }

  isConnection(nodeId, noise) { return this.#present.get(nodeId)?.noise === noise; }

  presentNow() { return [...this.#present].map(([node, { session }]) => ({ node, session })); }

  // The ids of the base's own collection and partner logs (the keys its identity entry names).
  ownLogIds() {
    const idOf = (name) => deriveBaseSigner(this.base.seed, name).pub;
    return { collection: idOf('base/collection'), partners: idOf('base/partners') };
  }

  constructor(base, server, store, options) {
    this.base = base;
    this.#server = server;
    this.store = store; // step 15.7: the copies, each in its own folder (src/room-store.js)
    this.options = options;
    this.codes = options.codes;
    this.lines = new LineActs(this); // step 15.5: the acts of the lines (src/room-lines.js)
    this.hall = new HallUpdate(this, { budget: options.hallBudget, enabled: options.hallUpdate }); // step 15.7
    // step 15.7b (D174): the three logs of the bases with a standing line, kept on disk (src/partner-logs.js), and the
    // replicator that keeps them and the copies up to date. The replicator (src/base-replicate.js) fills `replicator`
    // in itself; the room never makes a swarm and never imports one (R1, T5).
    this.partnerLogs = new PartnerLogs(base.dir);
    this.replicator = null;
    this.#closeSignal = new Promise((resolve) => { this.#closedNow = resolve; });
  }

  #closedNow = null;

  // The two caps in force: the base steward's file if it has one, else the defaults of the options (D172 (1)).
  limits() {
    // D177 (7): a room-limits.json that is there but damaged refuses new copies (the `full` code): the defaults would
    // raise a cap the steward had lowered
    if (roomLimitsDamaged(this.base.dir)) return { max_bytes: 0, max_copies: 0 };
    return readRoomLimits(this.base.dir, { max_bytes: this.options.maxRoomBytes, max_copies: this.options.maxCopies });
  }

  // Start serving. Only 127.0.0.1 or a private address is accepted; anything else throws before a socket is opened.
  static async start(base, {
    host = LOCAL_HOST, port = 0, now = Date.now, random = defaultRandom,
    maxWitnessLogs = 100, maxDesignLogs = 1, maxEntries = 10000, copyTimeoutMs = 30000,
    maxCopyBytes = DEFAULT_MAX_COPY_BYTES,
    // step 15A.3: how long a copy of a node the room already holds waits before its store is closed (see #copy)
    closeGraceMs = 300,
    afterFirstPass = null, // only for tests: called with the cores between the two passes of a copy
    afterOpen = null, // only for tests: called with the cores of a copy as soon as they are opened, before any is taken
    // D144: how long the observed node has to sign, and how many receipt requests one connection may make
    receiptTimeoutMs = 10000, maxReceipts = 20,
    // D170: the logs of another base that a client brings: how many at once, how long, how many bytes in all
    maxBrings = 2, bringTimeoutMs = 30000, maxBringBytes = DEFAULT_MAX_BRING_BYTES,
    // D172: the caps (the base steward's file wins), the limit on new copies an hour, how many copies are taken at
    // once, the hall update (on unless a test turns it off, and how many judgments a pass makes), and a test hook for
    // the estimate
    maxRoomBytes = DEFAULT_MAX_BYTES, maxCopies = DEFAULT_MAX_COPIES, newCopiesPerHour = DEFAULT_NEW_PER_HOUR,
    maxCopiesAtOnce = 2, hallUpdate = true, hallBudget = 50, estimateOf = null,
    // only for tests: awaited with the count of signatures held, before the hall update is asked
    afterConsentKept = null,
    hallPass = true, // false: the index is built and no pass is asked at start (`base hall` writes nothing)
    listen = true, // false: no socket is opened (`base hall` reads the hall and opens no server)
    // D185 S1 B: what one request for the logs of the hall may take: how many logs, the most entries and bytes of
    // one, the largest block (it must fit one frame: 8 KB with its hex) and the bytes of all together
    maxHallLogs = 64, maxHallLogEntries = 500, maxHallLogBytes = 1024 * 1024, maxHallBlockBytes = 3500,
    maxHallTotalBytes = 8 * 1024 * 1024,
    // step 17.3b.2 (D217): what a local's requests may take: how many requests on one connection, how many rows in a
    // list, and the largest register entry a row carries (it must fit one frame with its hex)
    maxRoomAsks = MAX_ROOM_ASKS, maxRoomRows = 200, maxRoomRowBlockBytes = 3000,
  } = {}) {
    if (!isPrivateHost(host)) throw new Error('the room serves only on a private address of this device');
    const listenHost = host;
    const store = await new RoomStore(path.join(base.dir, 'room')).open();
    const codes = new CheckInCodes({ now, random });
    const options = {
      now, maxWitnessLogs, maxDesignLogs, maxEntries, copyTimeoutMs, maxCopyBytes, closeGraceMs, afterFirstPass,
      afterOpen, codes,
      receiptTimeoutMs, maxReceipts, maxBrings, bringTimeoutMs, maxBringBytes,
      maxRoomBytes, maxCopies, newCopiesPerHour, maxCopiesAtOnce, hallUpdate, hallBudget, estimateOf, afterConsentKept,
      maxHallLogs, maxHallLogEntries, maxHallLogBytes, maxHallBlockBytes, maxHallTotalBytes,
      maxRoomAsks, maxRoomRows, maxRoomRowBlockBytes,
    };
    // `listen: false` (D186 (4)(c), `base hall`): the room's state is read and no socket is opened at all
    const server = listen ? net.createServer() : null;
    const room = new Room(base, server, store, options);
    if (server !== null) {
      server.on('connection', (socket) => room.#onSocket(socket));
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, listenHost, resolve);
        });
      } catch (e) {
        await store.closeAll();
        throw e;
      }
      server.on('error', () => {});
    }
    await room.#restoreList(); // D177 (3): a damaged room.json is rebuilt before anything is served from it
    room.hall.start({ pass: hallPass }); // event 4 of D171 (12): once, when the base device starts
    return room;
  }

  address() {
    const a = this.#server.address();
    return { host: a.address, port: a.port };
  }

  // The code for the base's screen.
  code() {
    return this.codes.current();
  }

  // The seconds the shown code has left (step 17.4.3).
  codeTimeLeft() {
    return this.codes.timeLeft();
  }

  // The list of copies. A missing file is the normal first start (empty, or what this process last knew). A damaged
  // file is never read as empty (D177 (3), as seen.json in D175 OD3 B): at start it is rebuilt (#restoreList);
  // while the room runs it reads as the last whole state this process knew, and the next copy writes it back whole.
  #parse() {
    try {
      const parsed = JSON.parse(readFileSync(path.join(this.base.dir, 'room.json'), 'utf8'));
      const ok = (list) => Array.isArray(list) && list.every(isHex64) && new Set(list).size === list.length;
      // `designs` is new in step 14.4 (ENTRY-FORMAT 15.6): a file without it reads as an empty list.
      const designs = parsed?.designs === undefined ? [] : parsed.designs;
      if (parsed && ok(parsed.left) && ok(parsed.evidence) && ok(designs)) {
        return { left: parsed.left, evidence: parsed.evidence, designs };
      }
    } catch { /* missing or damaged: the caller tells them apart */ }
    return null;
  }

  #readFile() {
    const state = this.#parse();
    if (state) {
      this.#known = state;
      return state;
    }
    return this.#known ?? { left: [], evidence: [], designs: [] };
  }

  // At start: a room.json that is there but damaged is rebuilt from the copy folders under room/. The names of the
  // folders are the copies left in person (each must still pass its check as a node log); the ids in each holds.json
  // are the witness logs (they check as node logs) and the designs (they check as design logs) that came with it; an
  // id that checks as neither is not listed. The rebuilt list is written back.
  async #restoreList() {
    if (!existsSync(path.join(this.base.dir, 'room.json')) || this.#parse() !== null) return;
    const left = [];
    for (const id of this.store.copyFolders()) if ((await this.store.readChecked(id, 'node')).ok) left.push(id);
    const evidence = [];
    const designs = [];
    const named = new Set(left);
    for (const folder of left) {
      for (const id of this.store.holdsOf(folder)) {
        if (named.has(id) || evidence.includes(id) || designs.includes(id)) continue;
        if ((await this.store.readChecked(id, 'node')).ok) evidence.push(id);
        else if ((await this.store.readChecked(id, 'design')).ok) designs.push(id);
      }
    }
    const state = { left, evidence, designs };
    this.#known = state;
    this.#writeFile(state);
  }

  left() { return this.#readFile().left; }

  evidence() { return this.#readFile().evidence; }

  // The design logs the room holds (public ids only, never served as a place, never announced).
  designs() { return this.#readFile().designs; }

  // Written whole to a temporary file and renamed, owner-only; public ids only.
  #writeFile(state) {
    const file = path.join(this.base.dir, 'room.json');
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`; // fresh every time (14A.6b, L1)
    const text = JSON.stringify({ left: state.left, evidence: state.evidence, designs: state.designs }, null, 2) + '\n';
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }

  // The checked log of a copy the room holds, or { ok: false }. Only an id listed in room.json is ever read.
  async copyOf(nodeId) {
    if (!isHex64(nodeId)) return { ok: false };
    const state = this.#readFile();
    // A node log (left or evidence) is read as a node log; an id listed in `designs` only is read as a design log.
    const kind = state.left.includes(nodeId) || state.evidence.includes(nodeId) ? 'node'
      : state.designs.includes(nodeId) ? 'design' : null;
    if (kind === null) return { ok: false };
    // The copy is the blocks held from the start without a gap, which is the length the copy was checked at; entries a
    // peer announced after that are not part of it (src/room-store.js).
    return this.store.readChecked(nodeId, kind);
  }

  // `copyOf` for several NODE logs with room.json read once and each folder opened once (step 15A.3b). A Map id ->
  // the same answer `copyOf` gives for a node log; an id that is not a node log the room lists (a design log too)
  // is { ok: false }.
  async copiesOf(nodeIds) {
    const state = this.#readFile();
    const listed = new Set([...state.left, ...state.evidence]);
    const kinds = new Map();
    for (const id of nodeIds) if (isHex64(id) && listed.has(id)) kinds.set(id, 'node');
    const read = await this.store.readManyChecked(kinds);
    return new Map(nodeIds.map((id) => [id, read.get(id) ?? { ok: false }]));
  }

  // ---- the caps of step 15.7 (D172 (1)) ----
  #hourReached() {
    const bucket = Math.floor(this.options.now() / 3600000);
    if (bucket !== this.#hourBucket) { this.#hourBucket = bucket; this.#hourCount = 0; }
    return this.#hourCount >= this.options.newCopiesPerHour;
  }

  #countNew() {
    this.#hourReached();
    this.#hourCount += 1;
  }

  // at most `maxCopiesAtOnce` copies are taken at the same time; another waits for its turn
  async #turn() {
    if (this.#turns < this.options.maxCopiesAtOnce) this.#turns += 1;
    else await new Promise((resolve) => { this.#waiting.push(resolve); });
    return () => {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#turns -= 1;
    };
  }

  #onSocket(socket) {
    if (this.#sockets.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    const noise = new NoiseSecretStream(false, socket);
    noise.on('error', () => {});
    noise.opened.then((ok) => {
      if (ok) this.#serve(noise);
      else noise.destroy();
    }, () => noise.destroy());
  }

  // One connection. The node is the key the handshake proved; nothing a frame says can change that.
  #serve(noise) {
    const nodeId = Buffer.from(noise.remotePublicKey).toString('hex');
    const mux = muxOf(noise);
    let checkedIn = false;
    // One check-in for each connection (step 13.6, review finding A). The flag is set at once when a "checkin" frame
    // arrives, before anything is awaited, so a second frame that comes in the same write meets it. It is cleared only
    // when the attempt was refused (a wrong code may be tried again, as the counting rules say); after a success it
    // stays. A "checkin" frame that meets the flag ends the connection.
    let checkinTaken = false;
    let closing = false;
    let wrong = 0;
    let busy = false;
    let consents = 0; // consent frames on this connection (step 15A.2)
    let receipts = 0; // receipt requests on this connection (D144)
    let stamps = 0; // stamp requests on this connection (step B, D195)
    let receiptBusy = false; // one request at a time
    let roomAsks = 0; // room requests on this connection (step 17.3b.2)
    let roomBusy = false; // one at a time
    let out = null;
    let conn = null; // the state of the lines on this connection (step 15.5)
    noise.on('close', () => {
      if (this.#present.get(nodeId)?.noise === noise) this.#present.delete(nodeId);
      if (conn) this.lines.ended(conn);
    });
    const refuse = (why) => out.send({ t: 'refused', why });

    const onframe = (frame) => {
      if (closing) return;
      try {
        if (frame.t === 'checkin') {
          if (checkinTaken) {
            // Ended with end() so an answer already written (the slip of the first frame) still reaches the client.
            closing = true;
            noise.end();
            setTimeout(() => noise.destroy(), 1000).unref();
            return;
          }
          checkinTaken = true;
          const counter = { refuse, wrong: () => ++wrong };
          this.#checkIn(noise, nodeId, frame, out, counter).then((session) => {
            checkedIn = session !== false;
            if (!checkedIn) checkinTaken = false;
            // the newest connection of a node key answers for it
            else this.#present.set(nodeId, { noise, out, session });
          }, () => noise.destroy());
        } else if (frame.t === 'copy' && checkedIn && !busy) {
          busy = true;
          // D177 (1): nothing #copy does can end the room: a throw anywhere answers copy-failed
          const running = this.#copy(noise, mux, nodeId, frame, out).catch(() => {
            try { out.send({ t: 'copy-failed' }); } catch { /* connection already gone */ }
          }).finally(() => { busy = false; this.#inflight.delete(running); });
          this.#inflight.add(running);
        } else if (frame.t === 'stamp' && checkedIn) {
          // D195 (1): the base signs, while this node is connected, the fingerprint it is sent, with the node key the
          // handshake proved, and reads nothing: a stamp for a routine check-in and for an accusation is the same act.
          // A retired base still stamps (its identity does not change). Nothing is kept.
          if (++stamps > MAX_STAMPS) {
            refuse('stamp');
            closing = true;
            noise.end();
            setTimeout(() => noise.destroy(), 1000).unref();
            return;
          }
          if (!isHex64(frame.fp) || Object.keys(frame).length !== 2) { refuse('stamp'); return; }
          const signer = deriveBaseSigner(this.base.seed, 'base/identity');
          const stamp = makeStamp({ baseSecret: signer.sec, baseId: this.base.baseId, nodeId, fingerprint: frame.fp });
          out.send({ t: 'stamp-ok', stamp });
        } else if (frame.t === 'receipt' && checkedIn) {
          // Every receipt frame counts, also one refused because a request is open (14.6, part 6 finding 5).
          if (++receipts > this.options.maxReceipts) {
            refuse('receipt');
            closing = true;
            noise.end();
            setTimeout(() => noise.destroy(), 1000).unref();
            return;
          }
          if (receiptBusy) { refuse('receipt'); return; }
          receiptBusy = true;
          this.#receipt(nodeId, frame, out).finally(() => { receiptBusy = false; });
        } else if ((frame.t === 'consent-offer' || frame.t === 'consent') && checkedIn) {
          // step 15A.2 (D184 OD2): the Steward Sig of a consent-required node; a few frames on one connection
          if (++consents > MAX_CONSENT_FRAMES) {
            refuse('consent');
            closing = true;
            noise.end();
            setTimeout(() => noise.destroy(), 1000).unref();
            return;
          }
          const handled = frame.t === 'consent' ? this.#consent(nodeId, frame, out) : this.#consentOffer(nodeId, out);
          handled.catch(() => { try { refuse('consent'); } catch { /* connection already gone */ } });
        } else if (frame.t === 'signed' && checkedIn) {
          this.#signed(nodeId, frame);
        } else if (ROOM_FRAMES.has(frame.t) && checkedIn) {
          // step 17.3b.2 (D217): a local reads the room. Every request counts, refused or not; one at a time.
          if (++roomAsks > this.options.maxRoomAsks) {
            refuse('room');
            closing = true;
            noise.end();
            setTimeout(() => noise.destroy(), 1000).unref();
            return;
          }
          if (roomBusy) { refuse('room-log'); return; }
          roomBusy = true;
          this.#roomAsk(nodeId, frame, out).catch(() => {
            try { refuse('room-log'); } catch { /* connection already gone */ }
          }).finally(() => { roomBusy = false; });
        } else if (ACT_FRAMES.has(frame.t) && checkedIn) {
          conn ??= this.lines.connection(nodeId, noise, mux, out);
          this.lines.handle(conn, frame).catch(() => noise.destroy());
        } else noise.destroy();
      } catch { noise.destroy(); }
    };
    mux.pair({ protocol: 'angx/room/v1' }, () => {
      out = openChannel(mux, { onframe });
      if (out) out.channel.open();
    });
  }

  // ---- the room for a local (step 17.3b.2, D217; D206 S6 to S8; owner decisions 2 and 4 of 2026-11-29) ----
  // THE ONE GATE: the node checked in on this connection (the key the handshake proved) left its copy in this room and
  // that copy holds at least one signal. Nothing a frame says changes who is asking. Every request goes through here.
  async isLocal(nodeId) {
    if (!isHex64(nodeId) || !this.left().includes(nodeId)) return false;
    const copy = await this.copyOf(nodeId);
    return copy.ok === true && copy.blocks.some((b) => b.body?.type === 'signal');
  }

  // The logs, among `ids`, that one frame-by-frame answer may carry: the ones the room holds and has checked, within
  // the room's limits (how many, how many entries and bytes, the largest block, the bytes of all together). A log over
  // a limit is left out whole, never cut. Returns [{ id, copy }] in the order of `ids`.
  async logsWithinLimits(ids) {
    const o = this.options;
    const items = [];
    let total = 0;
    for (const id of ids) {
      if (items.length >= o.maxHallLogs) break;
      const copy = await this.copyOf(id);
      if (!copy.ok || copy.blocks.length === 0 || copy.blocks.length > o.maxHallLogEntries) continue;
      const sizes = copy.blocks.map((b) => b.bytes.length);
      const bytes = sizes.reduce((a, b) => a + b, 0);
      if (Math.max(...sizes) > o.maxHallBlockBytes || bytes > o.maxHallLogBytes
        || total + bytes > o.maxHallTotalBytes) continue;
      total += bytes;
      items.push({ id, copy });
    }
    return items;
  }

  // Sends those logs as a `node-log` frame and one `node-block` frame for each block.
  sendLogs(out, items) {
    for (const { id, copy } of items) {
      out.send({ t: 'node-log', id, length: copy.blocks.length });
      copy.blocks.forEach((b, n) => {
        out.send({ t: 'node-block', id, n, hex: Buffer.from(b.bytes).toString('hex') });
      });
    }
  }

  // `room-list`: a row for each copy left in person (never a witness log that came with one), the register entry as the
  // first block; then `room-list-done`. `room-open`: one copy left in person and the witness logs that came with it
  // (D217: its words are read from them), then `room-open-done`. Anything else is refused with a code only.
  async #roomAsk(nodeId, frame, out) {
    const o = this.options;
    if (!(await this.isLocal(nodeId))) { out.send({ t: 'refused', why: 'room' }); return; }
    if (frame.t === 'room-list') {
      if (Object.keys(frame).length !== 1) { out.send({ t: 'refused', why: 'room-log' }); return; }
      const ids = this.left();
      const copies = await this.copiesOf(ids);
      // the nodes in this base's hall now, read from the base's own collection: an `added` entry and no later `removed`
      const inHall = new Set();
      for (const b of (await this.base.readLog('base/collection')).blocks) {
        if (b.body?.action === 'added') inHall.add(b.body.target_node_id);
        else if (b.body?.action === 'removed') inHall.delete(b.body.target_node_id);
      }
      let sent = 0;
      for (const id of ids) {
        if (sent >= o.maxRoomRows) break;
        const copy = copies.get(id);
        if (!copy?.ok || copy.blocks.length === 0) continue;
        const first = copy.blocks[0].bytes;
        if (first.length > o.maxRoomRowBlockBytes) continue;
        out.send({
          t: 'room-row', id, length: copy.blocks.length, first: Buffer.from(first).toString('hex'),
          hall: inHall.has(id),
        });
        sent += 1;
      }
      out.send({ t: 'room-list-done', count: sent });
      return;
    }
    const id = frame.id;
    if (!isHex64(id) || Object.keys(frame).length !== 2 || !this.left().includes(id)) {
      out.send({ t: 'refused', why: 'room-log' });
      return;
    }
    const witnesses = new Set(this.evidence());
    const items = await this.logsWithinLimits([id, ...this.store.holdsOf(id).filter((h) => witnesses.has(h))]);
    if (items.length === 0 || items[0].id !== id) { out.send({ t: 'refused', why: 'room-log' }); return; }
    this.sendLogs(out, items);
    out.send({ t: 'room-open-done', count: items.length });
  }

  // A receipt (ENTRY-FORMAT section 15.1, D144). The witness is the key this connection's handshake proved, never an id
  // named in the request; a request that names another witness is refused. The observed node, if it is checked in on an
  // open connection, is sent the body and signs it by itself; the receipt is sent only after that signature checks.
  // Nothing is kept: the pending request lives in memory until it is answered or the time is up (R6).
  async #receipt(nodeId, frame, out) {
    const refused = () => {
      try { out.send({ t: 'refused', why: 'receipt' }); } catch { /* connection already gone */ }
    };
    const observed = frame.observed;
    if ((frame.witness !== undefined && frame.witness !== nodeId) || !isHex64(observed) || observed === nodeId) {
      refused();
      return;
    }
    const target = this.#present.get(observed);
    if (!target) { refused(); return; }
    const idBytes = Buffer.alloc(16);
    sodium.randombytes_buf(idBytes);
    const id = idBytes.toString('hex');
    const body = receiptBody({ baseId: this.base.baseId, id, witness: nodeId, observed });
    const observedSig = await new Promise((resolve) => {
      let timer = null;
      const finish = (value) => { clearTimeout(timer); this.#pendingSigns.delete(id); resolve(value); };
      timer = setTimeout(() => finish(null), this.options.receiptTimeoutMs);
      timer.unref();
      this.#pendingSigns.set(id, { observed, finish });
      try { target.out.send({ t: 'sign', body }); } catch { finish(null); }
    });
    if (typeof observedSig !== 'string' || !verify(observed, receiptMessageHex(body), observedSig)) {
      refused();
      return;
    }
    const baseSigner = deriveBaseSigner(this.base.seed, 'base/identity');
    try {
      out.send({ t: 'receipt-ok', id, sig: signReceipt(baseSigner.sec.slice(0, 64), body), observed_sig: observedSig });
    } catch { /* connection already gone */ }
  }

  // The pair of "real" the base would use for the node checked in here, if the node waits for its steward's consent
  // (step 15A.2). Nothing is written and nothing is kept.
  async #consentOffer(nodeId, out) {
    const offer = await this.hall.consentFor(nodeId);
    out.send(offer === null ? { t: 'consent-none' }
      : { t: 'consent-offer-ok', real_1: offer.real_1, real_2: offer.real_2 });
  }

  // The signature of the node checked in here for the pair the base offered (step 15A.2). It counts only for the pair
  // the base would use now; whether it checks is judged by the writer when the addition is made (W8 of D171). It is
  // kept in memory for that one pass.
  async #consent(nodeId, frame, out) {
    const refused = () => out.send({ t: 'refused', why: 'consent' });
    const { real_1: real1, real_2: real2, sig } = frame;
    const citation = (v) => typeof v === 'string' && /^[0-9a-f]{64}:\d+:[0-9a-f]{64}$/.test(v);
    if (!citation(real1) || !citation(real2) || typeof sig !== 'string' || !/^[0-9a-f]{128}$/.test(sig)) {
      refused();
      return;
    }
    const offer = await this.hall.consentFor(nodeId);
    if (offer === null || offer.real_1 !== real1 || offer.real_2 !== real2) {
      refused();
      return;
    }
    this.#stewardSigs.set(nodeId, { real_1: real1, real_2: real2, sig });
    if (this.options.afterConsentKept) await this.options.afterConsentKept(this.#stewardSigs.size);
    this.hall.forget(nodeId);
    this.hall.note({ nodes: [nodeId] });
    out.send({ t: 'consent-ok' });
  }

  // A signature for a pending request counts only when the connection it comes on is the observed node's own.
  #signed(nodeId, frame) {
    const pending = typeof frame.id === 'string' ? this.#pendingSigns.get(frame.id) : undefined;
    if (pending && pending.observed === nodeId) pending.finish(typeof frame.sig === 'string' ? frame.sig : null);
  }

  // The room-wide limit: WRONG_PER_MINUTE wrong codes in one minute, counted over all connections. The count starts
  // again when the minute changes. It is read with the injected clock.
  #limitReached() {
    const minute = Math.floor(this.options.now() / MINUTE);
    if (minute !== this.#limitMinute) { this.#limitMinute = minute; this.#limitWrong = 0; }
    return this.#limitWrong >= WRONG_PER_MINUTE;
  }

  async #checkIn(noise, nodeId, frame, out, { refuse, wrong }) {
    // Once the limit is reached every check-in is refused as a wrong code, whatever it says, and the connection is
    // closed.
    if (this.#limitReached()) {
      refuse('code');
      noise.end();
      return false;
    }
    if (frame.node_id !== undefined && frame.node_id !== nodeId) { refuse('key'); return false; }
    if (this.codes.check(frame.code)) {
      const baseSigner = deriveBaseSigner(this.base.seed, 'base/identity');
      const session = Buffer.alloc(16);
      sodium.randombytes_buf(session);
      const slip = makeSlip({
        baseSecret: baseSigner.sec, baseId: this.base.baseId, nodeId,
        session: session.toString('hex'), ts: nowTs(this.options.now()),
      });
      out.send({ t: 'slip', slip });
      return session.toString('hex');
    }
    this.#limitWrong++;
    if (wrong() >= WRONG_TRIES) {
      this.codes.rotate();
      noise.destroy();
      return false;
    }
    refuse('code');
    return false;
  }

  // Leaving a copy (section 14.4): the node's own log, which must be the log of the key checked in on this connection,
  // and the witness logs the client names. Everything is taken one log at a time with core.replicate(mux), never the
  // whole room store, and nothing is listed in room.json unless every log passes its check.
  async #copy(noise, mux, nodeId, frame, out) {
    const fail = () => out.send({ t: 'copy-failed' });
    // D171 (3), D166 (5): a retired base's room takes no copy of a node it does not hold; a repeat visit of a held
    // node is not a new copy. The check-in, the slip and the receipt are not touched, so a visit still counts.
    const held = this.left().includes(nodeId);
    if (!held) {
      const log = await this.base.readLog('base/collection');
      if (log.blocks.some((b) => b.body?.type === 'collection' && b.body.action === 'retired')) {
        out.send({ t: 'refused', why: 'retired' });
        return;
      }
      // D172 (1): a full room refuses a new node before any block, and never throws an old copy away; the check-in and
      // the slip are not touched
      const limits = this.limits();
      if (this.left().length >= limits.max_copies || this.store.sizeNow() >= limits.max_bytes) {
        out.send({ t: 'refused', why: 'full' });
        return;
      }
      if (this.#hourReached()) {
        out.send({ t: 'refused', why: 'hour' });
        return;
      }
    }
    const witnesses = frame.witnesses;
    if (frame.node_id !== nodeId || !Array.isArray(witnesses) || witnesses.length > this.options.maxWitnessLogs
      || !witnesses.every(isHex64) || new Set(witnesses).size !== witnesses.length || witnesses.includes(nodeId)) {
      fail();
      return;
    }
    // The client says how long each log is (the node first, then the witness logs in the same order). The room waits
    // for at least that many entries, so an older prefix is never taken for the whole log.
    const lengths = frame.lengths;
    const lengthOk = (n) => Number.isInteger(n) && n >= 1 && n <= this.options.maxEntries;
    if (!Array.isArray(lengths) || lengths.length !== witnesses.length + 1 || !lengths.every(lengthOk)) {
      fail();
      return;
    }
    // Step 14.4: the design logs the client says the node cites, named after the witness logs with their own lengths.
    // A frame without them has none. A malformed list ends the copy. A design that the node log does not cite, whose
    // announced length is not a whole number from 1 to maxEntries, or whose log fails its check, is only left out,
    // further below: never trusted, never downloaded.
    const designIds = frame.designs === undefined ? [] : frame.designs;
    const designLengths = frame.design_lengths === undefined ? [] : frame.design_lengths;
    if (!Array.isArray(designIds) || designIds.length > this.options.maxDesignLogs || !designIds.every(isHex64)
      || new Set(designIds).size !== designIds.length || designIds.includes(nodeId)
      || designIds.some((id) => witnesses.includes(id))
      || !Array.isArray(designLengths) || designLengths.length !== designIds.length) {
      fail();
      return;
    }
    const ids = [nodeId, ...witnesses];
    if (this.#taking.has(nodeId)) { fail(); return; }
    this.#taking.add(nodeId);
    if (!held) this.#countNew();
    const giveTurn = await this.#turn();
    const control = { stopped: false };
    let handle = null;
    let cores = [];
    const designCores = []; // opened only for a design that the node log cites, after that log has been checked
    let outcome = 'failed'; // 'ok', 'full' (a cap) or 'failed'
    let kept = [];
    try {
      handle = await this.store.begin(nodeId);
      cores = ids.map((id) => {
        return handle.store.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
      });
      if (this.options.afterOpen) this.options.afterOpen(cores);
      // ONE deadline for the whole copy: the node, the witness logs and every design are all bound by it.
      const endsAt = Date.now() + this.options.copyTimeoutMs;
      out.send({ t: 'copy-ok' });
      for (const core of cores) core.replicate(mux);
      const deadline = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('timeout')), this.options.copyTimeoutMs).unref();
      });
      const closing = this.#closeSignal.then(() => { throw new Error('closed'); });
      const take = this.#take(ids, cores, lengths, control, handle).catch(() => false);
      const taken = await Promise.race([take, deadline, closing]);
      if (taken?.full) outcome = 'full';
      if (!taken || taken.full) throw new Error('not taken');
      // The designs come after the node log and the witness logs, one at a time, in what is left of the same byte limit
      // and of the same deadline. Only a design that the node log just checked cites in its register entry is looked
      // at: the frame is a claim, the log is the evidence. A design that is not cited, fails its check, has a bad
      // length or does not fit is left out; the node and the witness logs are kept all the same.
      const cited = new Set(citedFromBlocks(taken.nodeBlocks));
      kept = [];
      let bytes = taken.bytes;
      const wanted = designIds.map((one, i) => ({ id: one, length: designLengths.at(i) }));
      for (const { id, length } of wanted) {
        if (!cited.has(id) || !lengthOk(length)) continue;
        const core = handle.store.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
        designCores.push(core);
        core.replicate(mux);
        const design = await this.#takeDesign(id, core, length, this.options.maxCopyBytes - bytes, endsAt);
        if (design.ok) {
          bytes += design.byteLength;
          kept.push(id);
        }
      }
      outcome = 'taken';
    } catch { /* the outcome says what happened */ } finally {
      control.stopped = true;
      for (const core of [...cores, ...designCores]) await core.close().catch(() => {});
      // A copy of a node the room already holds moves no blocks, so it is over before the client's last message about
      // its log has arrived. That message reached a log whose store had just been closed and the room ended the
      // connection ("RocksDB session is closed", finding 2 of step 15A.3). A short bounded wait lets it arrive first.
      if (handle?.existed && this.options.closeGraceMs > 0) {
        await new Promise((r) => setTimeout(r, this.options.closeGraceMs));
      }
      // a copy that did not pass has its folder deleted (one this attempt made; a repeat visit's folder never is)
      if (handle) await this.store.end(handle, { discard: outcome !== 'taken' }).catch(() => { outcome = 'failed'; });
      giveTurn();
      this.#taking.delete(nodeId);
    }
    try {
      // the real size is checked again after the copy: a new copy that passed the estimate but not the cap is deleted
      if (outcome === 'taken' && !handle.existed && this.store.sizeNow() > this.limits().max_bytes) {
        this.store.removeFolder(nodeId);
        outcome = 'full';
      }
      if (outcome === 'full') { out.send({ t: 'refused', why: 'full' }); return; }
      if (outcome !== 'taken') { fail(); return; }
      this.store.finish(handle, [...witnesses, ...kept]);
      const state = await this.#record(nodeId, witnesses, kept);
      // event 1 of D171 (12); never awaited, never throws
      this.hall.copyArrived({ nodeId, ids: [nodeId, ...witnesses] });
      // step 15.7b: a new copy or new witness logs are replicated from now on (never awaited, never throws)
      this.replicator?.refreshTargets().catch(() => {});
      out.send({
        t: 'copied', left: [nodeId], evidence: witnesses.filter((id) => !state.left.includes(id)),
        designs: kept.filter((id) => state.designs.includes(id)),
      });
    } catch {
      fail();
    }
  }

  // One design log (step 14.4): the same look at length and size before any block as for the other logs, then the
  // design-log check, all inside what is left of the copy's one deadline (`endsAt`, a time in ms): the time already
  // used by the node, the witness logs and earlier designs is not given again. Resolves with { ok, byteLength };
  // never throws.
  async #takeDesign(id, core, length, bytesLeft, endsAt) {
    const control = { stopped: false };
    const timeLeft = endsAt - Date.now();
    if (timeLeft <= 0) return { ok: false };
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { control.stopped = true; resolve({ ok: false }); }, timeLeft);
    });
    try {
      return await Promise.race([
        takeDesign(core, id, {
          maxEntries: this.options.maxEntries, maxBytes: bytesLeft, minLength: length, stopped: () => control.stopped,
        }),
        deadline,
        this.#closeSignal.then(() => ({ ok: false })),
      ]);
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  // Waits for each log to reach its announced length, then checks it: the single signer of the core is the node, and
  // the entries verify as a node log. `control.stopped` ends the waiting when the copy is over.
  async #take(ids, cores, lengths, control, handle) {
    // First pass (step 13.6, review finding C): the length and the byte length of every log, and no block downloaded
    // yet. Hypercore commits the length and byte length of a log only after the signature over its tree has been
    // checked, and the tree hash includes the size of every root (checked in source: hypercore 11.39.0 lib/core.js
    // 503-509, hypercore-crypto 3.7.0 index.js 109-125), so a peer cannot name a smaller size than the log has.
    // The byte lengths of all the logs of the copy are added up and must stay within maxCopyBytes.
    // The length of each log is recorded here, together with its byte length (core.info() reads both at once), and the
    // second pass uses exactly that length: whatever a peer appends later is never downloaded, checked or counted.
    let bytes = 0;
    const pinned = [];
    const announced = [];
    for (let i = 0; i < cores.length; i++) {
      const core = cores[i];
      await core.ready();
      while (core.length < lengths[i]) {
        if (control.stopped) return false;
        await core.update({ wait: true });
        if (core.length < lengths[i]) await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      const info = await core.info();
      if (info.length > this.options.maxEntries) return false;
      bytes += info.byteLength;
      if (bytes > this.options.maxCopyBytes) return false;
      pinned.push(info.length);
      announced.push({ byteLength: info.byteLength, length: info.length });
    }
    // D172 (1): before any block comes, the size so far (less this folder as it is now) + 80 KB + the announced bytes
    // + 600 bytes for each announced entry must stay under the size cap
    const estimate = (this.options.estimateOf ?? estimateBytes)({
      sizeSoFar: this.store.sizeNow(), ownBytes: this.store.ownBytes(handle.nodeId), logs: announced,
    });
    if (estimate > this.limits().max_bytes) return { full: true };
    if (this.options.afterFirstPass) await this.options.afterFirstPass(cores);
    // Second pass: only now are the blocks downloaded and checked, one log at a time.
    let nodeBlocks = [];
    for (let i = 0; i < cores.length; i++) {
      const core = cores[i];
      const length = pinned[i];
      await core.download({ start: 0, end: length }).done();
      const signers = core.manifest?.signers;
      if (!signers || signers.length !== 1) return false;
      if (Buffer.from(signers[0].publicKey).toString('hex') !== ids[i]) return false;
      const blocks = [];
      for (let n = 0; n < length; n++) {
        blocks.push(blockFromBytes(Buffer.from(await core.get(n, { wait: false }))));
      }
      if (!verifyEntries(ids[i], blocks, 'node')) return false;
      if (i === 0) nodeBlocks = blocks;
    }
    return { bytes, nodeBlocks };
  }

  // room.json is updated one copy at a time. The node goes to `left`; a witness log goes to `evidence` unless its own
  // steward already left it. A "place" is never lost by this file.
  #record(nodeId, witnesses, designs = []) {
    const run = this.#queue.then(() => {
      const state = this.#readFile();
      const left = state.left.includes(nodeId) ? state.left : [...state.left, nodeId];
      let evidence = state.evidence.filter((id) => id !== nodeId);
      for (const id of witnesses) if (!left.includes(id) && !evidence.includes(id)) evidence = [...evidence, id];
      // A design id is never in `left` or `evidence`; designs are listed once.
      const kept = [...state.designs];
      for (const id of designs) if (!left.includes(id) && !evidence.includes(id) && !kept.includes(id)) kept.push(id);
      const next = { left, evidence, designs: kept.filter((id) => !left.includes(id) && !evidence.includes(id)) };
      this.#writeFile(next);
      return next;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  // D177 (13): the sockets end, the copies in flight are told to stop and are waited for (their folders are
  // cleaned up), then the replicator is stopped, then the rest closes
  async close() {
    this.#closedNow();
    for (const socket of this.#sockets) socket.destroy();
    if (this.#server !== null) await new Promise((resolve) => this.#server.close(resolve));
    await Promise.allSettled([...this.#inflight]);
    await this.replicator?.stop();
    await this.hall.close();
    this.#stewardSigs.clear();
    await this.store.closeAll();
  }
}
