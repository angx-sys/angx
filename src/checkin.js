import net from 'node:net';
import NoiseSecretStream from '@hyperswarm/secret-stream';
import { randomBytes } from 'node:crypto';
import { checkSlip } from './slip.js';
import { checkStamp } from './stamp.js';
import { checkReceipt, receiptBodyOk, signReceipt } from './witness-proof.js';
import { logKeyFromNodeId } from './derivation.js';
import { ownCore } from './own-core.js';
import { citedFromBlocks } from './design-copy.js';
import { blockFromBytes, verifyEntries } from './log.js';
import { SENTENCES as PARTNER_SENTENCES, MAX_BASE_LOG_ENTRIES, MAX_BASE_LOG_BYTES } from './partners.js';
import {
  muxOf, openChannel, RoomError, WRONG_CODE, WRONG_KEY, UNREACHABLE, NOT_LEFT, NO_RECEIPT,
  NO_PENDING, NOT_YOUR_ACT, BRING_FAILED, BUSY, LOG_FAILED, RETIRED_COPY, FULL_COPY, HOUR_COPY,
  ROOM_ONLY_LOCALS, ROOM_LOG_FAILED,
} from './room-wire.js';

// The client side of a base's room (step 13.5; D132 A1 to A4, D130 (g); ENTRY-FORMAT section 14). The client connects
// to
// the base over a secret-stream, so the base learns the node's key from the handshake itself: `keyPair` is the node's
// own signing key pair. `nodeId`, if given, is only a claim that the base compares with that key; it can never replace
// it. A check-in leaves no record at the base. No command and no screen use this yet (OPEN in REFOUNDATION.md).

const closed = () => new RoomError('closed', UNREACHABLE);
// what a client takes from one request for the logs of a hall (the room's own limits are lower or equal)
const MAX_HALL_LOGS = 64;
const MAX_HALL_ENTRIES = 500;
const MAX_HALL_BLOCKS = 64 * 500;
const MAX_HALL_BLOCK_HEX = 8000;
// what a client takes from the list of a room (step 17.3b.2): the room's own limits are lower or equal
const MAX_ROOM_ROWS = 500;
const MAX_ROOM_NODE_ENTRIES = 10000;
const MAX_ROOM_ROW_HEX = 8000;
export const MAX_HALL_TOTAL_BYTES = 8 * 1024 * 1024; // the room's own limit
const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isHex64Citation = (v) => typeof v === 'string' && /^[0-9a-f]{64}:\d+:[0-9a-f]{64}$/.test(v);

// The sentence for an act the base refused (step 15.5). The base sends a code and, for a refusal of the writers,
// the approved sentence; the client shows a sentence only if it is one of the approved ones, whatever the base
// sent, and otherwise says the connection could not be used.
const APPROVED = new Set([...Object.values(PARTNER_SENTENCES), NO_PENDING, NOT_YOUR_ACT, BRING_FAILED, BUSY]);
const LIBRARY_MESSAGE = new RegExp('^[a-z_0-9]+: (the (signature|receipt|slip) does not check'
  + '|must be at most 120 characters, currently \\d+)$');
const actRefusal = (answer) => {
  const said = answer.message;
  const known = typeof said === 'string' && (APPROVED.has(said) || LIBRARY_MESSAGE.test(said));
  return new RoomError(String(answer.code), known ? said : UNREACHABLE);
};

function refusal(why) {
  if (why === 'code') return new RoomError('wrong-code', WRONG_CODE);
  if (why === 'key') return new RoomError('wrong-key', WRONG_KEY);
  return closed();
}

