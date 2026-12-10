import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';

// The small file two peers of one side pass between them (step 17.3a, D213 (1), S9). The first peer of a proposal saves
// it (`line propose --out`), a second peer of the proposer's base adds their signature (`line cosign`), and the first
// peer sends it (`line propose --send`); the acceptance goes the same way on the receiving side. The file holds only
// what a signed entry holds: public ids, citations and signatures. It is not an entry and is never written to a log,
// and it holds no key and no secret. Whatever it says is checked again by the base's writer (src/partners.js);
// this file only refuses what is not even shaped like one. It reads a file a person hands over, so every field is
// plain text with a fixed name, and a file over MAX_BYTES is refused before it is parsed.

export const MAX_BYTES = 16 * 1024;
const MAX_TEXT = 400;
const HEX64 = /^[0-9a-f]{64}$/;

const FIRST_PROPOSAL = ['cited_1', 'cited_2', 'from_base_id', 'own_cited_1', 'own_cited_2', 'proposer_home',
  'proposer_node_id', 'proposer_real', 'proposer_sig'];
const OPTIONAL_PROPOSAL = ['replaces'];
export const SECOND_PROPOSAL = ['proposer2_home', 'proposer2_node_id', 'proposer2_sig', 'proposer2_slip_session',
  'proposer2_slip_sig', 'proposer2_slip_ts'];
const FIRST_ACCEPTANCE = ['accepter_home', 'accepter_node_id', 'accepter_sig', 'observed_sig', 'receipt_id',
  'receipt_sig', 'slip_base', 'slip_session', 'slip_sig', 'slip_ts'];
export const SECOND_ACCEPTANCE = ['accepter2_home', 'accepter2_node_id', 'accepter2_sig', 'accepter2_slip_session',
  'accepter2_slip_sig', 'accepter2_slip_ts'];

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT;

// `required` all present, `optional` allowed, `group` either all present or none, nothing else, every value plain text
function shapeOk(value, { required, optional = [], group }) {
  if (!isPlain(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional, ...group]);
  if (!keys.every((k) => allowed.has(k) && text(value[k]))) return false;
  if (!required.every((k) => k in value)) return false;
  const have = group.filter((k) => k in value).length;
  return have === 0 || have === group.length;
}

// The file as an object, or null when it is missing, too big, not JSON, or not shaped like one of the two kinds.
export function readLineFile(file) {
  let raw;
  try {
    if (statSync(file).size > MAX_BYTES) return null;
    raw = readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!isPlain(data)) return null;
    const keys = Object.keys(data).sort().join();
    // `to_base_id` is the base where the line will be proposed: the second peer signs over it, at the proposer's base
    if (data.kind === 'proposal' && keys === 'kind,proposal,to_base_id') {
      return HEX64.test(data.to_base_id)
        && shapeOk(data.proposal, { required: FIRST_PROPOSAL, optional: OPTIONAL_PROPOSAL, group: SECOND_PROPOSAL })
        ? data : null;
    }
    if (data.kind === 'acceptance' && keys === 'acceptance,kind,proposal,proposer,to_base_id') {
      const ok = HEX64.test(data.proposer) && HEX64.test(data.to_base_id)
        && shapeOk(data.proposal, { required: FIRST_PROPOSAL, optional: OPTIONAL_PROPOSAL, group: SECOND_PROPOSAL })
        && shapeOk(data.acceptance, { required: FIRST_ACCEPTANCE, group: SECOND_ACCEPTANCE });
      return ok ? data : null;
    }
    return null;
  } catch {
    return null;
  }
}

// Writes the file whole. `replace: false` refuses a file that is already there (the first save never overwrites a
// file); `replace: true` puts the new content in place of the old one in one step. Returns whether it was written.
export function writeLineFile(file, data, { replace }) {
  try {
    if (replace) {
      const temp = `${file}.part`;
      writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'w' });
      renameSync(temp, file);
    } else {
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
    }
    return true;
  } catch {
    return false;
  }
}
