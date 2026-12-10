// Plain sentences for data-folder problems (D72). The app shows MOVED_OR_COPIED_APP as one line; the CLI prints the two
// MOVED_OR_COPIED_CLI lines as they are.

export const MOVED_OR_COPIED_APP = 'This data folder was moved or copied, so it cannot be opened. If you still have the original folder, choose that one.';
export const MOVED_OR_COPIED_CLI = [
  'This data folder was moved or copied, so it cannot be opened.',
  'If you still have the original folder, use that one.',
];

// D72 (a3), app only: a folder the owner chose has gone (an unplugged drive). One line, no folder name and no path.
export const MISSING_CHOSEN_FOLDER_APP = 'The folder you chose is not there any more. If it is on a drive, plug the drive back in, or choose a folder again.';

// D72 (c2), app only: the folder has no identity, or the identity failed its check (the same sentence as the red line, D38).
export const NO_IDENTITY_APP = 'This folder has no identity yet. Create one first.';
export const IDENTITY_FAILED_APP = 'Your identity failed its check. Do not rely on this identity.';

// Open item (h), app only: a create-identity request for a folder that already has an identity. One line, no folder name, no path.
export const IDENTITY_EXISTS_APP = 'No new identity was made because this folder already has one. The existing identity was not changed.';

// Step 7.16c, app only: the folder picker cannot open, or the folder choice cannot be saved. One line each, no system text, no path.
export const PICKER_NOT_OPENED_APP = 'Nothing was changed because the folder picker could not be opened.';
export const CHOICE_NOT_SAVED_APP = 'Nothing was changed because the folder choice could not be saved.';

// Step 8.13b (D74 (c)): a data folder that another running program holds open (a running sync, another window). The same
// sentence for the CLI (which adds the line end) and the app. The error is the plain Error of fd-lock 2.2.0
// (node_modules/fd-lock/index.js line 67); it has no code, so it is matched by its exact message (LIBRARIES.md fact 3c).
export const FOLDER_HELD = 'The data folder is in use by another angx program, for example a running sync. Stop that program and try again.';

export function isFolderHeld(e) {
  return e instanceof Error && e.message === 'File descriptor could not be locked';
}

export const PATH_UNDER_FILE_APP = "Part of that folder's path is a file, not a folder. Choose another folder.";
export const PATH_UNDER_FILE_CLI = [
  "Part of that folder's path is a file, not a folder.",
  'Use another folder.',
];

// D72 (a2): the system's own code for "a part of the path is a file". `init` on the file itself is different (D69, ENOTAFOLDER).
export function isPathUnderFile(e) {
  return e instanceof Error && e.code === 'ENOTDIR';
}

// D72 (a1): of the four messages the storage engine's device file gives (all with the code DEVICE_FILE), only this one is the
// moved-or-copied case (node_modules/device-file/index.js line 188: the file's extended attribute is missing or different).
export function isMovedOrCopied(e) {
  return e instanceof Error && e.code === 'DEVICE_FILE' && e.message === 'Invalid device file, was moved unsafely';
}

// W2 (D234 (5), E1 of D225), step 17.5d.2d: the end of a command whose unexpected error is not about the data folder: a
// programming error or a network error. The data-folder sentence is for errors about the folder. No detail is shown.
export const COULD_NOT_DO = 'This could not be done. Try again.';
const PROGRAMMING = [TypeError, RangeError, ReferenceError, SyntaxError];
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);
export function isNotAboutFolder(e) {
  return PROGRAMMING.some((kind) => e instanceof kind) || (e instanceof Error && NETWORK_CODES.has(e.code));
}
