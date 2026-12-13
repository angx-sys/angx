import { constants, copyFileSync, linkSync, lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fetchAttachment } from './attachment-fetch.js';
import { ATTACHMENT_MAX } from './attachment-write.js';
import { attachmentHash } from './attachment-hash.js';

// Fetching the file of a design version ((9); ENTRY-FORMAT section 15.3). Only when the caller asks for
// it, only for a design this folder keeps, and only for the file that a signed entry of that design names: the
// drive, its version and the file's hash. The bytes come from fetchAttachment (src/attachment-fetch.js): a store
// of its own for this run, removed at the end, the drive's two topics joined only for this run, the size read
// before any download, and the bytes given back only when their BLAKE2b-256 hash equals the signed one. Nothing is
// kept to serve. The file is saved into the folder the caller names, under its hash, and never over a
// file that is there.
//
// chooseDesignFile(blocks, version) picks the entry and reads its link, with no network. `blocks` are the checked
// entries of the design log, oldest first, and a version is an entry's number (0 is the first entry). With no version
// the newest entry that names a file is used, so a later entry with no file does not hide it (OD2); a named version
// must name a file itself.
//   { ok: true, version, key, driveVersion, hash }
//   { ok: false, reason }: 'no-file', 'no-such-version', 'no-fingerprint' (a drive without file_hash: old entries are
//   not fetched), 'bad-link'.

const HEX64 = /^[0-9a-f]{64}$/;
const DRIVE = /^hyper:\/\/([0-9a-f]{64})$/;

export function chooseDesignFile(blocks, version = null) {
  let number;
  if (version === null || version === undefined) {
    number = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if ('drive' in (blocks[i].body ?? {})) {
        number = i;
        break;
      }
    }
    if (number === -1) return { ok: false, reason: 'no-file' };
  } else {
    if (!Number.isSafeInteger(version) || version < 0 || version >= blocks.length) {
      return { ok: false, reason: 'no-such-version' };
    }
    number = version;
  }
  const body = blocks[number].body ?? {};
  if (!('drive' in body)) return { ok: false, reason: 'no-file' };
  const form = typeof body.drive === 'string' ? DRIVE.exec(body.drive) : null;
  if (form === null || !Number.isSafeInteger(body.drive_version) || body.drive_version < 1) {
    return { ok: false, reason: 'bad-link' };
  }
  if (body.file_hash === undefined) return { ok: false, reason: 'no-fingerprint' };
  if (typeof body.file_hash !== 'string' || !HEX64.test(body.file_hash)) return { ok: false, reason: 'bad-link' };
  return { ok: true, version: number, key: form[1], driveVersion: body.drive_version, hash: body.file_hash };
}