// Check in. `code` is one code to try, or `codes` a list tried one after the other on the same connection (a test
// convenience: the base closes the connection after five wrong ones). Resolves with
// { slip, session, leaveCopy, close }.
// Rejects with a RoomError whose code is 'unreachable', 'wrong-code', 'wrong-key' or 'closed'.
// `signReceipts` (default true) is the observed client's automatic signing of D132 B1: when the base sends a
// receipt body whose observed node is this node, whose witness is another node and whose base is the base that gave
// the slip of this connection, the client signs it at once and asks nobody. A test can turn it off.
// `receiptWaitMs` and `copyWaitMs` (step 14.6) are how long requestReceipt and leaveCopy wait for the base's
// answer; they are longer than the base's own limits (receiptTimeoutMs 10000, copyTimeoutMs 30000), so an honest
// base answers first. When the time is up the connection is ended, because the state of the exchange is not known.
// `stampFor` (step B, D195 (1)): the fingerprint of the entry this check-in is for, computed before connecting. The
// client sends exactly ONE stamp request, as the very first frame after the slip, on every check-in: with this
// fingerprint, or, with nothing to post, with a random one. The order of frames is then the same for a routine
// check-in and for an accusation, so the base cannot tell them apart. `connection.stampResult()` gives the answer.
export async function checkIn({
  host, port, keyPair, code, codes, nodeId, signReceipts = true, receiptWaitMs = 20000, copyWaitMs = 60000,
  actWaitMs = 60000, stampFor,
}) {
  if (stampFor !== undefined && typeof stampFor !== 'function' && !isHex64(stampFor)) {
    throw new TypeError('checkIn: stampFor must be 64 lowercase hex, or a function of the Base ID that gives it');
  }
  const tries = codes ?? [code];
  const socket = net.connect(port, host);
  socket.on('error', () => {});
  const noise = new NoiseSecretStream(true, socket, { keyPair });
  noise.on('error', () => {});
  const unreachable = new RoomError('unreachable', UNREACHABLE);
  let opened = false;
  try { opened = await noise.opened; } catch { opened = false; }
  if (!opened) { noise.destroy(); throw unreachable; }

  const mux = muxOf(noise);
  const waiting = [];
  let ended = false;
  const wait = () => new Promise((resolve) => { if (ended) resolve({ t: 'closed' }); else waiting.push(resolve); });
  const deliver = (frame) => { const next = waiting.shift(); if (next) next(frame); };
  const end = () => { ended = true; while (waiting.length) waiting.shift()({ t: 'closed' }); };
  noise.on('close', end);
  // Resolves when the connection ends, whoever ended it (step 14A.2: the CLI says D140 line 26 then).
  const whenClosed = new Promise((resolve) => (noise.destroyed ? resolve() : noise.once('close', resolve)));

  const ownId = Buffer.from(keyPair.publicKey).toString('hex');
  const seedHex = Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex');
  let slipBase = null; // the base whose slip this connection holds; set only after the slip checked
  const onSign = (frame) => {
    try {
      const body = frame.body;
      if (!signReceipts || slipBase === null || !receiptBodyOk(body)) return;
      if (body.observed !== ownId || body.witness === ownId || body.base_id !== slipBase) return;
      out.send({ t: 'signed', id: body.id, sig: signReceipt(seedHex, body) });
    } catch { /* a bad sign frame is ignored */ }
  };
  // While a request that is answered by many frames is open (the logs of a hall), every frame but a sign request
  // goes to its collector, so none is lost between two waits.
  const hub = { collector: null, accepted: null, onAccepted: [] };
  // The answer to the one stamp request (D195 (1)): kept apart from the other frames, so that no wait for another
  // answer can take it and a base that never answers cannot hold the check-in.
  const stampAnswer = { frame: null, waiting: [] };
  const onframe = (frame) => {
    if (frame.t === 'stamp-ok' || (frame.t === 'refused' && frame.why === 'stamp')) {
      stampAnswer.frame ??= frame;
      while (stampAnswer.waiting.length) stampAnswer.waiting.shift()();
    } else if (frame.t === 'sign') onSign(frame);
    else if (frame.t === 'accepted' && isHex64Citation(frame.line)) {
      // step 15A.2: a peer accepted the proposal this connection sent; kept, and told to whoever waits for it
      hub.accepted = frame.line;
      while (hub.onAccepted.length) hub.onAccepted.shift()(frame.line);
    } else if (hub.collector !== null) hub.collector(frame);
    else deliver(frame);
  };
  const out = openChannel(mux, { onframe, onclose: end });
  if (out === null) { noise.destroy(); throw unreachable; }
  out.channel.open();

  // `answers` is what the base said to each attempt, in order ('refused' or 'closed'), kept on the error for tests.
  const answers = [];
  const give = async (error) => { noise.destroy(); error.answers = answers; throw error; };
  for (let i = 0; i < tries.length; i++) {
    const attempt = tries[i];
    const frame = { t: 'checkin', code: attempt };
    if (nodeId !== undefined) frame.node_id = nodeId;
    out.send(frame);
    const answer = await wait();
    if (answer.t === 'slip') {
      const slip = answer.slip;
      if (!checkSlip(slip, slip?.body?.base_id) || slip.body.node_id !== ownId) return give(closed());
      slipBase = slip.body.base_id;
      // the first frame after the slip, always, and the only stamp request (D195 (1))
      // step 16.8b (part 6 finding 2): a "not real" about a node cites that node's hall entry at the stamping base, so
      // its fingerprint is known only when the base is: `stampFor` may be a function of the slip's Base ID, called once
      // now, before the one stamp request. It gives 64 hex characters, or throws and the check-in ends with the error.
      let stampFingerprint = stampFor;
      if (typeof stampFor === 'function') {
        try {
          stampFingerprint = await stampFor(slip.body.base_id);
        } catch (e) {
          noise.destroy();
          throw e;
        }
        if (!isHex64(stampFingerprint)) {
          noise.destroy();
          throw new TypeError('checkIn: stampFor gave no fingerprint');
        }
      }
      stampFingerprint ??= randomBytes(32).toString('hex');
      out.send({ t: 'stamp', fp: stampFingerprint });
      return connection({
        slip, noise, mux, out, wait, ownId, receiptWaitMs, copyWaitMs, actWaitMs, whenClosed, hub,
        stamp: { answer: stampAnswer, fingerprint: stampFingerprint },
      });
    }
    answers.push(answer.t === 'refused' ? 'refused' : 'closed');
    if (answer.t === 'refused') {
      if (answer.why === 'key' || i === tries.length - 1) return give(refusal(answer.why));
      continue;
    }
    return give(closed());
  }
  return give(closed());
}

