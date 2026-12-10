const HEX64 = /^[0-9a-f]{64}$/;

function isTs(ts) {
  if (typeof ts !== 'string') return false;
  const m = ts.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/);
  if (!m) return false;
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const h = parseInt(m[4], 10);
  const mi = parseInt(m[5], 10);
  const s = parseInt(m[6], 10);
  const y = parseInt(m[1], 10);
  if (mo < 1 || mo > 12) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (d < 1 || d > daysInMonth) return false;
  if (h > 23) return false;
  if (mi > 59) return false;
  if (s > 59) return false;
  return true;
}

// A rejected entry: `field` is the field at fault, `rule` is a short fixed word for the rule broken,
// `message` is plain text for a person.
export class SchemaError extends Error {
  constructor({ field, rule, message }) {
    super(message);
    this.name = 'SchemaError';
    this.field = field;
    this.rule = rule;
  }
}

function fail(field, rule, text) {
  return { ok: false, field, rule, message: `${field}: ${text}` };
}

function list(values) {
  return values.join(', ');
}

// A value as shown in a message: text in single quotes, anything else as JSON.
function show(v) {
  if (typeof v === 'string') return `'${v}'`;
  return JSON.stringify(v);
}

// Checks that a field holds one of the allowed values. Returns a failure object, or null.
function checkValues(body, field, allowed) {
  if (body[field] === undefined) return fail(field, 'required', 'is required');
  if (!allowed.includes(body[field])) return fail(field, 'values', `must be one of ${list(allowed)}; received ${show(body[field])}`);
  return null;
}

// Checks one text field. Returns a failure object, or null when the field is fine.
// The messages are the owner's wording (D55, D56): an empty required field is "is required", an empty optional one that is
// present is "cannot be empty", too long is "must be at most N characters, currently X".
function checkText(body, field, max, optional = false) {
  if (body[field] === undefined || body[field] === null) return fail(field, 'required', 'is required');
  if (typeof body[field] !== 'string') return fail(field, 'type', 'must be text');
  const t = body[field].trim().normalize('NFC');
  if (/[\u0000-\u001F\u007F-\u009F]/.test(t)) return fail(field, 'characters', 'must not contain control characters');
  // A lone surrogate (one half of a two-part character) is refused (D93, ENTRY-FORMAT section 2).
  if (!t.isWellFormed()) return fail(field, 'characters', 'must not contain broken characters');
  const len = [...t].length;
  if (len < 1) return fail(field, 'length', optional ? 'cannot be empty' : 'is required');
  if (len > max) return fail(field, 'length', `must be at most ${max} characters, currently ${len}`);
  return null;
}

function checkOptionalText(body, field, max) {
  if (!(field in body)) return null;
  if (body[field] === null) return fail(field, 'null', 'must be left out, not null');
  return checkText(body, field, max, true);
}

// built_from when registering (D63): a web link, a hyper link or a node id, in lowercase. Judged on the text as it will be stored.
// Reading a log does not use this; it keeps the spec's rule (any text of 1 to 256 characters).
function checkBuiltFromShape(body, field = 'built_from') {
  const t = body[field].trim().normalize('NFC');
  if (/^https?:\/\/\S+$/.test(t) || /^hyper:\/\/[0-9a-f]{64}(\/\S*)?$/.test(t) || /^[0-9a-f]{64}$/.test(t)) return null;
  if (t.startsWith('https://') || t.startsWith('http://')) {
    return fail(field, 'format', `a web link must start with https:// or http://, have text after it, and contain no spaces; received ${show(t)}`);
  }
  if (t.startsWith('hyper://')) {
    return fail(field, 'format', `a hyper link must be hyper:// then 64 lowercase hex characters, then an optional /path with no spaces; received ${show(t)}`);
  }
  if (/^[0-9a-fA-F]+$/.test(t)) return fail(field, 'format', `a node id must be 64 lowercase hex characters; received ${show(t)}`);
  return fail(field, 'format', `must be a web link (https:// or http://), a hyper link (hyper://<64 hex>[/path]) or a node id (64 lowercase hex characters); received ${show(t)}`);
}

// Length, empty and null first; the shape only when registering and the field is present.
function checkBuiltFrom(body, registering) {
  const bad = checkOptionalText(body, 'built_from', 256);
  if (bad || !registering || !('built_from' in body)) return bad;
  return checkBuiltFromShape(body);
}

