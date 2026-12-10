import { realpathSync } from 'node:fs';
import path from 'node:path';
import { TransferError, backupFileName } from '../src/transfer.js';

// The plain wording of export and import for the window (D66 APP WORDING, D67), and the small helpers the two requests use.
// The core keeps its own sentences, which the CLI shows; the app words an error itself from its code and log name. No
// sentence made here holds a path, a key or a log name (D50).

const IMPORT_FALLBACK = 'the file could not be imported.';

// The reason after "Refused: <file name>:" for an error thrown while importing one file. `description` is the stored node's
// description, or null when it cannot be read. Anything that is not a coded core error gets the fallback and none of its text.
export function reasonForImport(error, description) {
  if (!(error instanceof TransferError)) return IMPORT_FALLBACK;
  const node = typeof description === 'string' && description !== '' ? description : null;
  switch (error.code) {
    case 'gap':
      try {
        return `it needs ${backupFileName(error.log)}, which is not in your data folder or in this backup.`;
      } catch {
        return IMPORT_FALLBACK;
      }
    case 'identity-damaged':
      return 'your identity failed its check.';
    case 'stored-damaged':
      return node === null
        ? 'a node in your data folder failed its check, so this file cannot be compared with it.'
        : `the node "${node}" in your data folder failed its check, so this file cannot be compared with it.`;
    case 'conflict':
      if (error.log === 'identity') return 'it does not match the identity in your data folder.';
      return node === null
        ? 'it does not match what your data folder already holds.'
        : `it does not match what your data folder already holds for the node "${node}".`;
    case 'failed-verification':
      return 'the file failed its check.';
    case 'other-seed':
      return 'this file belongs to a different identity.';
    case 'not-an-export':
      return 'this is not an angx backup file, or it is damaged.';
    default:
      return IMPORT_FALLBACK;
  }
}

// Of the core's reason for a log it could not export, keep the two plain words only; the rest can hold a path.
export function reasonForNotSaved(text) {
  return String(text).startsWith('could not be read') ? 'could not be read' : 'failed its check';
}

// The order a backup folder is imported in: identity first, then op-<n> by number, then cm-<n> by number, then ds-<n> (a
// design) by number, then any other file by name. Returns a new list.
export function orderBackupFiles(names) {
  const rank = (name) => {
    if (name === 'identity.angx') return [0, 0, name];
    const op = /^op-(\d+)\.angx$/.exec(name);
    if (op !== null) return [1, Number(op[1]), name];
    const cm = /^cm-(\d+)\.angx$/.exec(name);
    if (cm !== null) return [2, Number(cm[1]), name];
    const ds = /^ds-(\d+)\.angx$/.exec(name);
    if (ds !== null) return [3, Number(ds[1]), name];
    return [4, 0, name];
  };
  return [...names].sort((a, b) => {
    const x = rank(a);
    const y = rank(b);
    if (x[0] !== y[0]) return x[0] - y[0];
    if (x[1] !== y[1]) return x[1] - y[1];
    return x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0;
  });
}

// The real path of a folder, also for one that does not exist yet: the nearest part that exists is resolved through links.
function realPath(p) {
  const rest = [];
  let here = path.resolve(p);
  for (;;) {
    try {
      return path.join(realpathSync(here), ...rest.reverse());
    } catch {
      const up = path.dirname(here);
      if (up === here) return path.resolve(p);
      rest.push(path.basename(here));
      here = up;
    }
  }
}

// True when `inner` is `outer` or lies inside it, links resolved (a backup kept inside the data folder would be lost with it).
export function isInside(inner, outer) {
  const a = realPath(inner);
  const b = realPath(outer);
  return a === b || a.startsWith(b + path.sep);
}
