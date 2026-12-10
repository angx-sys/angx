// The sentences a steward sees when attaching a file to a signal, and the test for a text file. They are the
// owner's, exactly (go message of 2026-10-28, D124, D192, D209): the command line and the app both import them
// from here, so the two cannot drift apart. Nothing here is new wording; the lines moved out of src/cli.js with
// their text unchanged.
// L2 (D224, owner 2026-11-30): one line for a signal's file and a design's file; it replaces S1, A22, A23 and A24.
export const S1 = 'An attached file is public as soon as it is stored, and can never be removed.';
export const S2 = 'This file is over 10 MB. Choose a smaller file.';
// S3 is the question; the command line adds "Type yes or no: " after it, the app shows yes and no buttons
// instead (D209 A4).
export const S3_ASK = 'This picture carries hidden metadata, such as where it was taken. '
  + 'Remove it and attach the cleaned copy?';
export const S4 = 'This file type cannot be checked for hidden metadata, such as a place or a device name. '
  + 'Check it yourself before you attach it.';
// F18 (D192, the owner's sentence): for a text file, in place of S4
export const TEXT_FILE = 'This is a text file. Read it before you attach it: everything in it becomes public.';
export const S11 = 'Keep your own copy of every file you attach, because your backup holds only your logs.';
export const S12 = 'This picture was not checked because it could not be fully read. '
  + 'Save it again, then attach the new copy.';
export const S13 = 'This picture type cannot be cleaned. Save it as JPEG, then attach that copy.';
// Approved by the owner in D124 (k), as written.
export const FILE_UNREADABLE = 'That file could not be read. Check the path and try again.';
export const NOT_ATTACHED = 'Nothing was attached and no signal was posted.';
// Approved 2026-10-29 (step 10.5b): said after the file was put into the drive and the signal then failed.
export const STORED_NO_SIGNAL = 'No signal was posted, but the file was already stored and can still be fetched.';
// The refusals of a file fetch, the command line's own (D124, D181), shared with the client's "save the file" (step
// 17.4c, D223): the text is unchanged, the lines moved out of src/cli.js.
export const S6 = 'File not saved. It does not match the file the steward attached.';
export const S7 = "This file could not be fetched. The steward's device may not be running sync. Try again later.";
export const S8 = 'This file was not fetched because its size exceeds 10 MB.';
export const DESIGN_FETCH_SENTENCES = {
  'exists-different': "A different file already has this file's name in that folder. Nothing was saved. "
    + 'Choose another folder.',
  mismatch: S6,
  'too-big': S8,
  unreachable: S7,
  'no-file': 'This design has no file.',
  'no-fingerprint': 'File not fetched. This design version has no fingerprint to confirm the file.',
  'not-kept': 'This folder does not keep that design yet. Run sync, then try again.',
  own: 'This is your own design. Its file is already on this device, so nothing was fetched.', // F20 (D192)
  'bad-link': "This client cannot fetch this design's file link.",
};
// The first part of S3, approved 2026-10-29 for refusing a picture with hidden metadata (S3 ends in a question).
export const HIDDEN_REFUSED = 'This picture carries hidden metadata, such as where it was taken.';

// A text file: the bytes are valid UTF-8 and hold no NUL byte and no control character other than tab, newline and
// carriage return. Decided by the bytes, never by the name (as the scan does).
export function isTextFile(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) return false;
    }
    return true;
  } catch {
    return false;
  }
}
