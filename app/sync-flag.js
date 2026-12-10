import { mkdirSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// Which data folders have sync paused (step 17.4e, D226, owner decision 4 A). One small file in the client's own
// settings folder (never in a data folder, which must stay empty before the first identity):
// { "paused": [folder, ...] }. A file that is missing or cannot be read means "not paused", so sync starts, which
// is what the privacy notice described. It holds folder paths only, never a key. A start that failed is never
// written here.
const NAME = 'sync.json';

export function syncFilePath(userDataDir) {
  return path.join(userDataDir, NAME);
}

const isFolderPath = (f) => typeof f === 'string' && f.length > 0 && !f.includes('\0');

function readList(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data === null || typeof data !== 'object' || !Array.isArray(data.paused)) return [];
    return data.paused.filter(isFolderPath);
  } catch {
    return [];
  }
}

export function isPaused(file, folder) {
  return isFolderPath(folder) && readList(file).includes(folder);
}

// Written to a temporary file in the same folder and renamed into place, so a crash cannot leave half a file.
export function setPaused(file, folder, paused) {
  if (!isFolderPath(folder)) throw new Error('setPaused needs a folder path');
  const list = readList(file).filter((f) => f !== folder);
  if (paused) list.push(folder);
  mkdirSync(path.dirname(file), { recursive: true });
  // A failed write leaves at most a small temporary file; nothing is deleted here.
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ paused: list })}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}
