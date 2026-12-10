import Hypercore from 'hypercore';
import { SENTENCES } from './witness-proof.js';

// What the room (src/room.js) and the check-in client (src/checkin.js) share: the protocol name, the one frame form and
// the approved sentences. A frame is one JSON object in one Protomux message, at most MAX_FRAME bytes; anything else
// ends the connection. The protocol runs on a secret-stream connection, so the node key that counts is the one the
// handshake proved (`remotePublicKey`), never a key named inside a frame.

export const PROTOCOL = 'angx/room/v1';
export const MAX_FRAME = 8 * 1024;

// D140 lines 23, 24, 25 and 35, approved 2026-11-06. No other sentence is added in step 13.5.
export const WRONG_CODE = "That code is not right. Type the code now on the base's screen. It changes every minute.";
export const WRONG_KEY = "The base could not check your node's key. Nothing was recorded.";
export const UNREACHABLE = "This client cannot reach the base. Join the base's own Wi-Fi network and try again.";
export const NOT_LEFT = 'The copy was not left. Nothing changed. Try again while you are checked in.';

// D171 W18 (step 15.6), approved by the owner 2026-11-13: the room of a retired base takes no copy of a node it does
// not hold.
export const RETIRED_COPY = 'This base is retired and takes no new copies. Your copy was not left.';

// D172 (8), step 15.7, approved by the owner 2026-11-13: W1 of D163 (6) (the room is full) and H1 (the limit on new
// copies an hour). The base sends the code `full` or `hour` before any block; the client turns it into the sentence.
export const FULL_COPY = 'This base is full and cannot take more copies. Your copy was not left.';
export const HOUR_COPY = 'This base has taken many copies this hour. Your copy was not left. Try again later.';

// D144: the sentence for a receipt the base could not give (approved 2026-11-08).
export const NO_RECEIPT = SENTENCES.noReceipt;

// D170 (7), step 15.5, approved by the owner 2026-11-12 (N2 as the owner changed it). Library messages: nothing
// prints them until the CLI step. The base sends the code; the client turns it into the sentence.
export const NO_PENDING = 'That proposal is no longer here. Ask the proposer to send it again. Nothing was written.';
export const NOT_YOUR_ACT = 'Only the steward who signed this can send it. Nothing was written.';
export const BRING_FAILED = 'The logs of the other base could not be read. Nothing was written.';
export const BUSY = 'This base is busy. Try again in a minute. Nothing was written.';
export const LOG_FAILED = "The base's logs could not be read. Nothing changed. Try again while you are checked in.";

// Step 17.3b.2 (D217), owner answers of 2026-11-29, rows 13 and 14 of the decision message, exact. The room sends the
// code (`room` or `room-log`) and the client turns it into the sentence.
export const ROOM_ONLY_LOCALS =
  'You can see this room only when the node you checked in with left a copy here and has at least one signal.';
export const ROOM_LOG_FAILED = 'That log could not be read. Nothing was kept.';
// The two requests of a local (step 17.3b.2) and the most a connection may ask.
export const ROOM_FRAMES = new Set(['room-list', 'room-open']);
export const MAX_ROOM_ASKS = 40;

// The frames of the lines (step 15.5): what a checked-in client may send to ask a base to act.
export const ACT_FRAMES = new Set([
  'propose', 'pending', 'accept', 'withdraw', 'cut', 'joined', 'log', 'bring', 'hall-logs',
  'node-log', 'node-block', 'bring-nodes-done',
]);
export const MAX_ACTS = 20; // on one connection

export class RoomError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// The Protomux message encoding of one frame. `decode` throws on a frame that is too long or is not a JSON object; the
// multiplexer then ends the connection.
const frameEncoding = {
  preencode(state, frame) {
    state.end += Buffer.byteLength(JSON.stringify(frame));
  },
  encode(state, frame) {
    const bytes = Buffer.from(JSON.stringify(frame));
    bytes.copy(state.buffer, state.start);
    state.start += bytes.length;
  },
  decode(state) {
    const bytes = state.buffer.subarray(state.start, state.end);
    state.start = state.end;
    if (bytes.length > MAX_FRAME) throw new Error('room: frame too long');
    const frame = JSON.parse(bytes.toString('utf8'));
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.t !== 'string') {
      throw new Error('room: not a frame');
    }
    return frame;
  },
};

// The Protomux of a secret-stream, made by Hypercore's own function so that a core can be attached to the same
// connection (`core.replicate(mux)` attaches that one core only).
export function muxOf(noiseStream) {
  Hypercore.createProtocolStream(noiseStream);
  return noiseStream.userData;
}

// A channel with one message type. `onframe(frame)` gets every valid frame; `send(frame)` writes one.
export function openChannel(mux, { onframe, onopen, onclose }) {
  const channel = mux.createChannel({ protocol: PROTOCOL, onopen, onclose });
  if (channel === null) return null;
  const message = channel.addMessage({ encoding: frameEncoding, onmessage: onframe });
  return { channel, send: (frame) => message.send(frame) };
}

export const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
