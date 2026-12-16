import path from 'node:path';
import {
  appDir, webPreferences, onWillNavigate, windowOpenHandler, permissionRequestHandler, permissionCheckHandler,
} from './window-options.js';
import { createHandlers } from './handlers.js';
import { createPickHolder } from './pick.js';
import { createAttachmentHolder } from './attachment-hold.js';
import { guard } from './sender.js';
import { defaultDataFolder } from './default-folder.js';
import { fitWindow } from './window-fit.js';
import { createBaseHold } from './base-hold.js';
import { createSyncHold } from './sync-hold.js';
import { syncFilePath } from './sync-flag.js';
import { readFolder, settingsFilePath } from './settings.js';
import { folderKind } from '../src/store.js';
import { titleFor, cleanLabel } from './window-title.js';

const STARTING_HEIGHT = 700; // only where the hidden window starts; fitWindow sets the real height
// Step 17.4.4 (user decision 2 A): the window of a base is the size of a 7-inch screen. Neither number is ever
// larger than the screen's free area.
const BASE_WIDTH = 800;
const BASE_HEIGHT = 480;

// Takes Electron and the environment as arguments so a test can run it against a fake one and never read the real
// environment. start.js passes the real Electron and process.env.
// `options.syncHold` is only for tests, which give a stand-in that makes no socket; the program never sets it.
export async function startApp(electron, env = {}, options = {}) {
  const { app, BrowserWindow, ipcMain, session, dialog, Menu, screen } = electron;

  app.on('window-all-closed', () => app.quit());

  await app.whenReady();

  // the spell checker is switched off for the whole session, as early as the documentation
  // allows, so that no dictionary is ever fetched. The window and the text boxes say the same.
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.setSpellCheckerLanguages([]); // step 2: no language, so no dictionary to fetch

  // no default menu, so no Reload or Toggle Developer Tools shortcut. (Electron docs: passing null
  // suppresses the default menu and, on Windows and Linux, removes the menu bar.) Done before any window exists.
  Menu.setApplicationMenu(null);

  session.defaultSession.setPermissionRequestHandler(permissionRequestHandler);
  session.defaultSession.setPermissionCheckHandler(permissionCheckHandler);

  // The things the window may ask for (: every channel of the handlers, each wrapped in the sender check). They are ready before the page loads, and each one
  // answers only requests from the app's own page (step 6b3). The folder picker opens on top of the app window.
  // The default data folder is worked out here from the home folder (Electron has no name for the XDG data folder).
  // A folder the picker returned is held until the user answers yes; `pick` is where it is held, so a reload can drop it.
  let win = null;
  const pick = createPickHolder();
  const attach = createAttachmentHolder(); // the file chosen for a signal waits here, in memory only (step 17.1g)
  const userDataDir = app.getPath('userData');
  const defaultFolder = defaultDataFolder(env, app.getPath('home'));
  const showOpenDialog = (options) => dialog.showOpenDialog(win, options);
  const free = screen.getPrimaryDisplay().workAreaSize;
  // Step 17.4.4: a folder that already holds a base opens the window of a base at once; the window is never wider or
  // taller than the screen's free area (a 7-inch screen is 800 x 480).
  const { folder: chosen } = readFolder(settingsFilePath(userDataDir));
  const baseMode = folderKind(chosen ?? defaultFolder) === 'base';
  // The base of a base folder is held here (step 17.4.4); it is closed when the app quits.
  const baseHold = createBaseHold({ showOpenDialog });
  // The automatic sync (step 17.4e): the main process is the only place that gives the handlers one. It starts
  // only when the window asks `angx:sync` for a folder whose privacy notice was accepted, and it is closed when the app
  // quits (a running session is stopped first, then sync, then the store), by the same handler that closes the base.
  // The real network is given here and only here (B12, rule 25): the defaults of the hold and the handlers take none.
  const REAL_NETWORK = { publicNetwork: true };
  const syncHold = options.syncHold ?? createSyncHold({ flagFile: syncFilePath(userDataDir), network: REAL_NETWORK });
  app.on('before-quit', () => { void baseHold.closeAll(); void syncHold.closeAll(); });
  // Screens step (user decision 1 A): the window says whose it is. The label comes from the launch line
  // (--window-label=<text>); it stays in this function, shown only in the title, never stored and never given
  // to the page. The identity and the base's name are told by the handlers. The page's own title may not
  // replace it (see below). A base window shows its own name, so a label is not used there.
  const launchLabel = cleanLabel(app.commandLine?.getSwitchValue?.('window-label'));
  const titleFacts = { label: baseMode ? null : launchLabel, identity: null, baseName: null };
  const showTitle = () => {
    if (win !== null && typeof win.setTitle === 'function') win.setTitle(titleFor(titleFacts));
  };
  const handlers = createHandlers({
    onTitle: (facts) => { Object.assign(titleFacts, facts); showTitle(); },
    userDataDir,
    defaultFolder,
    homeDir: app.getPath('home'),
    network: REAL_NETWORK,
    pick,
    attach,
    baseHold,
    syncHold,
    // A base was opened (also by a set-up or a restore in this window): the window takes the size of a base screen
    onBaseMode: () => {
      if (win === null) return;
      win.setResizable(true);
      const width = Math.min(BASE_WIDTH, free.width);
      const height = Math.min(BASE_HEIGHT, free.height);
      if (typeof win.setMinimumSize === 'function') win.setMinimumSize(width, height);
      win.setContentSize(width, height);
      win.setResizable(false);
    },
    showOpenDialog,
    // "copy node id" (step 17.2): the id is written to the clipboard here, never sent to the page
    copyToClipboard: (text) => {
      if (typeof electron.clipboard?.writeText !== 'function') throw new Error('no clipboard');
      electron.clipboard.writeText(text);
    },
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, guard(handler));
  }

  // Step 17.1d: the window is created hidden and useContentSize makes its size the page area. The height
  // here is only where it starts: before the window is shown, fitWindow sets the real height from the whole form.
  // The usual window: width 1280, the same number as WINDOW_WIDTH in window-fit.js (a test checks the width written
  // here), and never wider than the screen.
  const usual = { width: 1280, height: STARTING_HEIGHT };
  const startWidth = Math.min(baseMode ? BASE_WIDTH : usual.width, free.width);
  win = new BrowserWindow({
    width: startWidth,
    height: baseMode ? Math.min(BASE_HEIGHT, free.height) : usual.height,
    useContentSize: true,
    show: false,
    minWidth: startWidth,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'angx',
    backgroundColor: '#0b0b0b',
    webPreferences,
  });
  win.webContents.on('will-navigate', onWillNavigate);
  win.webContents.on('will-redirect', onWillNavigate);
  // a reload or any navigation of the main frame, and a lost window process, drop the held folder. The window that asked
  // about it is gone, so nobody is left to answer. (Electron 44 events 'did-start-navigation' and 'render-process-gone'.)
  // Step 17.1g: the same two events let go of a file held for the attach part of Post Signal, so a file chosen before a
  // reload can never be attached to a post made after it.
  win.webContents.on('did-start-navigation', (details) => {
    if (details && details.isMainFrame === true && details.isSameDocument !== true) {
      pick.drop();
      attach.drop();
    }
  });
  win.webContents.on('render-process-gone', () => {
    pick.drop();
    attach.drop();
  });
  win.webContents.setWindowOpenHandler(windowOpenHandler);
  // A non-resizable window may refuse a new size on some window managers, so it is made resizable for the one resize.
  win.setResizable(true);
  // A base has its own fixed size and no measuring window (the measuring page drives the Register Node form)
  if (!baseMode) await fitWindow(win, electron.screen, BrowserWindow);
  win.setResizable(false);
  // The page says "angx" in its own <title>; without this the page would take the window title back (checked by probe).
  if (typeof win.on === 'function') win.on('page-title-updated', (event) => event.preventDefault());
  await win.loadFile(path.join(appDir, 'index.html'));
  showTitle();
  win.show();
  return win;
}
