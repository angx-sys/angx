import { canonicalize } from './log.js';
import { sign, verify } from './crypto.js';

// The slip (ENTRY-FORMAT section 14.3, D138 (2)): what a base gives a person at every check-in, "this node was
// connected to me". One block {body, sig}, signed by the base/identity key over "angx/slip/v1" + 0x00 +
// canonical(body).
// It is not a log entry. Anyone can check it with the Base ID alone.

export const SLIP_PREFIX = 'angx/slip/v1';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const KEYS = ['base_id', 'node_id', 'session', 'ts', 'type'];

function messageHex(body) {
  return Buffer.concat([Buffer.from(SLIP_PREFIX), Buffer.from([0]), Buffer.from(canonicalize(body))]).toString('hex');
}

// The form the base writes (room.js nowTs): YYYY-MM-DDTHH:MM:SSZ, seconds, a capital Z, a date that exists. Nothing
// else is accepted, so no control character, space or fraction can ride in the signed text (step 13.6, finding B).
function tsOk(ts) {
  if (typeof ts !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(ts)) return false;
  const date = new Date(ts);
  return !Number.isNaN(date.getTime()) && date.toISOString() === ts.replace('Z', '.000Z');
}

function shapeOk(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== KEYS.length || !keys.every((k, i) => k === KEYS[i])) return false;
  return body.type === 'slip' && HEX64.test(body.base_id) && HEX64.test(body.node_id)
    && HEX32.test(body.session) && tsOk(body.ts);
}

// `baseSecret` is the 64-byte secret key (128 hex) of base/identity; its first 32 bytes are the signing seed.
export function makeSlip({ baseSecret, baseId, nodeId, session, ts }) {
  const body = { type: 'slip', base_id: baseId, node_id: nodeId, session, ts };
  if (!shapeOk(body)) throw new Error('slip: base id, node id and session must be lowercase hex of the right length');
  return { body, sig: sign(baseSecret.slice(0, 64), messageHex(body)) };
}

// True only for a well-formed slip signed by `baseId`. Never throws.
export function checkSlip(slip, baseId) {
  try {
    if (slip === null || typeof slip !== 'object' || Array.isArray(slip)) return false;
    const keys = Object.keys(slip).sort();
    if (keys.length !== 2 || keys[0] !== 'body' || keys[1] !== 'sig') return false;
    if (!shapeOk(slip.body) || slip.body.base_id !== baseId) return false;
    return verify(baseId, messageHex(slip.body), slip.sig);
  } catch {
    return false;
  }
}