// The frames of one request for a hall's logs, read one by one with `next`: a `node-log` names a log and its
// length, a `node-block` brings one block of it, `hall-logs-done` ends. Anything else, a log that is the wrong
// length, a count that does not match, or more than the limits above, fails the whole request. Each log is
// checked against its own node id and one that does not check is left out. Resolves with a Map of node id -> blocks.
export async function collectHallLogs(next, failed, doneFrame = 'hall-logs-done') {
  const logs = new Map();
  let blocks = 0;
  let bytes = 0;
  for (;;) {
    const frame = await next();
    if (frame.t === doneFrame) {
      if (frame.count !== logs.size) throw failed();
      break;
    }
    if (frame.t === 'node-log') {
      if (!isHex64(frame.id) || logs.has(frame.id) || !Number.isInteger(frame.length) || frame.length < 1
        || frame.length > MAX_HALL_ENTRIES || logs.size >= MAX_HALL_LOGS) throw failed();
      logs.set(frame.id, { length: frame.length, hex: [] });
    } else if (frame.t === 'node-block') {
      const entry = logs.get(frame.id);
      if (!entry || frame.n !== entry.hex.length || entry.hex.length >= entry.length || typeof frame.hex !== 'string'
        || !/^[0-9a-f]+$/.test(frame.hex) || frame.hex.length > MAX_HALL_BLOCK_HEX
        || (blocks += 1) > MAX_HALL_BLOCKS) throw failed();
      // the total bytes of the request are counted as the blocks arrive (D186 (4)(a)): over the cap the whole
      // request fails
      bytes += frame.hex.length / 2;
      if (bytes > MAX_HALL_TOTAL_BYTES) throw failed();
      entry.hex.push(frame.hex);
    } else throw failed();
  }
  const checked = new Map();
  for (const [id, { length, hex }] of logs) {
    if (hex.length !== length) throw failed();
    const list = hex.map((h) => blockFromBytes(Buffer.from(h, 'hex')));
    if (verifyEntries(id, list, 'node')) checked.set(id, list);
  }
  return checked;
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

function connection({
  slip, noise, mux, out, wait, ownId, receiptWaitMs, copyWaitMs, actWaitMs, whenClosed, hub, stamp,
}) {
  // The next frame from the base, or { t: 'closed' } after `ms`; the connection is ended on a timeout.
  const waitFor = async (ms) => {
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); timer.unref(); });
    const answer = await Promise.race([wait(), late]);
    clearTimeout(timer);
    if (answer !== null) return answer;
    noise.destroy();
    return { t: 'closed' };
  };
  // One request and its answer; the answer is the frame `expect`, or the base's refusal as a RoomError.
  const act = async (frame, expect) => {
    if (noise.destroyed) throw closed();
    out.send(frame);
    const answer = await waitFor(actWaitMs);
    if (answer.t === 'refused' && answer.why === 'act') throw actRefusal(answer);
    if (answer.t !== expect) throw closed();
    return answer;
  };
  // The reading of the base's own logs (steps 15.5 and 15A.2c). A core is attached to this connection ONCE: attaching
  // the same core again breaks the growth that is waited for (checked by probe, 2026-11-17), so a log asked for again
  // is waited for on the core that is already attached. `waitMs` is the one deadline of a fetch.
  const attached = new Set();
  const logTaker = (waitMs) => {
    const failed = () => new RoomError('log-failed', LOG_FAILED);
    const until = Date.now() + waitMs;
    const left = () => Math.max(1, until - Date.now());
    // the base's answer to a request for one of its logs: the length it names, checked
    const lengthOf = async (which, kind) => {
      if (noise.destroyed) throw failed();
      out.send({ t: 'log', which });
      const answer = await waitFor(left());
      if (answer.t !== 'log-ok' || !Number.isInteger(answer.length) || answer.length < 0
        || answer.length > MAX_BASE_LOG_ENTRIES || (kind === 'base' && answer.length !== 1)) throw failed();
      return answer.length;
    };
    // the core is waited for until it holds `length` blocks, then the log is checked and read
    const readLog = async (id, core, length, kind) => {
      if (!attached.has(core)) { core.replicate(mux); attached.add(core); }
      while (core.length < length) {
        if (Date.now() >= until) throw failed();
        // each update is awaited to its end, never dropped half-way (checked by probe: that kept growth arriving)
        await Promise.race([core.update({ wait: true }), pause(left())]);
        await pause(100);
      }
      if ((await core.info()).byteLength > MAX_BASE_LOG_BYTES) throw failed();
      const signers = core.manifest?.signers;
      const signedBy = signers?.length === 1 ? Buffer.from(signers[0].publicKey).toString('hex') : null;
      if (signedBy !== id) throw failed();
      const done = core.download({ start: 0, end: length }).done();
      await Promise.race([done, pause(left()).then(() => { throw failed(); })]);
      const blocks = [];
      for (let n = 0; n < length; n++) {
        blocks.push(blockFromBytes(Buffer.from(await core.get(n, { wait: false }))));
      }
      if (!verifyEntries(id, blocks, kind)) throw failed();
      return { id, core, blocks };
    };
    return { failed, lengthOf, readLog };
  };
  // The frames of one answer of the room for a local (step 17.3b.2), read one by one; the first may be the base's
  // refusal (`room`: not a local, `room-log`: that log is not here), which is turned into its sentence. Private: the
  // connection offers `roomList` and `roomOpen` and no way to send a frame of one's own.
  const roomAsk = async (frame, read) => {
    if (noise.destroyed) throw closed();
    const queue = [];
    let wake = null;
    hub.collector = (f) => { queue.push(f); if (wake) wake(); };
    noise.once('close', () => { if (wake) wake(); });
    const deadline = Date.now() + actWaitMs;
    const next = async () => {
      while (queue.length === 0) {
        if (noise.destroyed || Date.now() >= deadline) { noise.destroy(); return { t: 'closed' }; }
        await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 50).unref(); });
      }
      return queue.shift();
    };
    try {
      out.send(frame);
      const first = await next();
      if (first.t === 'refused' && first.why === 'room') throw new RoomError('room-closed', ROOM_ONLY_LOCALS);
      if (first.t === 'refused' || first.t === 'closed') throw new RoomError('room-log', ROOM_LOG_FAILED);
      let given = false;
      return await read(async () => { if (!given) { given = true; return first; } return next(); });
    } finally {
      hub.collector = null;
    }
  };
  return {
    slip,
    closed: whenClosed,
    // Ask the base for a receipt about `observed` (a node id), the node being checked in here too (D144, section 15.1).
    // Resolves with { base_id, id, witness, observed, sig, observed_sig }, both signatures checked here. The witness is
    // this connection's own node key. Rejects with a RoomError 'no-receipt' and the approved sentence.
    async requestReceipt(observed) {
      const none = () => new RoomError('no-receipt', NO_RECEIPT);
      if (noise.destroyed) throw none();
      out.send({ t: 'receipt', observed });
      const answer = await waitFor(receiptWaitMs);
      if (answer.t !== 'receipt-ok') throw none();
      const receipt = {
        base_id: slip.body.base_id, id: answer.id, witness: ownId, observed,
        sig: answer.sig, observed_sig: answer.observed_sig,
      };
      if (!checkReceipt(receipt)) throw none();
      return receipt;
    },
    // The fingerprint the one stamp request of this check-in was made for (D195 (1)).
    stampFingerprint: stamp.fingerprint,
    // The base's answer to that request, checked here for this base, this node and that fingerprint: the stamp, or
    // null when the base refused, said something else, did not answer within `receiptWaitMs`, or the connection
    // ended. Never throws, never ends the connection.
    async stampResult(waitMs = receiptWaitMs) {
      if (stamp.answer.frame === null && !noise.destroyed) {
        let timer = null;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref(); });
        const arrived = new Promise((resolve) => { stamp.answer.waiting.push(resolve); });
        const ended = new Promise((resolve) => { noise.once('close', resolve); });
        await Promise.race([arrived, late, ended]);
        clearTimeout(timer);
      }
      const answer = stamp.answer.frame;
      if (answer === null || answer.t !== 'stamp-ok') return null;
      const ok = checkStamp(answer.stamp, { baseId: slip.body.base_id, nodeId: ownId, fingerprint: stamp.fingerprint });
      return ok ? answer.stamp : null;
    },
    session: slip.body.session,
    // Leave a copy: `logs` is { node: { nodeId, core }, witnesses: [{ nodeId, core }] }, the cores being open Hypercore
    // sessions in the client's store. Resolves with { left, evidence } as the base reports them.
    async leaveCopy(logs) {
      if (noise.destroyed) throw new RoomError('not-left', NOT_LEFT);
      const witnessIds = logs.witnesses.map((w) => w.nodeId);
      const designs = logs.designs ?? []; // step 14.4: the design logs the node cites, after the witness logs
      // The length of each log, the node first (an entry may carry its own `length`; by default it is the core's).
      const lengthOf = (l) => (l.length === undefined ? l.core.length : l.length);
      const lengths = [logs.node, ...logs.witnesses].map(lengthOf);
      const frame = { t: 'copy', node_id: logs.node.nodeId, witnesses: witnessIds, lengths };
      if (designs.length > 0) {
        frame.designs = designs.map((d) => d.nodeId);
        frame.design_lengths = designs.map(lengthOf);
      }
      out.send(frame);
      const first = await waitFor(copyWaitMs);
      // D171 (3): the room of a retired base takes no copy of a node it does not hold
      if (first.t === 'refused' && first.why === 'retired') throw new RoomError('retired', RETIRED_COPY);
      // D172 (8): a full room, or the limit on new copies an hour (the answer may also come after `copy-ok`, from
      // the check of the size before any block)
      const capped = (answer) => {
        if (answer.t !== 'refused') return;
        if (answer.why === 'full') throw new RoomError('full', FULL_COPY);
        if (answer.why === 'hour') throw new RoomError('hour', HOUR_COPY);
      };
      capped(first);
      if (first.t !== 'copy-ok') throw new RoomError('not-left', NOT_LEFT);
      for (const { core } of [logs.node, ...logs.witnesses, ...designs]) core.replicate(mux);
      const done = await waitFor(copyWaitMs);
      capped(done);
      if (done.t !== 'copied') throw new RoomError('not-left', NOT_LEFT);
      return { left: done.left, evidence: done.evidence, designs: done.designs ?? [] };
    },
    // The node logs of this base's hall and of the witnesses behind them, for a client that holds a copy here (step
    // 15A.2, D185 S1 B). Resolves with a Map of node id -> blocks, each log checked against its own node id; a log that
    // does not check is left out. Rejects with 'log-failed' when the base refuses, ends, or says something unexpected.
    async hallLogs() {
      const failed = () => new RoomError('log-failed', LOG_FAILED);
      if (noise.destroyed) throw failed();
      const queue = [];
      let wake = null;
      hub.collector = (frame) => { queue.push(frame); if (wake) wake(); };
      noise.once('close', () => { if (wake) wake(); });
      const deadline = Date.now() + actWaitMs;
      // the next frame, or { t: 'closed' } when the connection ended or the time is up (the connection is then ended)
      const next = async () => {
        while (queue.length === 0) {
          if (noise.destroyed || Date.now() >= deadline) { noise.destroy(); return { t: 'closed' }; }
          await new Promise((resolve) => { wake = resolve; setTimeout(resolve, 50).unref(); });
        }
        return queue.shift();
      };
      try {
        out.send({ t: 'hall-logs' });
        return await collectHallLogs(next, failed);
      } finally {
        hub.collector = null;
      }
    },
    // ---- the room for a local (step 17.3b.2, D217) ----
    // Both ask the base, which answers only when the node checked in here left its copy and holds a signal. Nothing is
    // written anywhere: what comes back is checked and handed over, and the caller keeps it or drops it.
    // The rows of the room: { id, length, register } for each copy left in person, the register entry checked as the
    // first entry of that node's log. A row that does not check is left out.
    async roomList() {
      const failed = () => new RoomError('room-log', ROOM_LOG_FAILED);
      return roomAsk({ t: 'room-list' }, async (next) => {
        const rows = [];
        const seen = new Set();
        for (;;) {
          const frame = await next();
          if (frame.t === 'room-list-done') {
            if (frame.count !== seen.size) throw failed();
            return rows;
          }
          if (frame.t !== 'room-row' || !isHex64(frame.id) || seen.has(frame.id) || seen.size >= MAX_ROOM_ROWS
            || !Number.isInteger(frame.length) || frame.length < 1 || frame.length > MAX_ROOM_NODE_ENTRIES
            || typeof frame.first !== 'string' || !/^[0-9a-f]+$/.test(frame.first)
            || frame.first.length > MAX_ROOM_ROW_HEX || typeof frame.hall !== 'boolean') throw failed();
          seen.add(frame.id);
          try {
            const block = blockFromBytes(Buffer.from(frame.first, 'hex'));
            if (block.body?.type === 'register' && verifyEntries(frame.id, [block], 'node')) {
              rows.push({ id: frame.id, length: frame.length, register: block.body, inHall: frame.hall });
            }
          } catch { /* a row that cannot be read is left out */ }
        }
      });
    },
    // One node of the room as a Map of node id -> blocks: its own log and the witness logs that came with it, each
    // checked against its own node id (a log that does not check is left out). The node's own log must be there.
    async roomOpen(id) {
      if (!isHex64(id)) throw new RoomError('room-log', ROOM_LOG_FAILED);
      const failed = () => new RoomError('room-log', ROOM_LOG_FAILED);
      const logs = await roomAsk({ t: 'room-open', id }, (next) => collectHallLogs(next, failed, 'room-open-done'));
      if (!logs.has(id)) throw failed();
      return logs;
    },
    // Resolves with the citation of the line when a peer accepts the proposal this connection sent (the base says so on
    // this connection), or with null when the connection ends first (step 15A.2).
    whenAccepted() {
      if (hub.accepted !== null) return Promise.resolve(hub.accepted);
      if (noise.destroyed) return Promise.resolve(null);
      return new Promise((resolve) => {
        hub.onAccepted.push(resolve);
        noise.once('close', () => resolve(null));
      });
    },
    // ---- the Steward Sig of a consent-required node (step 15A.2, D184 OD2) ----
    // The pair of "real" the base would use for this node, as { real_1, real_2 }, or null when the node waits for no
    // consent. Resolves; rejects with the unreachable sentence when the connection ends.
    async consentOffer() {
      if (noise.destroyed) throw closed();
      out.send({ t: 'consent-offer' });
      const answer = await waitFor(actWaitMs);
      if (answer.t === 'consent-none') return null;
      if (answer.t !== 'consent-offer-ok' || !isHex64Citation(answer.real_1)
        || !isHex64Citation(answer.real_2)) throw closed();
      return { real_1: answer.real_1, real_2: answer.real_2 };
    },
    // Send the node's signature for that pair. Resolves when the base has taken it; rejects when it refused.
    async consent({ real_1: real1, real_2: real2, sig }) {
      if (noise.destroyed) throw closed();
      out.send({ t: 'consent', real_1: real1, real_2: real2, sig });
      const answer = await waitFor(actWaitMs);
      if (answer.t !== 'consent-ok') {
        throw new RoomError('consent-refused', answer.t === 'refused' ? NOT_LEFT : UNREACHABLE);
      }
    },
    // ---- the lines (step 15.5, D170): signed acts for the base to write, and the logs the writers need ----
    // Each resolves with the base's answer or rejects with a RoomError whose code is the base's code and whose
    // message is an approved sentence (or the unreachable sentence for a connection that ended or an answer that is
    // not understood).
    propose: (proposal) => act({ t: 'propose', proposal }, 'proposed'),
    async pendingProposers() { return (await act({ t: 'pending' }, 'pending-ok')).proposers ?? []; },
    async pendingProposal(proposer) { return (await act({ t: 'pending', proposer }, 'pending-ok')).proposal; },
    accept: ({ proposer, acceptance }) => act({ t: 'accept', proposer, acceptance }, 'written'),
    withdraw: (signed) => act({ t: 'withdraw', signed }, 'written'),
    cut: (signed) => act({ t: 'cut', signed }, 'written'),
    joined: (line) => act({ t: 'joined', line }, 'written'),

    // Take the base's three own logs, one at a time, each to the length the base named first, and check them: the
    // identity entry against the Base ID, the other two against the keys it names, every entry against its log's own
    // key. `corestore` is a store the caller gives and closes; nothing is kept anywhere else. Resolves with
    // { baseId, identity, collection, partners }, each { id, core, blocks } (an empty log has no blocks). Rejects
    // with a RoomError 'log-failed' and its approved sentence.
    async fetchBaseLogs({ corestore, baseId = slip.body.base_id, waitMs = 30000 }) {
      const { failed, lengthOf, readLog } = logTaker(waitMs);
      const takeLog = async (which, id, kind) => {
        const length = await lengthOf(which, kind);
        const core = corestore.get({ key: Buffer.from(logKeyFromNodeId(id), 'hex'), writable: false });
        await core.ready();
        if (length === 0) return { id, core, blocks: [] };
        return readLog(id, core, length, kind);
      };
      try {
        const identity = await takeLog('identity', baseId, 'base');
        const named = identity.blocks[0].body;
        const collection = await takeLog('collection', named.collection_node_id, 'collection');
        const partners = await takeLog('partners', named.partners_node_id, 'partners');
        return { baseId, identity, collection, partners };
      } catch (e) {
        throw e instanceof RoomError ? e : failed();
      }
    },

    // Ask the base for one of its logs AGAIN on this connection, after it has grown (step 15A.2c, D187 (1)): `which` is
    // 'identity', 'collection' or 'partners', `held` the { id, core, blocks } an earlier fetch gave for it. The base
    // serves a log again only if it is longer now, at most 10 requests for the logs on one connection; a refusal
    // rejects with 'log-failed'. Resolves with the grown log, checked as a first fetch is: { id, core, blocks }.
    async refetchBaseLog({ which, held, waitMs = 30000 }) {
      const { failed, lengthOf, readLog } = logTaker(waitMs);
      if (!['identity', 'collection', 'partners'].includes(which) || held?.core === undefined
        || !Array.isArray(held.blocks) || typeof held.id !== 'string') throw failed();
      try {
        const kind = which === 'identity' ? 'base' : which;
        const length = await lengthOf(which, kind);
        if (length <= held.blocks.length) throw failed();
        return await readLog(held.id, held.core, length, kind);
      } catch (e) {
        throw e instanceof RoomError ? e : failed();
      }
    },

    // Bring the logs of another base for the base to judge an act: `logs` is [{ kind, id, core, length? }], the
    // base's identity, collection and partner logs in that order, then at most 24 node logs. The length of each is
    // named first (by default the core's own) and only that length is taken.
    // `nodes` (step 15A.2, D186 (1)) is a Map of node id -> blocks: the node logs behind the line, handed over as
    // frames before the bring (at most 24, the base checks each against its own node id). The base logs travel as
    // cores, as before.
    async bring({ base, logs, nodes }) {
      if (nodes !== undefined && nodes.size > 0) {
        for (const [id, blocks] of nodes) {
          out.send({ t: 'node-log', id, length: blocks.length });
          blocks.forEach((b, n) => out.send({ t: 'node-block', id, n, hex: Buffer.from(b.bytes).toString('hex') }));
        }
        out.send({ t: 'bring-nodes-done', count: nodes.size });
        const ok = await waitFor(actWaitMs);
        if (ok.t === 'refused' && ok.why === 'act') throw actRefusal(ok);
        if (ok.t !== 'bring-nodes-ok') throw closed();
      }
      const lengthOf = (l) => (l.length === undefined ? l.core.length : l.length);
      const named = logs.map((l) => ({ kind: l.kind, id: l.id, length: lengthOf(l) }));
      out.send({ t: 'bring', base, logs: named });
      const first = await waitFor(actWaitMs);
      if (first.t === 'refused' && first.why === 'act') throw actRefusal(first);
      if (first.t !== 'bring-ok') throw closed();
      for (const { core } of logs) core.replicate(mux);
      const done = await waitFor(actWaitMs);
      if (done.t === 'refused' && done.why === 'act') throw actRefusal(done);
      if (done.t !== 'brought') throw closed();
    },

    async close() {
      if (noise.destroyed) return;
      // The stamp request went out first, long ago; a check-in closed at once still lets the base receive it and answer
      // (it sends nothing new, so the order of frames is untouched). Bounded: a silent base cannot hold the close.
      await this.stampResult(Math.min(receiptWaitMs, 500));
      if (noise.destroyed) return;
      await new Promise((resolve) => { noise.once('close', resolve); noise.destroy(); });
    },
  };
}

