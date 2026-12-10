import path from 'node:path';

// The folder question (D70). A folder the native dialog returns is held in the main process until the owner answers yes.
// This file holds that state, in memory only, and works out the text the window is shown for the folder.

// The one state of every pick (data, export, import). `phase` is idle, dialog (a dialog is open), held (a pick waits for the
// answer) or running (the answer was yes and the work is being done). `token` changes whenever the held pick or the open dialog is
// dropped, so a late answer from an older dialog can tell it no longer counts.
export function createPickHolder() {
  const state = { phase: 'idle', token: 0, held: null };
  return {
    state,
    // A reload, a navigation of the main frame or a lost window process (D70). Work already running is not interrupted.
    drop() {
      if (state.phase === 'held' || state.phase === 'dialog') {
        state.phase = 'idle';
        state.held = null;
        state.token += 1;
      }
    },
  };
}

// The folder as the dialog returned it, for the owner to read (D70): the home folder written as "~", the full path outside
// home, a trailing separator dropped, a control character shown as a space, any 64-character key shown as [hidden] (D48).
// It is never resolved through links and never cut.
export function shownFolder(folder, homeDir) {
  const strip = (p) => {
    let end = p.length;
    while (end > 1 && p[end - 1] === path.sep) end -= 1;
    return p.slice(0, end);
  };
  const picked = strip(folder);
  const home = strip(homeDir);
  let shown = picked;
  if (home !== path.sep) {
    if (picked === home) shown = '~';
    else if (picked.startsWith(home + path.sep)) shown = `~${picked.slice(home.length)}`;
  }
  return shown.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[0-9a-f]{64}/gi, '[hidden]');
}
