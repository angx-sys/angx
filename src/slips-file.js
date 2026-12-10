import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkSlip } from './slip.js';

// slips.json (ENTRY-FORMAT 14.3, D150 (3)): the slips a person's client holds, a JSON list of slip blocks
// {body, sig}. Local only: never synced, never announced, not in a backup. No expiry and no cap. It is written whole
// through a temporary file and a rename with mode 0600. A file that cannot be read, or that is not a list of valid
// slips, is never overwritten: the caller stops with the A14 sentence.

export const SLIPS_FILE = 'slips.json';
export const SLIPS_UNREADABLE = 'Your slips file could not be read. Nothing was changed.';

export class SlipsFileError extends Error {
  constructor() {
    super(SLIPS_UNREADABLE);
    this.name = 'SlipsFileError';
    this.code = 'slips-unreadable';
  }
}

const fileOf = (dir) => path.join(dir, SLIPS_FILE);

// The held slips, oldest first. A missing file is an empty list; anything unreadable throws SlipsFileError.
export function readSlips(dir) {
  const target = fileOf(dir);
  if (!existsSync(target)) return [];
  let list;
  try {
    list = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    throw new SlipsFileError();
  }
  if (!Array.isArray(list) || !list.every((s) => checkSlip(s, s?.body?.base_id))) throw new SlipsFileError();
  return list;
}

// Stores a slip unless one with the same base_id and session is held. Resolves { added }.
export function addSlip(dir, slip) {
  if (!checkSlip(slip, slip?.body?.base_id)) throw new Error('not a valid slip: nothing was stored');
  const held = readSlips(dir);
  const same = (s) => s.body.base_id === slip.body.base_id && s.body.session === slip.body.session;
  if (held.some(same)) return { added: false };
  writeWhole(dir, [...held, slip]);
  return { added: true };
}

// The whole list, through a fresh temporary file and a rename, mode 0600.
function writeWhole(dir, list) {
  // Fresh every time (14A.6b, L1): a new random name, and 'wx' refuses a file or link that is already there.
  const temporary = `${fileOf(dir)}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, JSON.stringify(list), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, fileOf(dir));
}

// Forgets the slips of one base (baseId, 64 lowercase hex) or, with none given, every slip (step 14A.6, D155).
// A slip already inside a "not real" stays in that entry: only this file changes. Nothing is written when
// nothing is forgotten.
// A file that cannot be read throws SlipsFileError and is not touched. Resolves { forgotten: <how many> }.
export function forgetSlips(dir, { baseId = null } = {}) {
  const held = readSlips(dir);
  const kept = baseId === null ? [] : held.filter((s) => s.body.base_id !== baseId);
  const forgotten = held.length - kept.length;
  if (forgotten > 0) writeWhole(dir, kept);
  return { forgotten };
}