// The node types of each log (ENTRY-FORMAT section 5; D173 adds "tools", and on the commons list "knowledge",
// which D195 (6) renamed from "informational"; D209 removes "other" entirely, from both lists and from the design
// domain, because no node was ever registered with it outside throwaway test folders). The CLI prompt and the
// client's dropdown offer exactly these.
const OP_TYPES = ['food', 'water', 'shelter', 'health', 'energy', 'connectivity', 'tools'];
const COMMONS_TYPES = [
  'food', 'water', 'shelter', 'health', 'energy', 'connectivity', 'tools', 'knowledge',
];
export const NODE_TYPES = Object.freeze({
  operational: Object.freeze([...OP_TYPES]),
  commons: Object.freeze([...COMMONS_TYPES]),
});
const SIGNAL_TYPES = ['operational', 'failure', 'learning', 'retired'];
const POINTER_STANCES = ['worth-seeing', 'taken-back'];
const WITNESS_WORDS = ['real', 'not-real', 'taken-back'];
// D144, D195, ENTRY-FORMAT section 15.2: the receipt group goes with "real" (about a node); the stamp group goes
// with "not-real" and with "real" about a base, which has no receipt; each is all its fields or none, they never
// go together, and neither goes with "taken-back". The slip is no part of a witness entry any more (it stays for
// lines).
const RECEIPT_FIELDS = { receipt_base: 64, receipt_id: 32, receipt_sig: 128, observed_sig: 128 };
const STAMP_FIELDS = { stamp_base: 64, stamp_sig: 128 };
const CURATIONS = ['open', 'consent-required'];
const LOGS = ['operational', 'commons'];

// The node type must be allowed on the given log ('operational' or 'commons'). Returns a failure object, or null.
function checkNodeType(log, nodeType) {
  if (nodeType === undefined) return fail('node_type', 'required', 'is required');
  const allowedTypes = log === 'operational' ? OP_TYPES : COMMONS_TYPES;
  if (!allowedTypes.includes(nodeType)) {
    return fail('node_type', 'values', `${show(nodeType)} is not allowed on ${log === 'operational' ? 'an operational' : 'a commons'} log; allowed: ${list(allowedTypes)}`);
  }
  return null;
}

// The receipt group and the slip group of a witness entry, as format only (the signatures are checked in
// src/witness-proof.js). Returns a failure object, or null.
function checkProofFields(body) {
  const groups = [
    [['real'], RECEIPT_FIELDS, 'the receipt group', 'all four fields'],
    [['real', 'not-real'], STAMP_FIELDS, 'the stamp group', 'both fields'],
  ];
  const hasReceipt = Object.keys(RECEIPT_FIELDS).some((k) => k in body);
  const hasStamp = Object.keys(STAMP_FIELDS).some((k) => k in body);
  if (hasReceipt && hasStamp) return fail('stamp_base', 'group', 'the stamp group never goes with the receipt group');
  for (const [words, fields, label, all] of groups) {
    const keys = Object.keys(fields);
    const present = keys.filter((k) => k in body);
    if (present.length === 0) continue;
    if (!words.includes(body.word)) {
      return fail(present[0], 'group', `${label} only goes with "${words.join('" and "')}"`);
    }
    const missing = keys.find((k) => !(k in body));
    if (missing !== undefined) return fail(missing, 'group', `${label} needs ${all} or none`);
    for (const k of keys) {
      const want = fields[k];
      const v = body[k];
      const ok = want === 'ts' ? isTs(v) : typeof v === 'string' && v.length === want && /^[0-9a-f]+$/.test(v);
      const rule = want === 'ts' ? 'a real date written YYYY-MM-DDTHH:MM:SSZ' : `${want} lowercase hex characters`;
      if (!ok) return fail(k, 'format', `must be ${rule}`);
    }
  }
  return null;
}

// The drive of a design (D144, D178 (2)): `drive` and `drive_version` come together, and `file_hash` (64 lowercase hex,
// BLAKE2b-256 of the version's one file) goes only with them. A reader accepts the pair without the hash (old entries);
// the writer takes all three together or none.
function checkDesignDrive(body, registering) {
  const hasDrive = 'drive' in body;
  const hasVersion = 'drive_version' in body;
  const hasHash = 'file_hash' in body;
  if (!hasDrive && !hasVersion && !hasHash) return null;
  if (hasHash && !(hasDrive && hasVersion)) {
    return fail('file_hash', 'group', 'file_hash goes only with drive and drive_version');
  }
  if (hasDrive !== hasVersion) {
    return fail(hasDrive ? 'drive_version' : 'drive', 'group', 'drive and drive_version go together');
  }
  if (typeof body.drive !== 'string' || !/^hyper:\/\/[0-9a-f]{64}$/.test(body.drive)) {
    return fail('drive', 'format', 'must be hyper:// then 64 lowercase hex characters');
  }
  if (!Number.isSafeInteger(body.drive_version) || body.drive_version < 1) {
    return fail('drive_version', 'format', 'must be a whole number from 1');
  }
  if (hasHash && (typeof body.file_hash !== 'string' || !/^[0-9a-f]{64}$/.test(body.file_hash))) {
    return fail('file_hash', 'format', 'must be 64 lowercase hex characters');
  }
  if (registering && !hasHash) {
    return fail('file_hash', 'group', 'drive, drive_version and file_hash go together');
  }
  return null;
}

