import { canonicalize } from './log.js';
import { sign, verify } from './crypto.js';
import { checkReceipt } from './witness-proof.js';
import { checkSlip } from './slip.js';

// The signatures inside an entry of a base's logs (step 15.3; D165, D167; ENTRY-FORMAT 16.2 to 16.6 and 17.5). A peer
// signs with its own node key, before the base writes; the label is part of the signed bytes, as in ENTRY-FORMAT
// section 3: label + 0x00 + canonical(body), the body being the entry's own fields and never `seq`, `prev` or `ts`.
// Only the base's own key writes the entry (src/log.js signs that). The declared word (`partners_length`,
// `collection_length` and their heads) and `ended` are written by the base after the peers signed, so they are in no
// signed body. This file shows no trust indicator (D38, Safety 6) and needs nothing but the entry itself: whether a
// citation matches a log is the resolver's (Task 16). The sentences are W21 to W23 of
// ~/angx/review/15.3-decisions.md (D167 (4)).

export const LINE_LABELS = Object.freeze({
  proposal: 'angx/line-proposal/v1',
  proposal2: 'angx/line-proposal-2/v1', // D213 (1), S9: the second peer of the proposer's base countersigns
  accept: 'angx/line-accept/v1',
  accept2: 'angx/line-accept-2/v1', // D213 (1), S9: the second peer of the receiving base countersigns
  withdraw: 'angx/line-withdraw/v1',
  cut: 'angx/line-cut/v1',
  consent: 'angx/steward-consent/v1',
});

// Only the fields a signer signed. An absent optional field is left out, never written as undefined.
const pick = (entry, keys) => Object.fromEntries(keys.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]));

export function proposalBody(e) {
  return {
    type: 'line-proposal', from_base_id: e.from_base_id, to_base_id: e.base_id, proposer_node_id: e.proposer_node_id,
    proposer_home: e.proposer_home, cited_1: e.cited_1, cited_2: e.cited_2,
    own_cited_1: e.own_cited_1, own_cited_2: e.own_cited_2, proposer_real: e.proposer_real,
    // D190: the acceptance of the earlier line this proposal remakes; left out when none,
    // so older proposals still check
    ...pick(e, ['replaces']),
  };
}

export function acceptBody(e) {
  return {
    type: 'line-accept', from_base_id: e.from_base_id, to_base_id: e.base_id, accepter_node_id: e.accepter_node_id,
    accepter_home: e.accepter_home, proposer_node_id: e.proposer_node_id, proposer_sig: e.proposer_sig,
    receipt_id: e.receipt_id,
  };
}

// D213 (1): a second peer countersigns the first peer's finished signature, so it signs that signature too.
export function proposal2Body(e) {
  return {
    type: 'line-proposal-2', from_base_id: e.from_base_id, to_base_id: e.base_id, proposer_node_id: e.proposer_node_id,
    proposer_sig: e.proposer_sig, proposer2_node_id: e.proposer2_node_id, proposer2_home: e.proposer2_home,
    proposer2_slip_session: e.proposer2_slip_session,
  };
}

export function accept2Body(e) {
  return {
    type: 'line-accept-2', from_base_id: e.from_base_id, to_base_id: e.base_id, accepter_node_id: e.accepter_node_id,
    accepter_sig: e.accepter_sig, accepter2_node_id: e.accepter2_node_id, accepter2_home: e.accepter2_home,
    accepter2_slip_session: e.accepter2_slip_session,
  };
}

export const withdrawBody = (e) => ({ type: 'line-withdraw', ...pick(e, ['line', 'by_node_id', 'by_home', 'reason']) });

// `reach` is the cutter's own choice (D167), so it is signed with the rest when present.
export const cutBody = (e) => ({
  type: 'line-cut', ...pick(e, ['line', 'by_node_id', 'by_home', 'reason', 'evidence_1', 'evidence_2', 'reach']),
});

export const consentBody = (e) => ({
  type: 'steward-consent', base_id: e.base_id, target_node_id: e.target_node_id, real_1: e.real_1, real_2: e.real_2,
});

function messageHex(label, body) {
  return Buffer.concat([Buffer.from(label), Buffer.from([0]), Buffer.from(canonicalize(body))]).toString('hex');
}

// `seedHex` is the 32-byte signing seed of the signer (64 hex), as in crypto.js.
export function signLine(seedHex, label, body) {
  return sign(seedHex, messageHex(label, body));
}

// True only when the signature verifies; a body that cannot be written canonically (a missing field) is false. Never
// throws.
function lineSigOk(publicKeyHex, label, body, sigHex) {
  try {
    return verify(publicKeyHex, messageHex(label, body), sigHex);
  } catch {
    return false;
  }
}

