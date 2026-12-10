import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The window's security settings, as plain data and small functions so tests can check them
// without opening a window. main.js applies exactly these.

export const appDir = path.dirname(fileURLToPath(import.meta.url));

export const webPreferences = {
  contextIsolation: true, // the page and the bridge live in separate worlds
  nodeIntegration: false, // page code gets no Node powers
  sandbox: true, // the window runs in the operating system's restricted box
  webSecurity: true, // the browser's same-origin rule stays on
  spellcheck: false, // no spell checker, so no dictionary is ever fetched (D101)
  preload: path.join(appDir, 'preload.cjs'),
};

// Only the app's own script and style files; no network from the page; no inline code.
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";

// The app never navigates away from its one page, so every navigation is refused.
export function onWillNavigate(event) {
  event.preventDefault();
}

export function windowOpenHandler() {
  return { action: 'deny' };
}

// Electron approves every permission request unless told otherwise.
export function permissionRequestHandler(webContents, permission, callback) {
  callback(false);
}

export function permissionCheckHandler() {
  return false;
}

// The same guards as a function each, for a window the app does not make itself (the capture tool of the master
// sheet, step 17.5c.2c, D231): they set exactly the handlers above and nothing else.
export function guardWindow(win) {
  win.webContents.on('will-navigate', onWillNavigate);
  win.webContents.on('will-redirect', onWillNavigate);
  win.webContents.setWindowOpenHandler(windowOpenHandler);
}

export function guardSession(session) {
  session.setPermissionRequestHandler(permissionRequestHandler);
  session.setPermissionCheckHandler(permissionCheckHandler);
}