// Checks ONE answer of the base identity form on its own, so a person is told at once (step 13.4, finding 13).
// The limits are those of the entry (ENTRY-FORMAT section 14.2): name 64, description 120, location 64,
// contact 64; name and location are required. Returns { ok: true } or a failure object with the rule
// 'required' (an empty or missing required answer), 'too-long' (with `max`), or the rule of the same check the
// entry uses (for example 'characters'). `value` may be undefined for an optional field that was left out.
const BASE_FORM_LIMITS = { name: 64, description: 120, location: 64, contact: 64 };

export function checkBaseField(field, value) {
  if (!Object.hasOwn(BASE_FORM_LIMITS, field)) throw new Error(`Not a base field: ${field}`);
  const required = field === 'name' || field === 'location';
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) {
    return required ? fail(field, 'required', 'is required') : { ok: true };
  }
  const bad = checkText({ [field]: value }, field, BASE_FORM_LIMITS[field], !required);
  if (bad === null) return { ok: true };
  if (bad.rule === 'length') return { ...bad, rule: 'too-long', max: BASE_FORM_LIMITS[field] };
  return bad;
}

const CLIENT_TYPES = ['space', 'mobile'];

// The client type declared in the identity entry. Returns { ok: true } or the same failure object validateBody gives.
export function checkClientType(value) {
  return checkValues({ client_type: value }, 'client_type', CLIENT_TYPES) || { ok: true };
}

// Checks ONE register field on its own, so a person is told about a wrong answer as soon as they give it.
// `known` holds the answers already given (node_type can only be checked once `known.log` is valid).
// Returns { ok: true } or the same failure object validateBody gives.
// An optional field (location since D182, contact, built_from) that is left out (undefined) is fine, as it is in a
// register entry.
export function checkRegisterField(field, value, known = {}) {
  const leftOut = value === undefined && (field === 'location' || field === 'contact' || field === 'built_from');
  const body = leftOut ? {} : { [field]: value };
  let bad = null;
  if (field === 'log') bad = checkValues(body, 'log', LOGS);
  else if (field === 'node_type') {
    if (!LOGS.includes(known.log)) return { ok: true };
    bad = checkNodeType(known.log, value);
  } else if (field === 'description') bad = checkText(body, 'description', 120);
  else if (field === 'location') bad = checkOptionalText(body, 'location', 64);
  else if (field === 'contact') bad = checkOptionalText(body, 'contact', 64);
  else if (field === 'curation') bad = checkValues(body, 'curation', CURATIONS);
  else if (field === 'built_from') bad = checkBuiltFrom(body, true);
  else throw new Error(`Not a register field: ${field}`);
  return bad || { ok: true };
}

// The three conditional signal fields. Each runs only when the field is present. They read body.signal_type (and, for the
// successor, body.node_id), so the full check and checkSignalField share them. Each returns a failure object, or null.
function checkAttachment(body) {
  if (body.signal_type !== 'learning') {
    return fail('attachment', 'not-allowed', `is only allowed on a learning signal; this signal_type is '${body.signal_type}'`);
  }
  const bad = checkText(body, 'attachment', 256, true);
  if (bad) return bad;
  if (!body.attachment.startsWith('hyper://')) return fail('attachment', 'format', 'must start with hyper://');
  return null;
}

// attachment_version and attachment_hash (D122 (d), ENTRY-FORMAT section 12): both or neither, and only with an
// attachment. A link with neither stays valid, so no old entry is refused. Returns a failure object, or null.
function checkAttachmentPair(body) {
  const hasVersion = 'attachment_version' in body;
  const hasHash = 'attachment_hash' in body;
  if (!hasVersion && !hasHash) return null;
  if (!hasVersion) return fail('attachment_version', 'required', 'is required when attachment_hash is given');
  if (!hasHash) return fail('attachment_hash', 'required', 'is required when attachment_version is given');
  if (!('attachment' in body)) return fail('attachment_version', 'not-allowed', 'is only allowed with an attachment');
  const v = body.attachment_version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > Number.MAX_SAFE_INTEGER) {
    return fail('attachment_version', 'format', 'must be a whole number from 1 to 9007199254740991');
  }
  if (typeof body.attachment_hash !== 'string' || !HEX64.test(body.attachment_hash)) {
    return fail('attachment_hash', 'format', 'must be 64 lowercase hex characters');
  }
  return null;
}

function checkResolvedVia(body) {
  if (body.signal_type !== 'learning') {
    return fail('resolved_via', 'not-allowed', `is only allowed on a learning signal; this signal_type is '${body.signal_type}'`);
  }
  if (typeof body.resolved_via !== 'string' || !/^([0-9a-f]{64}):(\d+)$/.test(body.resolved_via)) {
    return fail('resolved_via', 'format', 'must be a 64 lowercase hex node id, a colon, and a number');
  }
  return null;
}

function checkSuccessor(body) {
  if (body.signal_type !== 'retired') {
    return fail('successor_node_id', 'not-allowed', `is only allowed on a retired signal; this signal_type is '${body.signal_type}'`);
  }
  if (typeof body.successor_node_id !== 'string' || !HEX64.test(body.successor_node_id)) {
    return fail('successor_node_id', 'format', 'must be 64 lowercase hex characters');
  }
  if (body.successor_node_id === body.node_id) return fail('successor_node_id', 'self', "must not be the node's own id");
  return null;
}

