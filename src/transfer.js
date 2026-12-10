import { writeFileSync, readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { Log, blockFromBytes } from './log.js';
import path from 'node:path';
import {
  deriveSigner, deriveBaseSigner, deriveDesignSigner, isLogName, isBaseLogName, isDesignLogName, BASE_LOG_NAMES,
  NOT_A_LOG_NAME,
} from './derivation.js';

// An error of export or import. The message is the sentence the CLI shows and never changes with the code; the code
// and the extra fields (the log name, a position) are for the desktop app, which words these errors itself (D66).
export class TransferError extends Error {
  constructor(message, code, fields = {}) {
    super(message);
    this.code = code;
    Object.assign(this, fields);
  }
}

// The sentence for a backup file that fails its check when it is read (D99). The log's name is in it only when the name
// passes the log-name rule (D97); today it always does, because it is worked out from the seed.
export function failedCheckSentence(name) {
  return isLogName(name) || isDesignLogName(name)
    ? `the backup file for ${name} failed its check; nothing was written`
    : 'a backup file failed its check; nothing was written';
}

// The file name of a log's backup (D30): identity.angx, op-0.angx, cm-3.angx. Export writes these names, and the app uses
// this function to name a file from a log name, so the rule lives in one place.
export function backupFileName(name) {
  if (isBaseLogName(name)) return `${name.replace('/', '-')}.angx`; // a base's logs (D140): base-identity.angx
  const valid = /^(identity|op\/\d+|cm\/\d+|ds\/(0|[1-9]\d*))$/;
  if (typeof name !== 'string' || !valid.test(name)) throw new Error(NOT_A_LOG_NAME);
  return `${name.replace('/', '-')}.angx`;
}

// Export one log to a text file (D30): a header line, then each stored entry's exact bytes plus a newline.
// Never overwrites an existing file, and never exports a log that fails its check (a backup that cannot be imported).
export async function exportLog(store, name, filePath) {
  const { blocks, valid } = await store.readNode(name);
  if (blocks.length === 0) throw new Error(`${name} holds no entries: nothing to export`);
  if (!valid) throw new Error(`${name} failed its check: not exported`);
  const signer = isDesignLogName(name) ? deriveDesignSigner(store.seed, name) : deriveSigner(store.seed, name);
  const header = { angx_export: 1, name, node_id: signer.pub };
  const parts = [Buffer.from(JSON.stringify(header) + '\n')];
  for (const b of blocks) parts.push(b.bytes, Buffer.from('\n'));
  try {
    writeFileSync(filePath, Buffer.concat(parts), { flag: 'wx' }); // 'wx' refuses an existing file
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(`${filePath} already exists: not overwritten`);
    throw e;
  }
}

const MAX_N = 1000; // how many op/<n>, cm/<n> and ds/<n> names import tries when matching a file to the seed

// Which log of this seed has this node_id? Derived from the seed; the header name is not trusted.
function nameForNodeId(seed, nodeId) {
  if (deriveSigner(seed, 'identity').pub === nodeId) return 'identity';
  for (const prefix of ['op', 'cm']) {
    for (let n = 0; n < MAX_N; n++) {
      if (deriveSigner(seed, `${prefix}/${n}`).pub === nodeId) return `${prefix}/${n}`;
    }
  }
  // A design's log (D144): its name is ds/<n>; a design is part of a steward's backup, so it is a steward's name here.
  for (let n = 0; n < MAX_N; n++) {
    if (deriveDesignSigner(seed, `ds/${n}`).pub === nodeId) return `ds/${n}`;
  }
  return null;
}

// The two sentences for a backup of the other kind (D140 line 39 and its swapped form, approved 2026-11-06).
export const BACKUP_IS_A_BASE = "This backup belongs to a base. Use the base's restore.";
export const BACKUP_IS_A_STEWARD = "This backup belongs to a steward. Use the steward's restore.";

// The fixed sentences of the checks on a backup file, exported with the list of those a base's restore can reach, so
// that the client's window can be shown exactly these and nothing else of an error (app/base-hold.js). None holds a path.
export const NOT_AN_EXPORT_NEWLINE = 'Not an ANGX export: file must end with a newline';
export const NOT_AN_EXPORT_HEADER_LINE = 'Not an ANGX export: bad header line';
export const NOT_AN_EXPORT_HEADER = 'Not an ANGX export: bad header';
export const EXPORT_NO_ENTRIES = 'Export holds no entries';
export const OTHER_SEED = 'This export does not belong to this seed';
export const BASE_RESTORE_REFUSALS = [
  NOT_AN_EXPORT_NEWLINE, NOT_AN_EXPORT_HEADER_LINE, NOT_AN_EXPORT_HEADER, EXPORT_NO_ENTRIES, OTHER_SEED,
  BACKUP_IS_A_STEWARD, ...BASE_LOG_NAMES.map((name) => failedCheckSentence(name)),
];

// Which base log of this seed has this node_id? Derived from the seed; the header name is not trusted.
function baseNameForNodeId(seed, nodeId) {
  for (const name of BASE_LOG_NAMES) {
    if (deriveBaseSigner(seed, name).pub === nodeId) return name;
  }
  return null;
}

// Read an export file's header and entries. Returns { header, entries } or throws. Writes nothing.
function readExportParts(filePath) {
  const raw = readFileSync(filePath);
  if (raw.length === 0 || raw[raw.length - 1] !== 0x0a) throw new TransferError(NOT_AN_EXPORT_NEWLINE, 'not-an-export');
  const lines = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x0a) { lines.push(raw.subarray(start, i)); start = i + 1; }
  }
  let header;
  try { header = JSON.parse(lines[0].toString('utf8')); } catch { throw new TransferError(NOT_AN_EXPORT_HEADER_LINE, 'not-an-export'); }
  if (!header || header.angx_export !== 1 || !/^[0-9a-f]{64}$/.test(header.node_id ?? '')) {
    throw new TransferError(NOT_AN_EXPORT_HEADER, 'not-an-export');
  }
  const entries = lines.slice(1).map((l) => Buffer.from(l));
  if (entries.length === 0) throw new TransferError(EXPORT_NO_ENTRIES, 'not-an-export');
  return { header, entries };
}

