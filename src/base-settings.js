import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// base-settings.json (step 15A.2, D185 S4): the base's local settings, in the base's own folder, mode 0600, never
// synced and never part of a log. Two things: `online`, whether the base goes online by itself every time its room
// opens (null: never asked), and `bootstrap`, the host:port list it goes online through. A file that cannot be read is
// treated as never asked: the question is asked again and the file is replaced whole. Written through a fresh temporary
// file and a rename.

export const BASE_SETTINGS_FILE = 'base-settings.json';
const file = (dir) => path.join(dir, BASE_SETTINGS_FILE);

export function readBaseSettings(dir) {
  try {
    const parsed = JSON.parse(readFileSync(file(dir), 'utf8'));
    const ok = parsed !== null && typeof parsed === 'object' && typeof parsed.online === 'boolean'
      && Array.isArray(parsed.bootstrap) && parsed.bootstrap.every((b) => typeof b === 'string');
    if (ok) return { online: parsed.online, bootstrap: parsed.bootstrap };
  } catch { /* missing or damaged: never asked */ }
  return { online: null, bootstrap: [] };
}

// Keeps `online` and the bootstrap list (the list given now, else the one kept).
export function writeBaseSettings(dir, { online, bootstrap }) {
  if (typeof online !== 'boolean' || !Array.isArray(bootstrap)) {
    throw new Error('base settings: online must be yes or no');
  }
  const temporary = `${file(dir)}.${randomBytes(6).toString('hex')}.tmp`;
  const text = `${JSON.stringify({ online, bootstrap: [...new Set(bootstrap)] }, null, 2)}\n`;
  writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file(dir));
}