const OK = Object.freeze({ ok: true });
const bad = (field, text) => ({ ok: false, field, rule: 'proof', message: `${field}: ${text}` });
const badSig = (field) => bad(field, 'the signature does not check');

function receiptOk(e) {
  return checkReceipt({
    base_id: e.base_id, id: e.receipt_id, witness: e.accepter_node_id, observed: e.proposer_node_id,
    sig: e.receipt_sig, observed_sig: e.observed_sig,
  });
}

function slipOk(e) {
  return checkSlip({
    body: { type: 'slip', base_id: e.slip_base, node_id: e.accepter_node_id, session: e.slip_session, ts: e.slip_ts },
    sig: e.slip_sig,
  }, e.slip_base);
}

// the slip of a second peer: from the proposer's base for the second proposer, from this base for the second accepter
const secondSlipOk = (base, node, session, ts, sig) => checkSlip({
  body: { type: 'slip', base_id: base, node_id: node, session, ts }, sig,
}, base);

// The checks of one entry. An entry of any other kind, and an entry with nothing to check, passes (the format is the
// schema's).
// In an acceptance: the proposer's signature, the receipt, the slip, the accepter's signature, in that order.
// A second peer checks the first signature before he signs over it (part 6 review A19). `proposal` and
// `acceptance` are the parts of a line file, as the first peers made them; `toBase` is the receiving base. An
// acceptance is checked together with the proposal it rests on, so one that does not belong to it does not check.
export function proposalSignatureOk(proposal, toBase) {
  return lineSigOk(proposal.proposer_node_id, LINE_LABELS.proposal, proposalBody({ ...proposal, base_id: toBase }),
    proposal.proposer_sig);
}

export function acceptanceSignatureOk(acceptance, proposal, toBase) {
  if (!proposalSignatureOk(proposal, toBase)) return false;
  const body = acceptBody({
    ...acceptance, from_base_id: proposal.from_base_id, base_id: toBase, proposer_node_id: proposal.proposer_node_id,
    proposer_sig: proposal.proposer_sig,
  });
  return lineSigOk(acceptance.accepter_node_id, LINE_LABELS.accept, body, acceptance.accepter_sig);
}

export function checkLineProofs(body) {
  if (body === null || typeof body !== 'object') return OK;
  if (body.type === 'collection') {
    if (body.action !== 'added' || body.steward_sig === undefined) return OK;
    const good = lineSigOk(body.target_node_id, LINE_LABELS.consent, consentBody(body), body.steward_sig);
    return good ? OK : badSig('steward_sig');
  }
  if (body.type !== 'partner') return OK;
  switch (body.action) {
    case 'accepted':
      if (!lineSigOk(body.proposer_node_id, LINE_LABELS.proposal, proposalBody(body), body.proposer_sig)) {
        return badSig('proposer_sig');
      }
      if (!receiptOk(body)) return bad('receipt_sig', 'the receipt does not check');
      if (!slipOk(body)) return bad('slip_sig', 'the slip does not check');
      if (!lineSigOk(body.accepter_node_id, LINE_LABELS.accept, acceptBody(body), body.accepter_sig)) {
        return badSig('accepter_sig');
      }
      // D213 (1): the first peers' proofs come first, then the second peers' (proposal side, then acceptance side)
      if (!lineSigOk(body.proposer2_node_id, LINE_LABELS.proposal2, proposal2Body(body), body.proposer2_sig)) {
        return badSig('proposer2_sig');
      }
      if (!secondSlipOk(body.from_base_id, body.proposer2_node_id, body.proposer2_slip_session, body.proposer2_slip_ts,
        body.proposer2_slip_sig)) return bad('proposer2_slip_sig', 'the slip does not check');
      if (!lineSigOk(body.accepter2_node_id, LINE_LABELS.accept2, accept2Body(body), body.accepter2_sig)) {
        return badSig('accepter2_sig');
      }
      return secondSlipOk(body.base_id, body.accepter2_node_id, body.accepter2_slip_session, body.accepter2_slip_ts,
        body.accepter2_slip_sig) ? OK : bad('accepter2_slip_sig', 'the slip does not check');
    case 'withdrawn':
      return lineSigOk(body.by_node_id, LINE_LABELS.withdraw, withdrawBody(body), body.by_sig) ? OK : badSig('by_sig');
    case 'cut':
      return lineSigOk(body.by_node_id, LINE_LABELS.cut, cutBody(body), body.by_sig) ? OK : badSig('by_sig');
    default:
      return OK;
  }
}
