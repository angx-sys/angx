import { logsToLeave } from './checkin.js';
import { stampFields } from './stamp.js';
import { SENTENCES, receiptFields } from './witness-proof.js';

// The witness act (step 14.2; D144, ENTRY-FORMAT section 15.2, D132 A4; step B, D195). One function does, in
// this order: every refusal that needs only this folder; the receipt from the base (for a "real" about a node) or
// the stamp of the base (for a "not real", and for a word about a base); the entry; and leaving the witness's own
// node log in the room of that base over the same connection. A refusal before the entry writes nothing. If the
// copy fails after the entry is written, the entry stays and the result says so with sentence 13. "taken-back" is
// local: no base is asked and no copy is left.
//
// `store` is a Store, `name` one of its nodes, `fields` the entry fields without any proof (observed_node_id,
// word, message, optional signal), `connection` what checkIn resolved with: a "not real" and a word about a base
// are made while the witness is connected to a base, and the base stamps them over the fingerprint of the entry
// (D195 (1); a slip held from an earlier visit is no longer enough). Resolves with { name, seq, copy }, where
// `copy` is null, { ok: true, left, evidence } or { ok: false, message }.

async function leaveOwnLog(store, name, connection) {
  let logs = null;
  try {
    logs = await logsToLeave(store, name);
    const done = await connection.leaveCopy(logs);
    return { ok: true, ...done };
  } catch {
    return { ok: false, message: SENTENCES.copyAfterEntry };
  } finally {
    if (logs) await logs.close();
  }
}

// Step 14A.3: `receipt` is an optional receipt the caller already got from `connection.requestReceipt` on this same
// connection (the CLI asks for it before the steward is asked to post); it only saves asking the base again. A "real"
// is written at the meeting and a receipt has no date (D145), so a "real" still needs the open connection. The entry is
// still checked in full by the writer (both signatures).
// Step B: `stampTs` is the time the caller used in `store.witnessStampFingerprint` for the fingerprint it gave
// `checkIn` as `stampFor`; the entry is written with that time, which the stamp covers.
// Step 15A.3a (OWNER DECISION 12): `leaveCopy` false posts the entry and leaves no copy (copy: null).
// The CLI sends false only for a "not real" whose steward answered no to the copy question; the
// default is the old behaviour.
export async function witnessAct({ store, name, connection, fields, receipt, leaveCopy = true, stampTs }) {
  await store.checkWitnessProven(name, fields, { proofLater: true });
  const word = fields.word;

  if (word === 'taken-back') {
    const { seq } = await store.witnessProven(name, fields);
    return { name, seq, copy: null };
  }

  const baseId = connection?.slip?.body?.base_id;
  const aboutBase = baseId !== undefined && fields.observed_node_id === baseId;
  if (!connection) throw new Error(word === 'real' ? SENTENCES.noReceipt : SENTENCES.noStamp);

  let proof;
  let ts;
  if (word === 'real' && !aboutBase) {
    proof = receiptFields(receipt ?? await connection.requestReceipt(fields.observed_node_id));
  } else {
    // S16, S17a, S17b: a base that will not stamp makes the act write nothing
    const refused = word === 'real' ? SENTENCES.noStampRealBase
      : (aboutBase ? SENTENCES.noStampNotRealBase : SENTENCES.noStamp);
    // The one stamp request of the check-in was the first frame after the slip, made for the fingerprint of this very
    // entry (`stampTs` is the time it was computed with); a stamp for anything else, or none, is no proof.
    if (stampTs === undefined) throw new Error(refused);
    const { fingerprint } = await store.witnessStampFingerprint(name, fields, { ts: stampTs });
    if (connection.stampFingerprint !== fingerprint) throw new Error(refused);
    const stamp = await connection.stampResult();
    if (stamp === null) throw new Error(refused);
    ts = stampTs;
    proof = stampFields(stamp);
  }

  const { seq } = await store.witnessProven(name, { ...fields, ...proof }, ts === undefined ? undefined : { ts });

  // A4: the witness's own log is left at the base that gave the receipt or the stamp, over the connection open now.
  if (leaveCopy === false) return { name, seq, copy: null };
  const copy = await leaveOwnLog(store, name, connection);
  return { name, seq, copy };
}