// Read and check an export file completely. Returns { name, nodeId, entries } or throws. Writes nothing.
export function parseExport(seed, filePath) {
  const { header, entries } = readExportParts(filePath);
  const name = nameForNodeId(seed, header.node_id);
  if (name === null) {
    // A base's backup is not a steward's: say so (D140 line 39), instead of "does not belong to this seed".
    if (baseNameForNodeId(seed, header.node_id) !== null) throw new TransferError(BACKUP_IS_A_BASE, 'backup-is-a-base');
    throw new TransferError(OTHER_SEED, 'other-seed');
  }

  const isDesign = isDesignLogName(name);
  const signer = isDesign ? deriveDesignSigner(seed, name) : deriveSigner(seed, name);
  const log = new Log(signer.pub, signer.sec);
  log.hydrate(entries.map((bytes) => blockFromBytes(bytes)));
  let ok = false;
  try { ok = log.verify(name === 'identity' ? 'identity' : isDesign ? 'design' : 'node'); } catch { ok = false; }
  if (!ok) throw new TransferError(failedCheckSentence(name), 'failed-verification', { log: name });
  return { name, nodeId: header.node_id, entries };
}

// The same for a base's backup file (D140, ENTRY-FORMAT section 14.5). The file must be one of the base's three logs.
// base/identity must pass the check of a base identity log. The other two logs have no entry type yet, so a file that
// holds entries for them fails its check. Writes nothing.
export function parseBaseExport(seed, filePath) {
  const { header, entries } = readExportParts(filePath);
  const name = baseNameForNodeId(seed, header.node_id);
  if (name === null) {
    if (nameForNodeId(seed, header.node_id) !== null) {
      throw new TransferError(BACKUP_IS_A_STEWARD, 'backup-is-a-steward');
    }
    throw new TransferError(OTHER_SEED, 'other-seed');
  }
  const signer = deriveBaseSigner(seed, name);
  const log = new Log(signer.pub, signer.sec);
  log.hydrate(entries.map((bytes) => blockFromBytes(bytes)));
  let ok = false;
  try { ok = name === 'base/identity' && log.verify('base'); } catch { ok = false; }
  if (!ok) throw new TransferError(failedCheckSentence(name), 'failed-verification', { log: name });
  return { name, nodeId: header.node_id, entries };
}

