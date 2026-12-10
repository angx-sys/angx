import path from 'node:path';
import { readAttachmentFile, AttachmentError, ATTACHMENT_MAX } from '../src/attachment-write.js';
import { scanAttachment, cleanAttachment } from '../src/attachment-scan.js';
import {
  S2, S3_ASK, S4, TEXT_FILE, S12, S13, FILE_UNREADABLE, HIDDEN_REFUSED, isTextFile,
} from '../src/attach-sentences.js';

// The attach part of Post Signal (step 17.1g, D43, D209). The steward chooses a file in the native picker, which
// opens in the main process: the page never sends a path and never receives one. What the main process works out
// here is the file's bytes (kept in memory, one file at a time) and a small answer for the page: the file's name
// and the approved sentences.

// Stand-in values for the three attachment fields, valid in form, used only to check the rest of a signal before a file
// is put (the same stand-in as the command line's).
export const STAND_IN_ATTACHMENT = {
  attachment: `hyper://${'0'.repeat(64)}/${'0'.repeat(64)}`, attachment_version: 1, attachment_hash: '0'.repeat(64),
};

// The name the page shows: the last part of the path only, a control character shown as a space, any 64-character key
// shown as [hidden] (D48, as the folder line does).
function shownName(filePath) {
  return path.basename(filePath).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[0-9a-f]{64}/gi, '[hidden]');
}

const refused = (error) => ({ view: { ok: false, error }, bytes: null });

// Reads and scans one file. Returns { view, bytes }: `view` is what the page is told, `bytes` the file to hold
// (null when the file is refused). The sentences are the CLI's, word for word (src/attach-sentences.js).
export function inspectAttachment(filePath) {
  let bytes;
  try {
    bytes = readAttachmentFile(filePath);
  } catch (e) {
    if (!(e instanceof AttachmentError)) throw e;
    return refused(e.code === 'too-big' ? S2 : FILE_UNREADABLE);
  }
  const { verdict } = scanAttachment(bytes);
  if (verdict === 'unreadable') return refused(S12);
  if (verdict === 'unsupported') return refused(S13);
  const hidden = verdict === 'hidden';
  const notes = verdict === 'not-checked' ? [isTextFile(bytes) ? TEXT_FILE : S4] : [];
  return {
    view: { ok: true, held: true, name: shownName(filePath), notes, hidden, question: hidden ? S3_ASK : null },
    bytes,
  };
}

// The one file waiting for a post. In memory only. A reload of the window drops it (main.js).
export function createAttachmentHolder() {
  let held = null;
  return {
    hold(bytes) { held = bytes; },
    current() { return held; },
    drop() { held = null; },
  };
}

// The core looks at the held bytes again when the signal is posted. Returns { ok: true, bytes } (cleaned when the
// steward said yes) or { ok: false, error }. A picture with hidden details goes in only cleaned, and only after yes.
export function prepareAttachment(attachment) {
  const bytes = attachment?.bytes;
  if (!(bytes instanceof Uint8Array)) return { ok: false, error: FILE_UNREADABLE };
  if (bytes.length > ATTACHMENT_MAX) return { ok: false, error: S2 };
  const { verdict } = scanAttachment(bytes);
  if (verdict === 'unreadable') return { ok: false, error: S12 };
  if (verdict === 'unsupported') return { ok: false, error: S13 };
  if (verdict !== 'hidden') return { ok: true, bytes };
  if (attachment.clean !== true) return { ok: false, error: HIDDEN_REFUSED };
  try {
    return { ok: true, bytes: cleanAttachment(bytes) }; // a copy in memory; the steward's file is not touched
  } catch {
    return { ok: false, error: S12 };
  }
}

// The approved sentence for a refusal of the attachment writer (an AttachmentError code), never its internal text.
export function writerRefusal(code) {
  if (code === 'too-big') return S2;
  if (code === 'hidden') return HIDDEN_REFUSED;
  if (code === 'unreadable') return S12;
  if (code === 'unsupported') return S13;
  return FILE_UNREADABLE;
}