// Checks ONE signal field on its own, with the same rules and words as the full check (validateBody).
// `known` holds answers already given: signal_type (the three conditional fields depend on it) and node_id (the successor
// must not be the node itself). Without a valid known.signal_type those three are left for later, as node_type is without a
// log; without known.node_id the successor is not compared with the node. An optional field left out (undefined) is fine.
// Returns { ok: true } or the same failure object validateBody gives.
export function checkSignalField(field, value, known = {}) {
  const optional = field === 'attachment' || field === 'resolved_via' || field === 'successor_node_id';
  const body = value === undefined ? {} : { [field]: value };
  let bad = null;
  if (field === 'signal_type') bad = checkValues(body, 'signal_type', SIGNAL_TYPES);
  else if (field === 'message') bad = checkText(body, 'message', 120);
  else if (optional) {
    if (value === undefined || !SIGNAL_TYPES.includes(known.signal_type)) return { ok: true };
    body.signal_type = known.signal_type;
    body.node_id = known.node_id;
    bad = field === 'attachment' ? checkAttachment(body) : field === 'resolved_via' ? checkResolvedVia(body) : checkSuccessor(body);
  } else throw new Error(`Not a signal field: ${field}`);
  return bad || { ok: true };
}

// ---- the entries of a base's two logs and the `home` entry (D165, D166, D167; ENTRY-FORMAT sections 16 to 18) ----
// The messages are W1 to W28 of ~/angx/review/15.3-decisions.md, approved by the owner (D167 (4)). Format only here:
// the signatures are src/line-proof.js, and whether a citation matches a log is the resolver's (Task 16).

const HEX32 = /^[0-9a-f]{32}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const CITATION = /^[0-9a-f]{64}:(0|[1-9][0-9]*):[0-9a-f]{64}$/;
const HEX_BY_LENGTH = { 32: HEX32, 64: HEX64, 128: HEX128 };

// Fields every entry of the kind has, then the fields of each action (ENTRY-FORMAT 16.2 to 16.6, 17.2 to 17.4, 18.1).
const COLLECTION_COMMON = ['base_id', 'action'];
const COLLECTION_ACTIONS = {
  added: ['target_node_id', 'real_1', 'real_2', 'partners_length', 'partners_head', 'steward_sig'],
  removed: ['target_node_id', 'why'],
  retired: ['partners_length', 'partners_head', 'successor_base_id'],
};
const PARTNER_COMMON = ['base_id', 'action'];
const PARTNER_WORD = ['collection_length', 'collection_head'];
const PARTNER_ACTIONS = {
  accepted: ['from_base_id', 'proposer_node_id', 'proposer_home', 'cited_1', 'cited_2', 'own_cited_1', 'own_cited_2',
    'proposer_real', 'proposer_sig',
    'accepter_node_id', 'accepter_home', 'receipt_id', 'receipt_sig', 'observed_sig', 'slip_base', 'slip_session',
    'slip_ts', 'slip_sig',
    'accepter_sig',
    // D213 (1), S9: the second peer of each side (ENTRY-FORMAT 16.3)
    'proposer2_node_id', 'proposer2_home', 'proposer2_slip_session', 'proposer2_slip_ts', 'proposer2_slip_sig',
    'proposer2_sig', 'accepter2_node_id', 'accepter2_home', 'accepter2_slip_session', 'accepter2_slip_ts',
    'accepter2_slip_sig', 'accepter2_sig',
    'ended', 'replaces', ...PARTNER_WORD],
  joined: ['line'],
  withdrawn: ['line', 'by_node_id', 'by_home', 'reason', 'by_sig', ...PARTNER_WORD],
  cut: ['line', 'by_node_id', 'by_home', 'reason', 'evidence_1', 'evidence_2', 'reach', 'by_sig', ...PARTNER_WORD],
};

function checkHex(body, field, length = 64) {
  if (body[field] === undefined) return fail(field, 'required', 'is required');
  if (typeof body[field] !== 'string' || !HEX_BY_LENGTH[length].test(body[field])) {
    return fail(field, 'format', `must be ${length} lowercase hex characters`);
  }
  return null;
}

function checkCitation(body, field, optional = false) {
  if (body[field] === undefined) return optional ? null : fail(field, 'required', 'is required');
  if (typeof body[field] !== 'string' || !CITATION.test(body[field])) {
    return fail(field, 'format',
      'must be a 64 lowercase hex id, a colon, a whole number, a colon, and 64 lowercase hex characters');
  }
  return null;
}

const checkDiffer = (body, field, other) => {
  return body[field] === body[other] ? fail(field, 'same', `must differ from ${other}`) : null;
};

