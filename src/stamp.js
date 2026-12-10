import { canonicalize } from './log.js';
import { sign, verify, blake2b256 } from './crypto.js';

// The stamp (ENTRY-FORMAT section 15.2 as step B writes it, D195 (1)): what a base signs, while a node is
// connected to it, over the fingerprint of an entry the node is about to write. One block {body, sig}, signed by
// the base/identity key over "angx/stamp/v1" + 0x00 + canonical(body), where body is
// { type: 'stamp', base_id, node_id, fp }. `node_id` is the node key the base checked on that connection; `fp` is
// the fingerprint of the entry (below). The prefix is its own, so no other signature of the base (a slip, a
// receipt, a line) can be used as a stamp. The base signs without reading the entry. It is not a log entry;
// inside an entry it is the two fields `stamp_base` and `stamp_sig`.

export const STAMP_PREFIX = 'angx/stamp/v1';
export const STAMP_KEYS = ['stamp_base', 'stamp_sig'];

const HEX64 = /^[0-9a-f]{64}$/;
const KEYS = ['base_id', 'fp', 'node_id', 'type'];

function messageHex(body) {
  return Buffer.concat([Buffer.from(STAMP_PREFIX), Buffer.from([0]), Buffer.from(canonicalize(body))]).toString('hex');
}

function shapeOk(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== KEYS.length || !keys.every((k, i) => k === KEYS[i])) return false;
  return body.type === 'stamp' && HEX64.test(body.base_id) && HEX64.test(body.node_id) && HEX64.test(body.fp);
}

// The fingerprint of an entry: BLAKE2b-256 of the canonical body without the stamp group, so it covers every
// other field, the hall-entry citation included, the number, the previous hash and the time.
export function entryFingerprint(body) {
  const rest = Object.fromEntries(Object.entries(body).filter(([key]) => !STAMP_KEYS.includes(key)));
  return blake2b256(Buffer.from(canonicalize(rest), 'utf8').toString('hex'));
}

// `baseSecret` is the 64-byte secret key (128 hex) of base/identity; its first 32 bytes are the signing seed.
export function makeStamp({ baseSecret, baseId, nodeId, fingerprint }) {
  const body = { type: 'stamp', base_id: baseId, node_id: nodeId, fp: fingerprint };
  if (!shapeOk(body)) throw new Error('stamp: ids and fingerprint must be lowercase hex of the right length');
  return { body, sig: sign(baseSecret.slice(0, 64), messageHex(body)) };
}

// True only for a well-formed stamp signed by `baseId` for exactly this node and this fingerprint. Never throws.
export function checkStamp(stamp, { baseId, nodeId, fingerprint }) {
  try {
    if (stamp === null || typeof stamp !== 'object' || Array.isArray(stamp)) return false;
    const keys = Object.keys(stamp).sort();
    if (keys.length !== 2 || keys[0] !== 'body' || keys[1] !== 'sig') return false;
    const { body } = stamp;
    if (!shapeOk(body) || body.base_id !== baseId || body.node_id !== nodeId || body.fp !== fingerprint) return false;
    return verify(baseId, messageHex(body), stamp.sig);
  } catch {
    return false;
  }
}

// The two flat fields of the stamp group of an entry.
export function stampFields(stamp) {
  return { stamp_base: stamp.body.base_id, stamp_sig: stamp.sig };
}