// The logs to send when `name` (one of the steward's own nodes) is left in a room: the node's own log, and every log
// the
// client holds that carries a witness entry about this node, "real" and "not real" alike (D130 (g)). A held witness log
// is a replicated log or another node of this identity. Witness logs carry no key check and are evidence only. The
// returned cores are open: call close() when done.
export async function logsToLeave(store, name) {
  const nodeId = store.nodeId(name);
  const mine = await store.list();
  if (!mine.some((n) => n.name === name && n.valid)) throw new Error(`${name} is not a valid node of this folder`);
  const opened = [];
  const open = async (options) => {
    // an own log (named) is opened the own-core way; a log of someone else (a key) as before
    const core = options.name === undefined ? store.corestore.get(options) : ownCore(store.corestore, options.name);
    opened.push(core);
    await core.ready();
    return core;
  };
  const close = async () => { for (const core of opened.splice(0)) await core.close().catch(() => {}); };
  try {
    const node = { nodeId, core: await open({ name }) };
    const words = await store.witnessWords(nodeId);
    const ids = [...new Set(words.map((w) => w.witnessNodeId))].filter((id) => id !== nodeId).sort();
    const replicated = new Set(await store.replicated());
    const witnesses = [];
    for (const id of ids) {
      const own = mine.find((n) => n.nodeId === id);
      if (own) {
        witnesses.push({ nodeId: id, core: await open({ name: own.name }) });
      } else {
        const key = logKeyFromNodeId(id);
        if (replicated.has(key)) witnesses.push({ nodeId: id, core: await open({ key, writable: false }) });
      }
    }
    // Step 14.4: the one design the node cites, when this folder has it (its own, or a kept copy of another person's).
    const designs = [];
    for (const id of citedFromBlocks((await store.readNode(name)).blocks)) {
      const known = await store.knownDesign(id);
      if (known?.kind === 'own') designs.push({ nodeId: id, core: await open({ name: known.name }) });
      else if (known?.kind === 'held') {
        designs.push({ nodeId: id, core: await open({ key: logKeyFromNodeId(id), writable: false }) });
      }
    }
    return { node, witnesses, designs, close };
  } catch (e) {
    await close();
    throw e;
  }
}