// A length and its head (ENTRY-FORMAT 16.8, 17.4): the head is there exactly when the length is 1 or more.
function checkWord(body, lengthField, headField, lengthRequired) {
  if (body[lengthField] === undefined) {
    if (lengthRequired) return fail(lengthField, 'required', 'is required');
  } else if (!Number.isSafeInteger(body[lengthField]) || body[lengthField] < 0) {
    return fail(lengthField, 'format', 'must be a whole number from 0');
  }
  const many = body[lengthField] >= 1;
  if (many && body[headField] === undefined) {
    return fail(headField, 'required', `is required when ${lengthField} is 1 or more`);
  }
  if (!many && body[headField] !== undefined) {
    return fail(headField, 'not-allowed', `is only allowed when ${lengthField} is 1 or more`);
  }
  return many ? checkHex(body, headField) : null;
}

const firstFailure = (...checks) => checks.find((c) => c !== null) ?? null;

// The fields of an entry of a kind with actions: W1 for a field no action has, W4 or W5 for a wrong action, W7 for a
// field that belongs to exactly one other action. The owner approved no sentence for a field that two or more other
// actions have (for example `line` on a retired entry); it gets W1 and is listed in the review packet of step 15.3.
function checkActionFields(body, noun, common, actions) {
  const owners = (key) => Object.keys(actions).filter((a) => actions[a].includes(key));
  const known = new Set([...common, ...Object.values(actions).flat()]);
  for (const key of Object.keys(body)) {
    if (['type', 'node_id', 'seq', 'prev', 'ts'].includes(key)) continue;
    if (!known.has(key)) return fail(key, 'unknown-field', `is not a known field of ${noun} entry`);
  }
  const bad = checkHex(body, 'base_id') ?? checkValues(body, 'action', Object.keys(actions));
  if (bad) return bad;
  for (const key of Object.keys(body)) {
    if (common.includes(key) || ['type', 'node_id', 'seq', 'prev', 'ts'].includes(key)) continue;
    if (actions[body.action].includes(key)) continue;
    const only = owners(key);
    if (only.length === 1) {
      const article = /^[aeiou]/.test(only[0]) ? 'an' : 'a';
      return fail(key, 'not-allowed',
        `is only allowed on ${article} ${only[0]} entry; this action is '${body.action}'`);
    }
    return fail(key, 'unknown-field', `is not a known field of ${noun} entry`);
  }
  return null;
}

function checkCollection(body) {
  const bad = checkActionFields(body, 'a collection', COLLECTION_COMMON, COLLECTION_ACTIONS);
  if (bad) return bad;
  if (body.action === 'added') {
    return firstFailure(
      checkHex(body, 'target_node_id'), checkDiffer(body, 'target_node_id', 'base_id'),
      checkDiffer(body, 'target_node_id', 'node_id'),
      checkCitation(body, 'real_1'), checkCitation(body, 'real_2'), checkDiffer(body, 'real_2', 'real_1'),
      checkWord(body, 'partners_length', 'partners_head', true),
      'steward_sig' in body ? checkHex(body, 'steward_sig', 128) : null,
    );
  }
  if (body.action === 'removed') {
    return firstFailure(
      checkHex(body, 'target_node_id'), checkDiffer(body, 'target_node_id', 'base_id'),
      checkDiffer(body, 'target_node_id', 'node_id'),
      checkCitation(body, 'why'),
    );
  }
  const word = checkWord(body, 'partners_length', 'partners_head', true);
  if (word) return word;
  if (!('successor_base_id' in body)) return null;
  const hex = checkHex(body, 'successor_base_id');
  if (hex) return hex;
  if (body.successor_base_id === body.base_id) {
    return fail('successor_base_id', 'self', "must not be the base's own id");
  }
  if (body.successor_base_id === body.node_id) {
    return fail('successor_base_id', 'self', "must not be the key of one of the base's own logs");
  }
  return null;
}

