import { mkdirSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// Which data folders have had the privacy notice read (step 17.4d, D224). One small file in the client's own settings
// folder (never in a data folder, which must stay empty before the first identity): { "accepted": [folder, ...] }. A
// file that is missing or cannot be read means "not read yet", so the notice shows again and nothing is lost but a
// click. It holds folder paths only, never a key.
const NAME = 'privacy.json';

export function privacyFilePath(userDataDir) {
  return path.join(userDataDir, NAME);
}

function readList(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data === null || typeof data !== 'object' || !Array.isArray(data.accepted)) return [];
    return data.accepted.filter((f) => typeof f === 'string' && f.length > 0 && !f.includes('\0'));
  } catch {
    return [];
  }
}

export function noticeAccepted(file, folder) {
  return typeof folder === 'string' && readList(file).includes(folder);
}

// Written to a temporary file in the same folder and renamed into place, so a crash cannot leave half a file.
export function acceptNotice(file, folder) {
  if (typeof folder !== 'string' || folder.length === 0 || folder.includes('\0')) {
    throw new Error('acceptNotice needs a folder path');
  }
  const list = readList(file);
  if (!list.includes(folder)) list.push(folder);
  mkdirSync(path.dirname(file), { recursive: true });
  // A failed write leaves at most a small temporary file; nothing is deleted here.
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ accepted: list })}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}
