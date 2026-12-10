import { mkdirSync, writeFileSync, renameSync, unlinkSync, readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// The app's one remembered setting: the data folder path (D37). Never the seed.

const DAMAGED = 'settings.json could not be read; choose the folder again';
const defaultFs = { mkdirSync, writeFileSync, renameSync, unlinkSync };

export function settingsFilePath(userDataDir) {
  return path.join(userDataDir, 'settings.json');
}

function isUsablePath(value) {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
}

// { folder, problem }: folder is the saved path or null; problem is a plain message when the file exists but cannot be used (D42).
export function readFolder(settingsFile) {
  let text;
  try {
    text = readFileSync(settingsFile, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { folder: null, problem: null };
    return { folder: null, problem: DAMAGED };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { folder: null, problem: DAMAGED };
  }
  const exactlyOneField = data !== null && Object.keys(data).length === 1;
  if (!exactlyOneField || !isUsablePath(data.data_folder)) return { folder: null, problem: DAMAGED };
  return { folder: data.data_folder, problem: null };
}

// Writes to a temporary file in the same folder, then renames it into place, so a crash or a full disk
// can never leave half a settings file. The `fs` argument lets a test make a step fail.
export function saveFolder(settingsFile, folder, fs = defaultFs) {
  if (!isUsablePath(folder)) throw new Error('saveFolder needs an absolute folder path');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const temp = `${settingsFile}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ data_folder: folder })}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, settingsFile);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch { /* the temp file was never created */ }
    throw e;
  }
}

// D41: 'ok' if the path is an existing folder; otherwise 'missing' (a file at the path counts too). Creates nothing.
export function folderStatus(folder) {
  try {
    return statSync(folder).isDirectory() ? 'ok' : 'missing';
  } catch {
    return 'missing';
  }
}
