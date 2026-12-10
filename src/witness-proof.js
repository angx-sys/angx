import { canonicalize } from './log.js';
import { sign, verify } from './crypto.js';
import { checkStamp, entryFingerprint, STAMP_KEYS } from './stamp.js';

// The proofs inside a witness entry (step 14.2; D144, ENTRY-FORMAT section 15.1 and 15.2). A receipt is a block that is
// not a log entry: a body of five fields, signed twice over the same bytes "angx/receipt/v1" + 0x00 + canonical(body),
// once by the base (base/identity) and once by the observed node. A "real" carries it as four flat fields; a "not
// real" (and a word about a base) carries the base's stamp (src/stamp.js, D195) as two flat fields. Nothing here
// shows a trust indicator (D38, Safety 6).

export const RECEIPT_PREFIX = 'angx/receipt/v1';

// The approved sentences of step 14.2 (D144, owner 2026-11-08), used by the writer (src/store.js), the room client
// (src/checkin.js) and the witness act (src/witness-act.js). The CLI adds "Error: ".
export const SENTENCES = {
  guard: 'Another of your nodes already witnessed this node. Use that node. Nothing was written.',
  ownNotReal: 'This node is yours. You cannot say "not real" about your own work. Nothing was written.',
  ownReal: 'This node is yours. You cannot say "real" about your own work. Nothing was written.',
  // S16, S17a, S17b (D195, owner 2026-11-21): a word that needs the stamp of a base the writer is checked in at
  noStamp: 'A "not real" needs you checked in at a base whose hall holds this node. Nothing was written.',
  noStampNotRealBase: 'A "not real" about a base needs you checked in at that base. Nothing was written.',
  noStampRealBase: 'A "real" about a base needs you checked in at that base. Nothing was written.',
  noReceipt: 'A "real" needs a receipt from the base. You get one when both nodes are checked in together. '
    + 'Nothing was written.',
  copyAfterEntry: "Your signal is written, but no copy of your node's log was left. "
    + 'To leave one, check in at that base and answer yes.',
  design: 'This is a design. A design cannot be witnessed. Nothing was written.',
  nothingToTakeBack: 'You have no "real" or "not real" about this node to take back. Nothing was written.',
};

export const RECEIPT_KEYS = ['receipt_base', 'receipt_id', 'receipt_sig', 'observed_sig'];
export { STAMP_KEYS };

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const BODY_KEYS = ['base_id', 'id', 'observed', 'type', 'witness'];

export function receiptBody({ baseId, id, witness, observed }) {
  return { type: 'receipt', base_id: baseId, id, witness, observed };
}

// True for exactly the five-field body with the right formats.
export function receiptBodyOk(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body).sort();
  if (keys.length !== BODY_KEYS.length || !keys.every((k, i) => k === BODY_KEYS[i])) return false;
  return body.type === 'receipt' && HEX64.test(body.base_id) && HEX32.test(body.id)
    && HEX64.test(body.witness) && HEX64.test(body.observed);
}

export function receiptMessageHex(body) {
  const parts = [Buffer.from(RECEIPT_PREFIX), Buffer.from([0]), Buffer.from(canonicalize(body))];
  return Buffer.concat(parts).toString('hex');
}

// `seedHex` is the 32-byte signing seed of the signer (64 hex), as in crypto.js.
export function signReceipt(seedHex, body) {
  return sign(seedHex, receiptMessageHex(body));
}

// True only when both signatures verify over the body made of these parts. Never throws.
export function checkReceipt(receipt) {
  try {
    if (receipt === null || typeof receipt !== 'object') return false;
    const body = receiptBody({
      baseId: receipt.base_id, id: receipt.id, witness: receipt.witness, observed: receipt.observed,
    });
    if (!receiptBodyOk(body)) return false;
    const message = receiptMessageHex(body);
    return verify(body.base_id, message, receipt.sig) && verify(body.observed, message, receipt.observed_sig);
  } catch {
    return false;
  }
}

// The four flat fields of the receipt group of an entry (section 15.2).
export function receiptFields(receipt) {
  return {
    receipt_base: receipt.base_id, receipt_id: receipt.id, receipt_sig: receipt.sig, observed_sig: receipt.observed_sig,
  };
}

// The four flat fields of a slip, as the slip group of a line entry carries them (the slip stays for lines, D195).
export function slipFields(slip) {
  return {
    slip_base: slip.body.base_id, slip_session: slip.body.session, slip_ts: slip.body.ts, slip_sig: slip.sig,
  };
}

const bad = (field, text) => ({ ok: false, field, rule: 'proof', message: `${field}: ${text}` });

// The signature checks of a witness entry (section 15.2): the receipt group is rebuilt from the entry (the witness is
// the entry's own node, the observed node is the entry's observed id) and both signatures must verify; the stamp
// group is rebuilt with the entry's own node and the fingerprint of the entry and must verify under the stamp's
// base. An entry with neither group passes (every old entry). The format of the fields is checked by the
// schema, not here.
export function checkWitnessProofs(body) {
  if (body?.type !== 'witness') return { ok: true };
  if (body.receipt_base !== undefined) {
    const ok = checkReceipt({
      base_id: body.receipt_base, id: body.receipt_id, witness: body.node_id, observed: body.observed_node_id,
      sig: body.receipt_sig, observed_sig: body.observed_sig,
    });
    if (!ok) return bad('receipt_sig', 'the receipt does not check');
  }
  if (body.stamp_base !== undefined) {
    // the stamp is rebuilt with the entry's own node as the node the base checked, and the fingerprint of the
    // entry as it is without the stamp group; it must verify under the stamp's base
    const stamp = {
      body: { type: 'stamp', base_id: body.stamp_base, node_id: body.node_id, fp: entryFingerprint(body) },
      sig: body.stamp_sig,
    };
    if (!checkStamp(stamp, { baseId: body.stamp_base, nodeId: body.node_id, fingerprint: stamp.body.fp })) {
      return bad('stamp_sig', 'the stamp does not check');
    }
  }
  return { ok: true };
}
