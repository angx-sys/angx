import { statSync, readFileSync } from 'node:fs';
import { scanAttachment } from './attachment-scan.js';

// The writer of an attachment (D122 (c), (d), (e), (h); ENTRY-FORMAT section 12 "Writing"). It looks at the size
// first, scans the bytes, and only then puts them into the node's own drive through the store. It returns the three
// signed fields, made from what was put. It never touches the network. A picture that is not clean is refused here
// too, so the rule does not depend on the command line asking first; cleaning a picture is a step before this one
// (cleanAttachment).

export const ATTACHMENT_MAX = 10_000_000; // 10 million bytes, not 10 MiB

// code: 'too-big', 'file' (the path cannot be read as a file), 'hidden', 'unreadable', 'unsupported'
export class AttachmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

// Reads one file for attaching. The size is looked at before a byte is read, so a huge file is never loaded.
export function readAttachmentFile(filePath) {
  let info;
  try {
    info = statSync(filePath);
  } catch {
    throw new AttachmentError('file', 'that path cannot be read');
  }
  if (!info.isFile()) throw new AttachmentError('file', 'that path is not a file');
  if (info.size > ATTACHMENT_MAX) throw new AttachmentError('too-big', 'the file is over 10,000,000 bytes');
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch {
    throw new AttachmentError('file', 'that file cannot be read');
  }
  if (bytes.length > ATTACHMENT_MAX) throw new AttachmentError('too-big', 'the file is over 10,000,000 bytes');
  return bytes;
}

const REFUSED = {
  hidden: 'the picture carries hidden metadata',
  unreadable: 'the picture could not be read to its end',
  unsupported: 'this picture type cannot be cleaned',
};

// Puts `bytes` into the drive of design `name` (D178 (2) (3) (5)) and returns { drive, drive_version, file_hash }, the
// three fields of the design entry that names the file. Same size limit and same scan as an attachment; the file is
// one file the steward made (a bundle is never opened) and nothing is put when either check refuses.
export async function attachDesignFile(store, name, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('a design file is given as bytes');
  if (bytes.length > ATTACHMENT_MAX) throw new AttachmentError('too-big', 'the file is over 10,000,000 bytes');
  const { verdict } = scanAttachment(bytes);
  if (verdict in REFUSED) throw new AttachmentError(verdict, REFUSED[verdict]);
  return store.putDesignFile(name, bytes);
}

// Puts `bytes` into the drive of node `name` and returns { attachment, attachment_version, attachment_hash }.
export async function attachFile(store, name, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('an attachment is given as bytes');
  if (bytes.length > ATTACHMENT_MAX) throw new AttachmentError('too-big', 'the file is over 10,000,000 bytes');
  const { verdict } = scanAttachment(bytes);
  if (verdict in REFUSED) throw new AttachmentError(verdict, REFUSED[verdict]);
  const { key, version, hash } = await store.putAttachment(name, bytes);
  return { attachment: `hyper://${key}/${hash}`, attachment_version: version, attachment_hash: hash };
}
