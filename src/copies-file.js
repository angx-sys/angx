import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// copies.json (step 15A.2, owner 2026-11-16): the copies a steward's client left in person, a JSON list of
// { base_id, node, date }, nothing more. It is the client's own record that Store.home takes as `copiesLeft`: a slip
// alone is not enough, and a base whose room refused the copy is not in it. Local only: never synced, never announced,
// not in a backup. It is a map of the steward's places, so it belongs to the data at rest of Task 17A. Written whole
// through a temporary file and a rename with mode 0600. A file that cannot be read, or holds anything else, is never
// overwritten: the caller stops with COPIES_UNREADABLE.

export const COPIES_FILE = 'copies.json';
export const COPIES_UNREADABLE = 'Your copies file could not be read. Nothing was changed.';

export class CopiesFileError extends Error {
  constructor() {
    super(COPIES_UNREADABLE);
    this.name = 'CopiesFileError';
    this.code = 'copies-unreadable';
  }
}

const fileOf = (dir) => path.join(dir, COPIES_FILE);
const isBaseId = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isNode = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64;
const wholeEntry = (c) => c !== null && typeof c === 'object' && !Array.isArray(c)
  && Object.keys(c).sort().join() === 'base_id,date,node' && isBaseId(c.base_id) && isNode(c.node) && isDate(c.date);

// The copies kept, oldest first. A missing file is an empty list; anything unreadable throws CopiesFileError.
export function readCopies(dir) {
  const target = fileOf(dir);
  if (!existsSync(target)) return [];
  let list;
  try {
    list = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    throw new CopiesFileError();
  }
  if (!Array.isArray(list) || !list.every(wholeEntry)) throw new CopiesFileError();
  return list;
}

// Starts a new, empty list beside a damaged one (D186, N5): the damaged copies.json is renamed beside itself, to a
// new name with the date (`copies.json.damaged-<date>`, and `-2`, `-3` if that name is taken), nothing is deleted,
// and an empty list is written.
// Refuses, and changes nothing, unless the file is there and cannot be read.
export function startNewList(dir, date) {
  if (!isDate(date)) throw new Error('not a valid date: nothing was changed');
  let readable = true;
  try { readCopies(dir); } catch (e) { if (e instanceof CopiesFileError) readable = false; else throw e; }
  if (readable) throw new Error('the list is not damaged: nothing was changed');
  let aside = `${fileOf(dir)}.damaged-${date}`;
  for (let n = 2; existsSync(aside); n++) aside = `${fileOf(dir)}.damaged-${date}-${n}`;
  renameSync(fileOf(dir), aside);
  const temporary = `${fileOf(dir)}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, '[]', { mode: 0o600, flag: 'wx' });
  renameSync(temporary, fileOf(dir));
}

// Keeps one copy unless the same node at the same base is kept (the first date stays). Resolves { added }.
export function addCopy(dir, { baseId, node, date }) {
  if (!isBaseId(baseId) || !isNode(node) || !isDate(date)) throw new Error('not a valid copy: nothing was stored');
  const held = readCopies(dir);
  if (held.some((c) => c.base_id === baseId && c.node === node)) return { added: false };
  const temporary = `${fileOf(dir)}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify([...held, { base_id: baseId, node, date }]), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, fileOf(dir));
  return { added: true };
}