function checkPartner(body) {
  const bad = checkActionFields(body, 'a partner', PARTNER_COMMON, PARTNER_ACTIONS);
  if (bad) return bad;
  const by = () => firstFailure(checkHex(body, 'by_node_id'), checkCitation(body, 'by_home'));
  const reason = (required) => (body.reason === undefined && !required ? null : checkText(body, 'reason', 120, true));
  const word = () => checkWord(body, 'collection_length', 'collection_head', false);
  switch (body.action) {
    case 'accepted': {
      const slipTs = isTs(body.slip_ts) ? null : fail('slip_ts', body.slip_ts === undefined ? 'required' : 'format',
        body.slip_ts === undefined ? 'is required' : 'must be a real date written YYYY-MM-DDTHH:MM:SSZ');
      const tsOf = (field) => (isTs(body[field]) ? null : fail(field, body[field] === undefined ? 'required' : 'format',
        body[field] === undefined ? 'is required' : 'must be a real date written YYYY-MM-DDTHH:MM:SSZ'));
      return firstFailure(
        checkHex(body, 'from_base_id'), checkDiffer(body, 'from_base_id', 'base_id'),
        checkHex(body, 'proposer_node_id'), checkCitation(body, 'proposer_home'),
        checkCitation(body, 'cited_1'), checkCitation(body, 'cited_2'), checkDiffer(body, 'cited_2', 'cited_1'),
        checkCitation(body, 'own_cited_1'), checkCitation(body, 'own_cited_2'),
        checkDiffer(body, 'own_cited_2', 'own_cited_1'), checkCitation(body, 'proposer_real'),
        checkHex(body, 'proposer_sig', 128),
        checkHex(body, 'proposer2_node_id'), checkDiffer(body, 'proposer2_node_id', 'proposer_node_id'),
        checkCitation(body, 'proposer2_home'), checkHex(body, 'proposer2_slip_session', 32), tsOf('proposer2_slip_ts'),
        checkHex(body, 'proposer2_slip_sig', 128), checkHex(body, 'proposer2_sig', 128),
        checkHex(body, 'accepter_node_id'), checkDiffer(body, 'accepter_node_id', 'proposer_node_id'),
        checkCitation(body, 'accepter_home'),
        checkHex(body, 'receipt_id', 32), checkHex(body, 'receipt_sig', 128), checkHex(body, 'observed_sig', 128),
        checkHex(body, 'slip_base'),
        body.slip_base === body.from_base_id ? null : fail('slip_base', 'same', 'must be the same as from_base_id'),
        checkHex(body, 'slip_session', 32), slipTs, checkHex(body, 'slip_sig', 128),
        checkHex(body, 'accepter_sig', 128),
        checkHex(body, 'accepter2_node_id'), checkDiffer(body, 'accepter2_node_id', 'accepter_node_id'),
        checkCitation(body, 'accepter2_home'), checkHex(body, 'accepter2_slip_session', 32), tsOf('accepter2_slip_ts'),
        checkHex(body, 'accepter2_slip_sig', 128), checkHex(body, 'accepter2_sig', 128),
        checkCitation(body, 'ended', true), checkCitation(body, 'replaces', true), word(),
      );
    }
    case 'joined':
      return checkCitation(body, 'line');
    case 'withdrawn':
      return firstFailure(checkCitation(body, 'line'), by(), reason(false), checkHex(body, 'by_sig', 128), word());
    default:
      return firstFailure(
        checkCitation(body, 'line'), by(), reason(true), checkCitation(body, 'evidence_1'),
        checkCitation(body, 'evidence_2'),
        checkDiffer(body, 'evidence_2', 'evidence_1'), checkCitation(body, 'reach', true),
        checkHex(body, 'by_sig', 128), word(),
      );
  }
}