// What the folder must be like before a file is imported (D65 rules B, A and C, in that order). Reads only.
async function checkFolderForImport(store, name) {
  // B: while the identity log fails its check (an identity log with no entry counts as failing), nothing is imported.
  if (!(await store.readNode('identity')).valid) {
    throw new TransferError('The identity log in this folder failed its check, so nothing was imported.', 'identity-damaged');
  }
  // A: every earlier log of the same kind must hold entries, or the later one would be written after a gap and hidden.
  const kind = /^(op|cm|ds)\/(\d+)$/.exec(name);
  if (kind !== null) {
    for (let k = 0; k < Number(kind[2]); k++) {
      const earlier = `${kind[1]}/${k}`;
      if ((await store.readNode(earlier)).blocks.length === 0) {
        throw new TransferError(`${earlier} is not in this folder yet (this file is ${name}). Import ${earlier} first.`, 'gap', { log: earlier, fileLog: name });
      }
    }
  }
  // C: a stored log that fails its check cannot be compared with the file, so it is named instead of "already up to date".
  const stored = await store.readNode(name);
  if (stored.blocks.length > 0 && !stored.valid) {
    throw new TransferError(`${name} in this folder failed its check, so this file cannot be compared with it. Nothing was imported.`, 'stored-damaged', { log: name });
  }
}

// Check the file completely, then the folder, then write. Importing what the store already holds changes nothing.
export async function importLog(store, filePath) {
  const { name, entries } = parseExport(store.seed, filePath);
  await checkFolderForImport(store, name);
  return store.importBlocks(name, entries);
}

// D65 rule D: the destination must be a folder, or be makeable as one. Reads only; anything else is left for the write (rule E).
function checkDestination(folder) {
  let here = folder;
  for (;;) {
    try {
      if (statSync(here).isDirectory()) return;
      throw new TransferError('Export refused: the destination is a file, not a folder. Use a new or empty folder.', 'destination-is-file');
    } catch (e) {
      if (e instanceof TransferError) throw e;
      if (e.code === 'ENOTDIR') {
        throw new TransferError('Export refused: part of that path is a file, so the folder cannot be made. Use a new or empty folder.', 'path-has-file');
      }
      if (e.code !== 'ENOENT') return;
      const up = path.dirname(here);
      if (up === here) return;
      here = up;
    }
  }
}

// Export identity plus every node log into one folder, one file per log. A complete backup is the default.
// Refuses, writing nothing, if any target file already exists. Returns { written, failed }:
// `written` lists the files written; `failed` lists the logs not exported, each with a reason.
// A log that fails its check, and a log whose read throws, are both failed; every readable log is still exported.
// If the list of logs itself cannot be read, this throws before anything is written.
export async function exportAll(store, folder) {
  checkDestination(folder);
  const names = ['identity', ...(await store.list()).map((n) => n.name), ...(await store.designs()).map((d) => d.name)];
  const target = (name) => path.join(folder, backupFileName(name));
  const existing = names.map(target).filter((f) => existsSync(f)).map((f) => path.basename(f));
  if (existing.length > 0) {
    throw new TransferError(`Export refused: these files already exist in that folder: ${existing.join(', ')}. Nothing was written. Use a new or empty folder.`, 'files-exist', { files: existing });
  }
  // Read and check every log before writing anything.
  const checked = [];
  for (const name of names) {
    try {
      checked.push({ name, valid: (await store.readNode(name)).valid });
    } catch (e) {
      checked.push({ name, error: e });
    }
  }
  // D65 rule E: any error in making the folder or writing a file gets one plain sentence, with no path and no system text.
  const written = [];
  const failed = [];
  try {
    mkdirSync(folder, { recursive: true });
    for (const { name, valid, error } of checked) {
      if (error) { failed.push({ name, reason: `could not be read: ${error.message}` }); continue; }
      if (!valid) { failed.push({ name, reason: 'failed its check' }); continue; }
      const file = target(name);
      await exportLog(store, name, file);
      written.push({ name, file });
    }
  } catch {
    throw new TransferError('Export failed: the folder could not be written to. The backup may be incomplete, so do not rely on it.', 'write-failed');
  }
  return { written, failed };
}