function isFolder(target) {
  if (typeof target !== 'string' || target === '') return false;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isThere(target) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_TIMEOUT_MS = 30000;
// The largest delay a Node timer holds; a longer one becomes 1 ms (open (b)).
const LARGEST_TIMER_MS = 2_147_483_647;

// A time limit that is not a finite number above zero, or is above the largest a Node timer can hold, is the default
// (a NaN or an Infinity from a caller must not end a download at once, nor leave it without a limit).
export function downloadTimeout(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= LARGEST_TIMER_MS ? ms : DEFAULT_TIMEOUT_MS;
}

// The errors of a link that mean "this file system has no hard links" (FAT, exFAT, many USB sticks; open (a)).
// Any other error of a link is not about that and is thrown.
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS']);

// Puts the temporary file under its hash name and never over a name that is there: a link where links work, else a
// copy with COPYFILE_EXCL (which also refuses an existing name). A copy is read back and must have the signed hash; a
// copy that does not is left as it is, and the next fetch finds it by its hash as exists-different. Returns true when
// the file is in place and right.
function putUnderName(temporary, target, hash, linkFile) {
  try {
    linkFile(temporary, target);
    return true;
  } catch (e) {
    if (!NO_HARD_LINKS.has(e?.code)) throw e;
  }
  // A name that is there makes the copy fail with EEXIST, which the caller answers as exists or exists-different.
  copyFileSync(temporary, target, constants.COPYFILE_EXCL);
  return sameFileThere(target, hash);
}

// True when `target` is a plain file (not a link, not a folder) whose bytes have the signed hash. A file over the
// size limit is not read.
function sameFileThere(target, hash) {
  try {
    const info = lstatSync(target);
    if (!info.isFile() || info.size > ATTACHMENT_MAX) return false;
    return attachmentHash(readFileSync(target)) === hash;
  } catch {
    return false;
  }
}

// Returns { status: 'ok', version, hash, path } after the file is saved, or { status } with one of: 'bad-folder' (no
// folder, or not a folder), 'not-kept' (this folder keeps no copy of that design), 'own' (a design of this folder: its
// file is already in this folder's own drive), 'damaged' (the kept copy does not read), the reasons of
// chooseDesignFile,
// 'exists' (a plain file with that name is already in the folder and its bytes have the signed hash),
// 'exists-different' (something is at that name and is not that file: a partial file, someone else's file, a link; it
// is left as it is), and the statuses of
// fetchAttachment: 'mismatch', 'too-big', 'unreachable'. A bootstrap list is required, as for an attachment, unless the
// caller asks for the real network with publicNetwork: true (the client, step 17.4c; the command line never does).
export async function fetchDesignFile(store, designId, {
  saveTo, bootstrap, publicNetwork = false, version = null, timeoutMs = DEFAULT_TIMEOUT_MS, linkFile = linkSync,
} = {}) {
  if (!isFolder(saveTo)) return { status: 'bad-folder' };
  const known = typeof designId === 'string' && HEX64.test(designId) ? await store.knownDesign(designId) : null;
  if (known === null) return { status: 'not-kept' };
  if (known.kind === 'own') return { status: 'own' };
  const held = await store.readHeldDesign(designId);
  if (!held.ok) return { status: 'damaged' };
  const chosen = chooseDesignFile(held.blocks, version);
  if (!chosen.ok) return { status: chosen.reason };
  const target = path.join(saveTo, chosen.hash);
  if (isThere(target)) return { status: sameFileThere(target, chosen.hash) ? 'exists' : 'exists-different' };
  const fetched = await fetchAttachment({
    dataDir: store.dir, key: chosen.key, hash: chosen.hash, version: chosen.driveVersion,
    bootstrap, publicNetwork, timeoutMs: downloadTimeout(timeoutMs),
  });
  if (fetched.status !== 'ok') return { status: fetched.status };
  // Written under a temporary name in the same folder, then linked to its hash name: a run that stops halfway leaves
  // no file under the signed name, and a file that appeared meanwhile is never overwritten (a link, unlike a rename,
  // refuses an existing name).
  const put = putBytes(fetched.bytes, saveTo, chosen.hash, target, linkFile);
  if (put !== 'ok') return { status: put };
  return { status: 'ok', version: chosen.version, hash: chosen.hash, path: target };
}

// The write shared by the two savers: the bytes go under a temporary name in the folder, then are linked to the hash
// name. Returns 'ok', 'exists' or 'exists-different'. The temporary file is always removed again.
function putBytes(bytes, saveTo, hash, target, linkFile) {
  const temporary = path.join(saveTo, `.${hash}.${randomBytes(8).toString('hex')}.part`);
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    if (!putUnderName(temporary, target, hash, linkFile)) return 'exists-different';
  } catch (e) {
    if (e?.code === 'EEXIST') return sameFileThere(target, hash) ? 'exists' : 'exists-different';
    throw e;
  } finally {
    rmSync(temporary, { force: true });
  }
  return 'ok';
}

// Step C2: saves a file the steward's OWN drive holds (a design file or a signal's attachment), given as bytes
// and the hash its signed entry names. No network and no drive here: the caller read the bytes from the own store.
// The bytes must have that hash. Same rules as above for the target: under the hash name, never over a name that is
// there. Returns { status: 'ok', hash, path }, or { status } with 'bad-folder', 'mismatch' (the bytes are not the file
// the entry names), 'exists' or 'exists-different'.
export function saveOwnFile(bytes, hash, { saveTo, linkFile = linkSync } = {}) {
  if (!isFolder(saveTo)) return { status: 'bad-folder' };
  if (!(bytes instanceof Uint8Array) || bytes.length > ATTACHMENT_MAX || typeof hash !== 'string'
    || !HEX64.test(hash) || attachmentHash(bytes) !== hash) {
    return { status: 'mismatch' };
  }
  const target = path.join(saveTo, hash);
  if (isThere(target)) return { status: sameFileThere(target, hash) ? 'exists' : 'exists-different' };
  const put = putBytes(bytes, saveTo, hash, target, linkFile);
  if (put !== 'ok') return { status: put };
  return { status: 'ok', hash, path: target };
}