// `registering` is true only when an entry is being written (Log.append); reading a log leaves it off (D63).
export function validateBody(body, { registering = false } = {}) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail('body', 'type', 'must be an object');

  const keys = Object.keys(body);
  const common = ['type', 'node_id', 'seq', 'prev', 'ts'];
  for (const k of common) {
    if (!(k in body)) return fail(k, 'required', 'is required');
  }

  if (typeof body.node_id !== 'string' || !HEX64.test(body.node_id)) {
    return fail('node_id', 'format', `must be 64 lowercase hex characters; received ${show(body.node_id)}`);
  }
  if (typeof body.seq !== 'number' || !Number.isInteger(body.seq) || body.seq < 0) {
    return fail('seq', 'format', 'must be a whole number from 0');
  }

  if (body.seq === 0) {
    if (body.prev !== null) return fail('prev', 'chain', 'must be null at seq 0');
  } else {
    if (typeof body.prev !== 'string' || !HEX64.test(body.prev)) return fail('prev', 'chain', 'must be 64 lowercase hex characters after seq 0');
  }

  if (!isTs(body.ts)) {
    return fail('ts', 'format', `must be a real date written YYYY-MM-DDTHH:MM:SSZ; received ${show(body.ts)}`);
  }

  const type = body.type;
  const allowedKeys = new Set(common);

  // Fails on the first key that the entry type does not allow.
  const unknownKey = (kind) => {
    for (const k of keys) if (!allowedKeys.has(k)) return fail(k, 'unknown-field', `is not a known field of ${kind} entry`);
    return null;
  };

  if (type === 'identity') {
    if (body.seq !== 0) return fail('seq', 'position', 'an identity entry must be at seq 0');
    allowedKeys.add('client_type');
    const u = unknownKey('an identity');
    if (u) return u;

    // D160 (4), D184: the client type is optional in the entry; when it is there it must be space or mobile.
    if (!Object.hasOwn(body, 'client_type')) return { ok: true };
    return checkClientType(body.client_type);
  }

  if (type === 'register') {
    if (body.seq !== 0) return fail('seq', 'position', 'a register entry must be at seq 0');
    const regKeys = ['log', 'node_type', 'description', 'location', 'contact', 'curation', 'built_from'];
    for (const k of regKeys) allowedKeys.add(k);
    const u = unknownKey('a register');
    if (u) return u;

    const badLog = checkValues(body, 'log', LOGS);
    if (badLog) return badLog;

    const badNodeType = checkNodeType(body.log, body.node_type);
    if (badNodeType) return badNodeType;

    // Location is optional since D182 (2), like contact: left out, never empty or null.
    const bad = checkText(body, 'description', 120) || checkOptionalText(body, 'location', 64) ||
      checkOptionalText(body, 'contact', 64);
    if (bad) return bad;

    const badCuration = checkValues(body, 'curation', CURATIONS);
    if (badCuration) return badCuration;

    const bad2 = checkBuiltFrom(body, registering);
    if (bad2) return bad2;

    return { ok: true };
  }

  if (type === 'signal') {
    if (body.seq === 0) return fail('seq', 'position', 'a signal entry cannot be at seq 0');
    const sigKeys = ['signal_type', 'message', 'attachment', 'attachment_version', 'attachment_hash',
      'resolved_via', 'successor_node_id', 'resolved_via_hash'];
    for (const k of sigKeys) allowedKeys.add(k);
    const u = unknownKey('a signal');
    if (u) return u;

    const badSignalType = checkValues(body, 'signal_type', SIGNAL_TYPES);
    if (badSignalType) return badSignalType;

    const badMsg = checkText(body, 'message', 120);
    if (badMsg) return badMsg;

    const badAttachment = 'attachment' in body ? checkAttachment(body) : null;
    if (badAttachment) return badAttachment;

    const badPair = checkAttachmentPair(body);
    if (badPair) return badPair;

    const badResolvedVia = 'resolved_via' in body ? checkResolvedVia(body) : null;
    if (badResolvedVia) return badResolvedVia;

    // D165: the hash of the cited block, only with resolved_via; an old entry without it stays valid (section 16.1)
    if ('resolved_via_hash' in body) {
      if (!('resolved_via' in body)) {
        return fail('resolved_via_hash', 'not-allowed', 'is only allowed with resolved_via');
      }
      const badHash = checkHex(body, 'resolved_via_hash');
      if (badHash) return badHash;
    }

    const badSuccessor = 'successor_node_id' in body ? checkSuccessor(body) : null;
    if (badSuccessor) return badSuccessor;

    return { ok: true };
  }

  // A witness entry (D128, ENTRY-FORMAT section 13): one witness's word about another node. No signal_type and no
  // attachment fields: any other key is refused as unknown (D122 (g)).
  if (type === 'witness') {
    if (body.seq === 0) return fail('seq', 'position', 'a witness entry cannot be at seq 0');
    const proofKeys = [...Object.keys(RECEIPT_FIELDS), ...Object.keys(STAMP_FIELDS)];
    for (const k of ['observed_node_id', 'word', 'message', 'signal', 'signal_hash', 'hall_entry', ...proofKeys]) {
      allowedKeys.add(k);
    }
    const u = unknownKey('a witness');
    if (u) return u;

    if (body.observed_node_id === undefined) return fail('observed_node_id', 'required', 'is required');
    if (typeof body.observed_node_id !== 'string' || !HEX64.test(body.observed_node_id)) {
      return fail('observed_node_id', 'format', 'must be 64 lowercase hex characters');
    }
    // A node can never witness itself: the same node id only (D119, D108 (c)).
    if (body.observed_node_id === body.node_id) {
      return fail('observed_node_id', 'self', "must not be the node's own id");
    }

    const badWord = checkValues(body, 'word', WITNESS_WORDS);
    if (badWord) return badWord;

    // A taken-back word may have no message (D144); real and not-real still need one.
    if (!(body.word === 'taken-back' && body.message === undefined)) {
      const badMsg = checkText(body, 'message', 120);
      if (badMsg) return badMsg;
    }

    const badProof = checkProofFields(body);
    if (badProof) return badProof;

    if ('signal' in body) {
      const m = /^([0-9a-f]{64}):([1-9][0-9]*)$/.exec(typeof body.signal === 'string' ? body.signal : '');
      if (m === null || m[1] !== body.observed_node_id) {
        return fail('signal', 'format', 'must be the observed node id, a colon, and a whole number from 1');
      }
    }
    // D165, D166: the hash of the cited signal, and the citation of the `added` entry that places a "not-real"
    // against a hall.
    // Both are optional and for new entries; an old entry without them stays valid (sections 13 and 16.1).
    if ('signal_hash' in body) {
      if (!('signal' in body)) return fail('signal_hash', 'not-allowed', 'is only allowed with signal');
      const badHash = checkHex(body, 'signal_hash');
      if (badHash) return badHash;
    }
    if ('hall_entry' in body) {
      if (body.word !== 'not-real') return fail('hall_entry', 'group', 'only goes with "not-real"');
      const badCite = checkCitation(body, 'hall_entry');
      if (badCite) return badCite;
    }
    return { ok: true };
  }

  // A design entry and a design-version entry (D144, ENTRY-FORMAT section 15.3): the first entry and every later
  // one of a design log. A version repeats the whole set. A reader accepts any source text and a drive; the writer
  // (registering) takes only the three source shapes, and a drive only with all three of drive, drive_version and
  // file_hash (D178 (2)).
  if (type === 'design' || type === 'design-version') {
    if (type === 'design' && body.seq !== 0) return fail('seq', 'position', 'a design entry must be at seq 0');
    if (type === 'design-version' && body.seq === 0) {
      return fail('seq', 'position', 'a design-version entry cannot be at seq 0');
    }
    const designKeys = ['description', 'domain', 'open_to_pointers', 'source', 'drive', 'drive_version', 'file_hash'];
    for (const k of designKeys) allowedKeys.add(k);
    const u = unknownKey(type === 'design' ? 'a design' : 'a design-version');
    if (u) return u;
    const badDescription = checkText(body, 'description', 120);
    if (badDescription) return badDescription;
    const badDomain = checkValues(body, 'domain', COMMONS_TYPES);
    if (badDomain) return badDomain;
    const badOpen = checkValues(body, 'open_to_pointers', ['yes', 'no']);
    if (badOpen) return badOpen;
    if ('source' in body) {
      const badSource = checkOptionalText(body, 'source', 256);
      if (badSource) return badSource;
      if (registering) {
        const badShape = checkBuiltFromShape(body, 'source');
        if (badShape) return badShape;
      }
    }
    return checkDesignDrive(body, registering) ?? { ok: true };
  }

  // A base identity entry (D140, ENTRY-FORMAT section 14.2): the one entry of the log base/identity. The two ids
  // name the base's other two logs; they differ from each other and from the base id. No client_type, no status.
  if (type === 'base') {
    if (body.seq !== 0) return fail('seq', 'position', 'a base entry must be at seq 0');
    for (const k of ['name', 'description', 'location', 'contact', 'collection_node_id', 'partners_node_id']) {
      allowedKeys.add(k);
    }
    const u = unknownKey('a base');
    if (u) return u;

    const bad = checkText(body, 'name', 64) || checkOptionalText(body, 'description', 120) ||
      checkText(body, 'location', 64) || checkOptionalText(body, 'contact', 64);
    if (bad) return bad;

    for (const k of ['collection_node_id', 'partners_node_id']) {
      if (body[k] === undefined) return fail(k, 'required', 'is required');
      if (typeof body[k] !== 'string' || !HEX64.test(body[k])) {
        return fail(k, 'format', 'must be 64 lowercase hex characters');
      }
    }
    if (body.collection_node_id === body.partners_node_id) {
      return fail('partners_node_id', 'same', 'must differ from collection_node_id');
    }
    if (body.collection_node_id === body.node_id || body.partners_node_id === body.node_id) {
      return fail('node_id', 'same', 'must differ from collection_node_id and partners_node_id');
    }
    return { ok: true };
  }

  // The entries of a base's two logs (D165, ENTRY-FORMAT sections 16 to 18). No fixed position: a base log has no
  // first entry.
  if (type === 'collection') return checkCollection(body) ?? { ok: true };
  if (type === 'partner') return checkPartner(body) ?? { ok: true };

  // A home entry (D165 OD2, ENTRY-FORMAT 17.6): the hall a node names once. Never at seq 0.
  if (type === 'home') {
    if (body.seq === 0) return fail('seq', 'position', 'a home entry cannot be at seq 0');
    for (const k of ['hall_base_id', 'hall_entry']) allowedKeys.add(k);
    const u = unknownKey('a home');
    if (u) return u;
    const hex = checkHex(body, 'hall_base_id');
    if (hex) return hex;
    if (body.hall_base_id === body.node_id) return fail('hall_base_id', 'self', "must not be the node's own id");
    return checkCitation(body, 'hall_entry') ?? { ok: true };
  }

  // A pointer (D144, ENTRY-FORMAT section 15.4): a node's word that a design is worth seeing, or that it takes
  // that word back. Never at seq 0; the design id is never the entry's own node id. The writer's refusals (a
  // design it does not hold, one of its own seed, one not open to pointers, a retired node) are not judged
  // here: only the writer knows them.
  if (type === 'pointer') {
    if (body.seq === 0) return fail('seq', 'position', 'a pointer entry cannot be at seq 0');
    for (const k of ['design_id', 'stance', 'message']) allowedKeys.add(k);
    const u = unknownKey('a pointer');
    if (u) return u;

    if (body.design_id === undefined) return fail('design_id', 'required', 'is required');
    if (typeof body.design_id !== 'string' || !HEX64.test(body.design_id)) {
      return fail('design_id', 'format', 'must be 64 lowercase hex characters');
    }
    if (body.design_id === body.node_id) return fail('design_id', 'self', "must not be the node's own id");

    const badStance = checkValues(body, 'stance', POINTER_STANCES);
    if (badStance) return badStance;

    return checkOptionalText(body, 'message', 120) ?? { ok: true };
  }

  return fail('type', 'values', `must be one of identity, register, signal; received ${show(body.type)}`);
}
