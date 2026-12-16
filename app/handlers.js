import path from 'node:path';
import { homedir } from 'node:os';
import { readdirSync } from 'node:fs';
import {
  appStatus, appInit, appListNodes, appRegisterNode, appCheckRegisterField, appShowNode,
  appCheckSignalField, appListSuccessorChoices, appPostSignal, appExportBackup, appImportBackup, plainCoreSentence,
  appLibraryView, appLibrarySetOn, appLibrarySetNode, appPlacesView, appNodeId,
  appReplicatedView, appReplicateNode, appStopReplicating, appSetLibraryReplicated, appRefreshReplicated,
  appBases, appBaseView, appShowCopy, appShowReplicatedRow, appDescribeNode, sharedStoreFor, exclusive,
  appOpenFound, appOpenFoundWith,
} from './service.js';
import {
  appDesignsView, appSaveDesign, appPointer, appSaveDesignFile, appSaveOwnDesignFile, appSaveOwnSignalFile,
} from './designs.js';
import { NOTHING_CHANGED } from '../src/library-settings.js';
import { run } from '../src/cli.js';
import { createSession } from './session-hold.js';
import { REFUSED } from './sender.js';
import { orderBackupFiles, isInside } from './backup.js';
import { settingsFilePath, readFolder, saveFolder, folderStatus } from './settings.js';
import { createPickHolder, shownFolder } from './pick.js';
import { createAttachmentHolder, inspectAttachment } from './attachment-hold.js';
import { createBaseHold } from './base-hold.js';
import { createIdentityHold } from './identity-hold.js';
import { answeredBases } from './answered-memory.js';
import { privacyFilePath, noticeAccepted, acceptNotice } from './privacy-flag.js';
import { NOTICE_TITLE, NOTICE_LINES, NOTICE_GROUPS, BASE_NETWORK_LINES } from '../src/privacy-notice.js';
import { FILE_UNREADABLE } from '../src/attach-sentences.js';
import { MISSING_CHOSEN_FOLDER_APP, PICKER_NOT_OPENED_APP, CHOICE_NOT_SAVED_APP } from '../src/folder-problems.js';

// The things the window may ask for, one handler for each channel below. Each handler takes only what the window is allowed to send:
// never a folder path or a key; only typed form text and fixed choices, which the core checks again. The folder comes
// from the native picker (chooseFolder) and is remembered in settings.json.
// Every reply is a plain object. Only the reply to `init` can hold the seed.

const DAMAGED_INIT = 'settings.json could not be read; choose a folder or use the default folder first';
const NO_IDENTITY_FOLDER = 'That folder has other files in it and no angx identity. Choose an empty folder, or a folder you made with angx.';

// true only for a folder with something in it (hidden files count, as in) but no seed and no corestore.
// A folder that cannot be listed is not refused; the existing screens deal with it.
function hasOnlyOtherFiles(folder) {
  let names;
  try {
    names = readdirSync(folder);
  } catch {
    return false;
  }
  return names.length > 0 && !names.includes('seed') && !names.includes('corestore');
}

const BACKUP_BUSY = 'Another export or import is still running. Wait for it to finish.';
const PICK_WAITING = 'A folder is waiting for your answer. Answer it first.';
const NOTHING_HELD = 'There is no folder waiting for an answer.';
const NOT_YES_OR_NO = 'The answer was not yes or no.';
const NOT_A_FOLDER = 'that is not a folder; choose a folder';
const DATA_FOLDER_UNUSABLE = 'Could not use the data folder (it may be damaged or unreadable).';
const BACKUP_INSIDE = 'Choose a folder outside your data folder. A backup kept inside it would be lost along with it.';
const NO_BACKUP_FILES = 'There are no backup files (.angx) in that folder.';
const EXPORT_DIALOG = { title: 'Choose or create a folder for the backup', properties: ['openDirectory', 'createDirectory'] };
const IMPORT_DIALOG = { title: 'Choose the folder that holds the backup', properties: ['openDirectory'] };

// The backup files of a folder, by name: regular files directly inside it whose name ends in.angx (links and folders are left out).
function backupFileNames(folder) {
  return readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.angx')).map((e) => e.name);
}

// A reply on its way to the window: the sentences a person reads are cleaned of keys and log names. Descriptions and
// file names are left as they are.
function cleanReply(reply) {
  if (reply === null || typeof reply !== 'object') return reply;
  const out = { ...reply };
  for (const key of ['error', 'reason']) if (typeof out[key] === 'string') out[key] = plainCoreSentence(out[key]);
  return out;
}

const SIGNAL_KEYS = ['signal_type', 'message', 'successor'];
const DESIGN_ACTIONS = [
  'view', 'save', 'pointer', 'save-file', 'copy-id', 'save-own-file', 'save-signal-file', 'copy-built-from',
];

// ---- check in, witness and forget (step 17.2) ----
// The window runs the command line's own flows (src/cli.js `run`) through a session (app/session-hold.js). It sends
// typed form text (an address, a code, a message, a node id: a public id, never a secret key or a path; as
// loosens it) and fixed choices; the arguments of the command are made here, from fixed words, the folder in use and
// those values, and nothing else the window sends is read. The folder path is in the arguments and never in a reply.
const NODE_LOG_NAME = /^(op|cm)\/[0-9]+$/;
const NODE_ID_TEXT = /^[0-9a-f]{64}$/;
const NOT_A_NODE_ID = 'not a valid node id: it must be exactly 64 lowercase hex characters';
const NOT_A_NODE = 'node: is not a node of this identity';
const MAX_TYPED = 2000;
// The command line prints "<log name> entry <number>" after a posted witness signal; a log name never reaches the
// window.
const ENTRY_LINE = /^(op|cm)\/[0-9]+ entry [0-9]+$/;
const EMPTY_SESSION = { ok: true, running: false, lines: [], question: null, done: null };
// The sync line when there is nothing to show (step 17.4e): no hold, no notice accepted yet, or no usable folder.
const NO_SYNC = { ok: true, state: 'off', text: null, canPause: false, canResume: false };

const typed = (v) => typeof v === 'string' && v.length <= MAX_TYPED;

// step 17.3b.5: the five line flows. The window sends the node's log name, the address, the code, the way of the
// file (make a new one or send a signed one) and the reason; a file or a folder is the one chosen in a native box
// (`files`, held in the main process), never anything the window typed.
const LINE_KINDS = ['propose', 'cosign', 'accept', 'withdraw', 'cut'];
const SEARCH_GROUPS = ['own', 'replicated', 'halls']; // step S1: the groups of the search results
const REASON_LIMIT = 120;
const MADE_FILE = { propose: 'proposal.json', accept: 'acceptance.json' };

// The command and the texts for its code prompt, or the refusal. `fields` is read only for the keys of its kind.
function sessionRequest(folder, kind, fields, files = {}) {
  const isObject = fields !== null && typeof fields === 'object' && !Array.isArray(fields);
  const own = (key) => (isObject && Object.hasOwn(fields, key) ? fields[key] : undefined);
  if (kind === 'forget') return { args: ['--data', folder, 'slips', 'forget'], answers: [] };
  if (kind !== 'checkin' && kind !== 'witness' && !LINE_KINDS.includes(kind)) return { refusal: { ...REFUSED } };
  const name = own('name');
  if (typeof name !== 'string' || !NODE_LOG_NAME.test(name)) return { refusal: { ok: false, error: NOT_A_NODE } };
  const address = own('address');
  const code = own('code');
  if (!typed(address) || !typed(code)) return { refusal: { ...REFUSED } };
  // The command line reads "--data <folder>" from anywhere in its arguments, so a typed value that starts with "--"
  // could be read as an option. Such an address or message is refused as a value, in the command line's own words,
  // before any command starts. A single "-" is an ordinary character.
  if (address.startsWith('--')) return { refusal: { ok: false, error: '--address needs a value' } };
  if (kind === 'checkin') return { args: ['--data', folder, 'checkin', name, '--address', address], answers: [code] };
  if (LINE_KINDS.includes(kind)) {
    const base = ['--data', folder, 'line', kind, name];
    if (kind === 'cosign') {
      if (typeof files.file !== 'string') return { refusal: { ...REFUSED } };
      return { args: [...base, files.file, '--address', address], answers: [code], files: ['file'] };
    }
    if (kind === 'propose' || kind === 'accept') {
      const mode = own('mode');
      if (mode === 'make') {
        if (typeof files.saveFolder !== 'string' || files.saveConfirmed !== true) return { refusal: { ...REFUSED } };
        const file = path.join(files.saveFolder, MADE_FILE[kind]);
        return {
          args: [...base, '--address', address, '--out', file], answers: [code], files: ['saveFolder', 'saveConfirmed'],
        };
      }
      if (mode === 'send') {
        if (typeof files.file !== 'string') return { refusal: { ...REFUSED } };
        return { args: [...base, '--address', address, '--send', files.file], answers: [code], files: ['file'] };
      }
      return { refusal: { ...REFUSED } };
    }
    // withdraw and cut: the reason is typed on the form, at most 120 characters; a cut needs one
    const reason = own('reason');
    if (!typed(reason) || [...reason].length > REASON_LIMIT) return { refusal: { ...REFUSED } };
    if (kind === 'cut' && reason.trim() === '') return { refusal: { ...REFUSED } };
    return { args: [...base, '--address', address], answers: [code], reason: reason.trim() };
  }
  const nodeId = own('nodeId');
  const word = own('word');
  const message = own('message');
  if (typeof nodeId !== 'string' || !NODE_ID_TEXT.test(nodeId)) return { refusal: { ok: false, error: NOT_A_NODE_ID } };
  if ((word !== 'real' && word !== 'not-real') || !typed(message)) return { refusal: { ...REFUSED } };
  if (message.startsWith('--')) return { refusal: { ok: false, error: '--message needs a value' } };
  const flag = word === 'real' ? '--real' : '--not-real';
  return {
    args: ['--data', folder, 'witness', name, nodeId, flag, '--message', message, '--address', address],
    answers: [code],
  };
}

const sessionReply = (state) => ({ ok: true, ...state, lines: state.lines.filter((l) => !ENTRY_LINE.test(l)) });

// A 64-character id in a line is shown as its first four and last four characters, as in sheet frame 2 ("3fa9…c21e").
const shortIds = (line) => line.replace(/\b[0-9a-f]{64}\b/g, (id) => `${id.slice(0, 4)}…${id.slice(-4)}`);

function copySignalFields(fields) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return fields;
  const copy = {};
  for (const key of SIGNAL_KEYS) if (Object.hasOwn(fields, key)) copy[key] = fields[key];
  return copy;
}

// `showOpenDialog(options)` is the native folder picker (supplied by main.js). `defaultFolder` is the app's default
// data folder. `service` is swappable for tests.
export function createHandlers({
  userDataDir, defaultFolder, showOpenDialog, homeDir = homedir(), pick = createPickHolder(),
  attach = createAttachmentHolder(), runCommand = run, sessionSettleMs = 5000,
  // The base of a base folder (step 17.4.4): held in the main process. `onBaseMode` is told when a base was
  // opened, so that the window can take the size of a base screen (800 x 480).
  baseHold = createBaseHold({ showOpenDialog }), onBaseMode = () => {},
  // Screens step: told, in the main process only, which identity or which base this window shows, so that
  // the window title can say whose it is. Nothing of it goes to the page.
  onTitle = () => {},
  // Restoring an identity from a backup (step D): held in the main process, which keeps the chosen folder
  identityHold = createIdentityHold({ showOpenDialog }),
  // The automatic sync (step 17.4e): held in the main process, which is the only place that gives one. With none
  // (the default) the window is told "off" and nothing starts.
  syncHold = null,
  // writes text to the clipboard (supplied by main.js); the default has none, so a copy fails plainly
  copyToClipboard = () => { throw new Error('no clipboard'); },
  service = {
    appStatus, appInit, appListNodes, appRegisterNode, appCheckRegisterField, appShowNode,
    appCheckSignalField, appListSuccessorChoices, appPostSignal, appExportBackup, appImportBackup,
    appLibraryView, appLibrarySetOn, appLibrarySetNode, appPlacesView, appNodeId,
    appReplicatedView, appReplicateNode, appStopReplicating, appSetLibraryReplicated, appRefreshReplicated,
    appBases, appBaseView, appShowCopy, appShowReplicatedRow, appDescribeNode, appOpenFound,
    appOpenFoundWith,
    appDesignsView, appSaveDesign, appPointer, appSaveDesignFile, appSaveOwnDesignFile, appSaveOwnSignalFile,
  },
  // Where a refresh of the replicated nodes goes (step 17.3b.3, user decision 1 A): no network unless one is given.
  // main.js gives the real one; the tests give the local test network, as the sync tests do (rule 25; B12, 17.5d.2d).
  network = {},
}) {
  const settingsFile = settingsFilePath(userDataDir);
  const pickState = pick.state;
  let choosingFile = false; // one file picker at a time (step 17.1g)
  let session = null; // the one command of check in, witness or forget that runs (or ran last), step 17.2
  let sessionStarting = false; // a start is beginning (sync is being stopped): no second start runs beside it (A8)
  let roomIds = []; // the node ids of the rows last listed from the room; sent to the window only by "witness-target"
  let roomOwn = []; // C4 (F28): which of those rows are the steward's own nodes
  let baseIds = []; // the Base IDs of the bases last listed, never sent to the window (step 17.3b.4)
  // The rows of the last search: { id, name, own, listed }, by their number; the node ids never go to the window.
  let searchRows = [];
  // Runs one command of the core with no terminal and gathers what it prints into `out`; `extra` adds what the
  // command may tell its caller (step 17.5b). A folder that cannot be used says so as a refusal of the command does.
  async function runQuiet(args, out, extra = {}) {
    const io = {
      out: (t) => out.push(String(t)), err: (t) => out.push(String(t)), isTerminal: false,
      ask: async () => '', inputEnded: () => true, ...extra,
    };
    try {
      return await runCommand(args, io);
    } catch {
      out.push(`Error: ${DATA_FOLDER_UNUSABLE}\n`);
      return 1;
    }
  }
  // The search reads through the store the app already holds open and never opens the data folder itself (step M,
  // finding M9): the open check-in's store while one lasts, else the shared store of a running sync, else (nothing is
  // open) the command opens the folder as before. Nothing is stopped and nothing is refused for the search.
  // Step M4: the check-in's store is read as a lease the check-in waits for before it closes the store, and the
  // shared store of sync is looked up inside the search's own turn, so a stop of sync asked before it cannot leave it
  // on a closed store; with neither open the command opens the folder inside the turn.
  async function runSearch(folder, args, out, extra = {}) {
    if (session !== null && session.state().running) {
      const leased = await session.withStore((store) => runQuiet(args, out, { ...extra, useStore: store }));
      if (leased.used) return leased.result;
    }
    return exclusive(() => {
      const shared = sharedStoreFor(folder);
      return runQuiet(args, out, shared === null ? extra : { ...extra, useStore: shared });
    });
  }
  // The file or folder the steward chose for a line flow (step 17.3b.5): held here, never sent to the window.
  // `saveFolder` waits for the answer to "Save the file in this folder?" (`saveConfirmed`); `file` is the file opened.
  let lineFiles = {};
  let choosingLineFile = false; // one box at a time
  // The designs of the last view of the tab "designs" (step 17.4c): the log names, design ids and node names of
  // its rows, held here and never sent to the window. An act names a row by its number in the last view.
  let designRefs = { own: [], kept: [], nodes: [] };
  let choosingDesignFolder = false; // one box at a time
  // A window that closes or a folder that changes stops a running session first (step 17.4e): it ends and lets go of
  // the folder before sync is closed.
  syncHold?.setSessionStopper(async () => {
    if (session !== null && session.state().running) {
      session.stop();
      await session.settle();
    }
  });

  // The folder in use: the remembered one, else the default. `problem` is set when the settings file exists but
  // cannot be used; there is then no folder in use, so nothing can start a second identity by mistake.
  function inUse() {
    const { folder, problem } = readFolder(settingsFile);
    if (problem !== null) return { folder: null, problem, damaged: true };
    return { folder: folder ?? defaultFolder, problem: null, damaged: false };
  }

  // Where the folder picker opens: the folder in use, or its nearest existing parent when it is not made yet.
  // There is none while the settings are damaged. Nothing is created.
  function pickerStart() {
    const { folder } = inUse();
    if (folder === null) return undefined;
    let here = folder;
    while (folderStatus(here) !== 'ok') {
      const up = path.dirname(here);
      if (up === here) return undefined;
      here = up;
    }
    return here;
  }

  // The folder to work in, or the plain refusal when there is none: damaged settings, or a chosen folder that is
  // gone. A missing default folder is fine; the core creates it when an identity is made.
  function workFolder() {
    const { folder, damaged } = inUse();
    if (damaged) return { refusal: { ok: false, error: DAMAGED_INIT } };
    if (folder !== defaultFolder && folderStatus(folder) !== 'ok') {
      return { refusal: { ok: false, error: MISSING_CHOSEN_FOLDER_APP } };
    }
    return { folder };
  }

  // The folder for a backup request. A damaged settings file keeps its own sentence; a remembered folder that is gone gets the
  // plain sentence instead, because no reply of these two requests may hold a path.
  function backupFolder() {
    const { folder, refusal } = workFolder();
    if (refusal === undefined) return { folder };
    return { refusal: refusal.error === DAMAGED_INIT ? refusal : { ok: false, error: DATA_FOLDER_UNUSABLE } };
  }

  // One pick at a time (extended by), from the moment a dialog opens until the user answers yes or no and the work is
  // done: a new pick is refused, not queued. A pick that waits for its answer is "held"; a new pick then gets its own sentence.
  // However a pick ends, the state is freed. An error nobody planned for is the plain sentence.
  // `check(folder)` refuses a folder before the question (order of checks); a refusal holds nothing.
  async function runPick(kind, { before, dialog, check }) {
    if (pickState.phase === 'held') return { ok: false, error: PICK_WAITING };
    if (pickState.phase !== 'idle') return { ok: false, error: BACKUP_BUSY };
    let context;
    if (before) {
      const early = before();
      if (early.refusal) return early.refusal;
      context = early.context;
    }
    pickState.token += 1;
    const token = pickState.token;
    pickState.phase = 'dialog';
    try {
      let picked;
      try {
        picked = await showOpenDialog(dialog());
      } catch (e) {
        if (kind === 'data') return { ok: false, error: PICKER_NOT_OPENED_APP };
        throw e;
      }
      if (pickState.token !== token) return { ok: true, canceled: true };
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
      const folder = picked.filePaths[0];
      const refusal = check(folder, context);
      if (refusal) return refusal;
      pickState.held = { kind, folder };
      pickState.phase = 'held';
      return { ok: true, pending: true, folder: shownFolder(folder, homeDir) };
    } catch {
      return { ok: false, error: DATA_FOLDER_UNUSABLE };
    } finally {
      if (pickState.token === token && pickState.phase === 'dialog') pickState.phase = 'idle';
    }
  }

  // What each pick is for, run when the user answers yes. The refusal checks run again first, because the folder may have
  // changed since it was picked (order of checks, d).
  function dataRefusal(folder) {
    if (folderStatus(folder) !== 'ok') return { ok: false, error: NOT_A_FOLDER };
    if (hasOnlyOtherFiles(folder)) return { ok: false, error: NO_IDENTITY_FOLDER };
    return null;
  }

  function exportRefusal(destination, dataFolder) {
    return isInside(destination, dataFolder) ? { ok: false, error: BACKUP_INSIDE } : null;
  }

  async function useHeldPick({ kind, folder }) {
    if (kind === 'data') {
      const refusal = dataRefusal(folder);
      if (refusal) return refusal;
      await syncHold?.closeAll(); // sync stops and the old folder is let go before the folder changes (step 17.4e)
      try {
        saveFolder(settingsFile, folder);
      } catch {
        return { ok: false, error: CHOICE_NOT_SAVED_APP };
      }
      return { ok: true, canceled: false, folder };
    }
    const { folder: dataFolder, refusal: unusable } = backupFolder();
    if (unusable) return unusable;
    if (kind === 'export') {
      const refusal = exportRefusal(folder, dataFolder);
      if (refusal) return refusal;
      return cleanReply(await service.appExportBackup(dataFolder, folder));
    }
    const names = backupFileNames(folder);
    if (names.length === 0) return { ok: false, error: NO_BACKUP_FILES };
    return cleanReply(await service.appImportBackup(dataFolder, orderBackupFiles(names).map((n) => path.join(folder, n))));
  }

  return {
    'angx:get-folder': async () => {
      const { folder, problem } = inUse();
      // `shown` is the text the footer draws (a); the full path stays for the window's logic and is never drawn.
      const shown = folder === null ? null : shownFolder(folder, homeDir);
      return { ok: true, folder, shown, isDefault: folder === defaultFolder, settingsFile, problem };
    },

    'angx:use-default-folder': async () => {
      await syncHold?.closeAll(); // sync stops and the old folder is let go before the folder changes (step 17.4e)
      try {
        saveFolder(settingsFile, defaultFolder);
      } catch {
        return { ok: false, error: CHOICE_NOT_SAVED_APP };
      }
      return { ok: true, folder: defaultFolder, shown: shownFolder(defaultFolder, homeDir) };
    },

    // The data folder: the dialog's answer is held, and saved only when the user answers yes.
    'angx:choose-folder': () => runPick('data', {
      dialog: () => {
        const start = pickerStart();
        return {
          title: 'Choose or create an empty folder for angx data',
          properties: ['openDirectory', 'createDirectory'],
          ...(start === undefined ? {} : { defaultPath: start }),
        };
      },
      check: dataRefusal,
    }),

    'angx:status': async () => {
      const { folder, damaged } = inUse();
      if (damaged) return { ok: true, state: 'settings-damaged' };
      // A missing default folder is normal on a first start; only a folder the user chose can be "missing".
      if (folder !== defaultFolder && folderStatus(folder) !== 'ok') return { ok: true, state: 'folder-missing', folder };
      const reply = await service.appStatus(folder);
      if (reply?.ok === true && typeof reply.identity === 'string') onTitle({ identity: reply.identity });
      return reply;
    },

    'angx:init': async (clientType) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appInit(folder, typeof clientType === 'string' ? clientType : undefined);
    },

    // A base (step 17.4.4): one channel. The window sends a verb from a fixed set and typed text; the folder
    // is the one in use, never a path from the window; the main process holds the base, its room and the seed of a
    // new base.
    'angx:base': async (verb, fields) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      const reply = cleanReply(await baseHold.act(folder, verb, fields));
      if (verb === 'open' && reply?.ok === true) onBaseMode();
      if (reply?.ok === true && typeof reply.name === 'string') onTitle({ baseName: reply.name });
      return reply;
    },

    // Restore an identity (step D): one channel, a verb from a fixed set and typed text. The data folder is the
    // one in use, never a path from the window; the seed is typed text that the hold uses once and keeps nowhere.
    'angx:identity-restore': async (verb, fields) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return cleanReply(await identityHold.act(folder, verb, fields));
    },

    'angx:list-nodes': async () => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appListNodes(folder);
    },

    // The library (step 9.9). The window sends nothing, one answer, or a node's log name and one answer; the
    // folder is always the one in use. A name that is not text reaches the core as no name, which it refuses in its
    // own words.
    'angx:library-view': async () => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appLibraryView(folder);
    },

    'angx:library-set-on': async (on) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appLibrarySetOn(folder, on);
    },

    'angx:library-set-node': async (name, inLibrary) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appLibrarySetNode(folder, typeof name === 'string' ? name : undefined, inLibrary);
    },

    // One node for the node view. The window sends only the node's log name; the folder is always the one in use.
    // A name that is not text reaches the core as no name, which it refuses in its own words.
    'angx:show-node': async (name) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appShowNode(folder, typeof name === 'string' ? name : undefined);
    },

    // Typed form text only: the field, the value and the log. It needs no folder.
    'angx:check-register-field': async (field, value, log) => service.appCheckRegisterField(field, value, log),

    'angx:register-node': async (fields) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appRegisterNode(folder, fields);
    },

    // Typed form text only: the field and the value (item 1). It needs no folder, and nothing else is passed on.
    'angx:check-signal-field': async (field, value) => service.appCheckSignalField(field, value),

    // The nodes a retiring node may name as its successor (item 3). Only the node's log name is sent; a name that is not
    // text reaches the core as no name, which it refuses in its own words.
    'angx:list-successor-choices': async (name) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appListSuccessorChoices(folder, typeof name === 'string' ? name : undefined);
    },

    // Posts a signal (item 2). The handler copies only the own keys signal_type, message and successor into a new object;
    // anything else the window sent is dropped here. A `fields` value that is not an object is passed on as it is, so the
    // core gives its own sentence.
    'angx:post-signal': async (name, fields) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      // A held file (step 17.1g) goes in only when the window says attach:true, and then it is the file this process
      // holds, never bytes or a path from the window. clean:true is the steward's yes to the hidden-details question.
      // Without attach:true a held file is let go, so it can never ride on a later post unseen.
      const isObject = fields !== null && typeof fields === 'object' && !Array.isArray(fields);
      const own = (key) => (isObject && Object.hasOwn(fields, key) ? fields[key] : undefined);
      const extra = [];
      if (own('attach') === true) {
        const bytes = attach.current();
        if (bytes === null) return { ok: false, error: FILE_UNREADABLE };
        extra.push({ bytes, clean: own('clean') === true });
      } else {
        attach.drop();
      }
      const logName = typeof name === 'string' ? name : undefined;
      const reply = await service.appPostSignal(folder, logName, copySignalFields(fields), ...extra);
      if (reply && reply.ok === true && extra.length > 0) attach.drop();
      return reply;
    },

    // The file picker for the attach part (step 17.1g): it opens here and the window sends nothing. The path never
    // reaches the window; it is told the file's name and the approved sentences. One picker at a time.
    'angx:choose-attachment': async () => {
      if (choosingFile) return { ok: true, canceled: true };
      choosingFile = true;
      try {
        const picked = await showOpenDialog({ properties: ['openFile'] });
        if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
        const { view, bytes } = inspectAttachment(picked.filePaths[0]);
        if (bytes === null) attach.drop();
        else attach.hold(bytes);
        return view;
      } finally {
        choosingFile = false;
      }
    },

    'angx:drop-attachment': async () => {
      attach.drop();
      return { ok: true };
    },

    // Check in, witness and forget (step 17.2). One command at a time; a start while one runs gives the state of
    // the one that runs. The reply is the state: lines, the one question that waits, and the end.
    'angx:session-start': async (kind, fields) => {
      if (session !== null && session.state().running) return sessionReply(session.state());
      // a second start while the first is still beginning (a double click) is told the state and starts nothing (A8)
      if (sessionStarting) return session === null ? { ...EMPTY_SESSION } : sessionReply(session.state());
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      const request = sessionRequest(folder, kind, fields, lineFiles);
      if (request.refusal) return request.refusal;
      sessionStarting = true;
      try {
        // the file or folder chosen is used once: the next flow chooses its own
        const used = request.files ?? [];
        lineFiles = Object.fromEntries(Object.entries(lineFiles).filter(([key]) => !used.includes(key)));
        // The command opens the data folder itself, so sync stops and the store is closed first; sync starts again by
        // itself when the session ends in any way (step 17.4e, user 2026-12-01).
        await syncHold?.sessionBegin(folder);
        session = createSession({
          run: runCommand, args: request.args, answers: request.answers, reason: request.reason,
          settleMs: sessionSettleMs, onEnd: () => { void syncHold?.sessionEnd(); },
        });
      } finally {
        sessionStarting = false;
      }
      return sessionReply(await session.settle());
    },

    'angx:session-state': async () => (session === null ? { ...EMPTY_SESSION } : sessionReply(session.state())),

    // Only what the waiting question takes (yes, no, see <a row>, a number shown, an empty line); anything else is the
    // plain "not yes or no" sentence and the question stays.
    'angx:session-answer': async (text) => {
      if (session === null || session.answer(text).ok !== true) return { ok: false, error: NOT_YES_OR_NO };
      return sessionReply(await session.settle());
    },

    'angx:session-end': async () => {
      if (session === null) return { ...EMPTY_SESSION };
      session.stop();
      return sessionReply(await session.settle());
    },

    // "copy node id" (W2): the window sends only the node's log name. The whole id is public, and still it goes from
    // the core to the clipboard here and never into a reply: the window is told only whether it was copied.
    'angx:copy-node-id': async (name) => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      const reply = await service.appNodeId(folder, typeof name === 'string' ? name : undefined);
      if (reply.ok !== true) return reply;
      try {
        copyToClipboard(reply.nodeId);
      } catch {
        return { ok: true, copied: false };
      }
      return { ok: true, copied: true };
    },

    // The room of the base the steward is checked in at (step 17.3b.2). The command line's check-in
    // offers a browser to the session while the check-in lasts; the window asks for the list, opens a row
    // or replicates it, always by the
    // row's number. The node ids of the rows stay here, in the main process.
    'angx:room': async (action, index) => {
      if (!['list', 'open', 'replicate', 'witness-target', 'search'].includes(action)) return { ...REFUSED };
      // step S3: `search` is the one word whose second argument is the filter of the boxes, not a row number
      if (action === 'search') {
        const f = index;
        const isObject = f !== null && typeof f === 'object' && !Array.isArray(f);
        if (!isObject || !typed(f.text) || !['any', 'operational', 'commons'].includes(f.log) || !typed(f.type)
          || (f.type !== 'any' && !/^[a-z]{1,40}$/.test(f.type))) return { ...REFUSED };
      }
      const browser = session !== null && session.state().running ? session.browser() : null;
      if (browser === null) {
        roomIds = [];
        return { ok: true, offered: false };
      }
      if (action === 'list') {
        const got = await browser.list();
        if (!got.ok) {
          roomIds = [];
          return { ok: true, offered: true, sentence: got.sentence };
        }
        roomIds = got.rows.map((r) => r.id);
        roomOwn = got.rows.map((r) => r.own === true);
        // C4: `own` only on the steward's own node (F27); `baseNamed: false` only when no name is held (F26)
        const rows = got.rows.map((r, i) => (
          { index: i, name: r.name, line: r.line, ...(r.own === true ? { own: true } : {}) }
        ));
        const reply = { ok: true, offered: true, rows };
        if (typeof got.baseName === 'string') reply.baseName = got.baseName;
        if (got.baseNamed === false) reply.baseNamed = false;
        return reply;
      }
      if (action === 'search') {
        // the rows that match the words, the type and the log, from the list already read; each keeps its number in
        // the whole list, so open, replicate and witness name the same node as before; no id leaves
        const found = await browser.search({ text: index.text, type: index.type, log: index.log });
        if (found === null || found.ok !== true) return { ok: false, error: NOTHING_CHANGED };
        return {
          ok: true, offered: true,
          rows: found.rows.map((r) => ({
            index: r.at, name: r.name, line: r.line, ...(r.own === true ? { own: true } : {}),
          })),
        };
      }
      if (!Number.isInteger(index) || index < 0 || index >= roomIds.length) {
        return { ok: false, error: NOTHING_CHANGED };
      }
      if (action === 'witness-target') {
        // C4 (F28): the public id of another steward's node, for the witness form; never the steward's own
        if (roomOwn[index] === true) return { ok: false, error: NOTHING_CHANGED };
        return { ok: true, offered: true, nodeId: roomIds[index] };
      }
      if (action === 'open') {
        const got = await browser.open(roomIds[index]);
        return got.ok ? { ok: true, offered: true, node: got.node }
          : { ok: true, offered: true, sentence: got.sentence };
      }
      const got = await browser.replicate(roomIds[index]);
      return got.ok ? { ok: true, offered: true, done: true } : { ok: true, offered: true, sentence: got.sentence };
    },

    // The privacy notice (step 17.4d): `view` gives the core's own title and sentences and whether the notice was
    // read for the folder in use; `accept` remembers that it was, in the settings folder (never in a data folder). The
    // window sends one fixed word and gets no path back.
    'angx:privacy': async (word) => {
      if (word !== 'view' && word !== 'accept') return { ...REFUSED };
      const { folder, damaged } = inUse();
      if (damaged) return { ok: false, error: NOTHING_CHANGED };
      const file = privacyFilePath(userDataDir);
      if (word === 'accept') {
        try {
          acceptNotice(file, folder);
        } catch {
          return { ok: false, error: NOTHING_CHANGED };
        }
        return { ok: true, accepted: true };
      }
      return {
        ok: true, accepted: noticeAccepted(file, folder), title: NOTICE_TITLE,
        lines: [...NOTICE_LINES], baseLines: [...BASE_NETWORK_LINES],
        groups: NOTICE_GROUPS.map((g) => ({ heading: g.heading, lines: [...g.lines] })), // 17.6: four small headings
      };
    },

    // The sync line of the bar (step 17.4e): one fixed word, `view`, `pause` or `resume`. `view` also starts sync
    // when it should run: the notice was accepted for the folder, the folder holds an identity of a steward and is not
    // paused. The reply is the state, the core's sentence for it and which button is offered; never a path.
    'angx:sync': async (word) => {
      if (word !== 'view' && word !== 'pause' && word !== 'resume') return { ...REFUSED };
      if (syncHold === null) return word === 'view' ? { ...NO_SYNC } : { ok: false, error: NOTHING_CHANGED };
      const { folder, damaged } = inUse();
      if (damaged) return { ...NO_SYNC };
      if (word === 'pause') return syncHold.pause(folder);
      if (word === 'resume') return syncHold.resume(folder);
      if (!noticeAccepted(privacyFilePath(userDataDir), folder)) return { ...NO_SYNC };
      return syncHold.ensure(folder);
    },

    // The tab "replicated" (step 17.3b.3): one channel, a fixed set of words. The only way the window reaches the
    // network is `refresh`, and only because the steward pressed it (user decision 1 A).
    'angx:replicated': async (action, first, second) => {
      if (!['view', 'replicate', 'stop', 'library', 'refresh', 'open-copy', 'open-row', 'describe'].includes(action)) {
        return { ...REFUSED };
      }
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      switch (action) {
        case 'view': return service.appReplicatedView(folder);
        // C4: a copy held here opens read-only (F17); the description of a node id held here (F31)
        case 'open-copy': return service.appShowCopy(folder, first);
        case 'open-row': return service.appShowReplicatedRow(folder, first); // step M (M7): by the row's number
        case 'describe': return service.appDescribeNode(folder, first);
        case 'replicate': return service.appReplicateNode(folder, typeof first === 'string' ? first : undefined);
        case 'stop': return service.appStopReplicating(folder, first);
        case 'library': return service.appSetLibraryReplicated(folder, first, second);
        default: return service.appRefreshReplicated(folder, network);
      }
    },

    // The tab "designs" (step 17.4c): one channel, a fixed set of words. The window sends an action word, a row's
    // number (own designs, kept designs and nodes are numbered by the last `view`), typed form text and one answer. Log
    // names, design ids and node names stay here; the folder for "save the file" is chosen in a native box and comes
    // back only as shown text. The one act that reaches the network is `save-file`, and only when pressed.
    'angx:designs': async (action, first, second, third, fourth) => {
      if (!DESIGN_ACTIONS.includes(action)) return { ...REFUSED };
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      const nothing = { ok: false, error: NOTHING_CHANGED };
      const rowOf = (list, index) => (
        Number.isInteger(index) && index >= 0 && index < list.length ? list[index] : undefined
      );
      if (action === 'view') {
        const got = await service.appDesignsView(folder);
        if (!got.ok) {
          designRefs = { own: [], kept: [], nodes: [] };
          return cleanReply(got);
        }
        designRefs = {
          own: got.own.map((d) => ({ name: d.name, id: d.designId, versions: d.versions })),
          kept: got.kept.map((d) => d.id),
          nodes: got.nodes.map((n) => n.name),
        };
        return {
          ok: true,
          own: got.own.map((d, index) => ({
            index, description: d.description, domain: d.domain, openToPointers: d.openToPointers,
            source: d.source, valid: d.valid, versions: d.versions, entries: d.entries,
          })),
          kept: got.kept.map((d, index) => ({
            index, description: d.description, domain: d.domain, openToPointers: d.openToPointers,
            hasFile: d.hasFile, valid: d.valid, pointed: d.pointed,
          })),
          nodes: got.nodes.map((n, index) => ({ index, description: n.description })),
        };
      }
      if (action === 'save') {
        // `first`: { index (null for a new design), description, domain, open_to_pointers, source, attach, clean }.
        // Only those keys are read. A held file goes in only when the window says attach:true, and then it is the
        // file this process holds; without it a held file is let go, so it can never ride on a later save unseen.
        if (first === null || typeof first !== 'object' || Array.isArray(first)) return { ...REFUSED };
        const own = (key) => (Object.hasOwn(first, key) ? first[key] : undefined);
        const texts = {};
        for (const key of ['description', 'domain', 'open_to_pointers', 'source']) {
          const value = own(key) ?? (key === 'source' ? '' : undefined);
          if (!typed(value)) return { ...REFUSED };
          texts[key] = value;
        }
        const index = own('index');
        let name = null;
        if (index !== null && index !== undefined) {
          const row = rowOf(designRefs.own, index);
          if (row === undefined) return nothing;
          name = row.name;
        }
        const extra = [];
        if (own('attach') === true) {
          const bytes = attach.current();
          if (bytes === null) return { ok: false, error: FILE_UNREADABLE };
          extra.push({ bytes, clean: own('clean') === true });
        } else {
          attach.drop();
        }
        const reply = await service.appSaveDesign(folder, name, texts, ...extra);
        if (reply && reply.ok === true && extra.length > 0) attach.drop();
        return cleanReply(reply);
      }
      if (action === 'pointer') {
        // first: the verb; second: a kept design's number; third: a node's number; fourth: the message
        if (!['check', 'post', 'take-back-check', 'take-back'].includes(first)) return { ...REFUSED };
        const id = rowOf(designRefs.kept, second);
        if (id === undefined) return nothing;
        const posting = first === 'check' || first === 'post';
        const node = posting ? rowOf(designRefs.nodes, third) : undefined;
        if (posting && node === undefined) return nothing;
        const message = fourth === undefined ? '' : fourth;
        if (!typed(message)) return { ...REFUSED };
        return cleanReply(await service.appPointer(folder, first, id, node, posting ? message : undefined));
      }
      if (action === 'save-file') {
        const id = rowOf(designRefs.kept, first);
        if (id === undefined) return nothing;
        if (choosingDesignFolder) return { ok: true, canceled: true };
        choosingDesignFolder = true;
        try {
          const picked = await showOpenDialog({
            title: 'Choose the folder for the file', properties: ['openDirectory', 'createDirectory'],
          });
          if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
          const chosen = picked.filePaths[0];
          const reply = await service.appSaveDesignFile(folder, id, chosen, network);
          // the file is named by its fingerprint, which the window never draws: the line shows the folder chosen
          if (reply.ok === true && typeof reply.path === 'string') {
            return { ok: true, path: shownFolder(chosen, homeDir) };
          }
          return cleanReply(reply);
        } finally {
          choosingDesignFolder = false;
        }
      }
      // C2 (F17): the text a node says it is built from goes to the clipboard here, read again from the
      // core by the node's log name; the window never sends the text back.
      if (action === 'copy-built-from') {
        if (typeof first !== 'string' || !/^(op|cm)\/[0-9]+$/.test(first)) return nothing;
        const got = await service.appShowNode(folder, first);
        const text = got?.ok === true ? got.node?.registration?.builtFrom : undefined;
        if (typeof text !== 'string' || text === '') return nothing;
        try {
          copyToClipboard(text);
        } catch {
          return { ok: true, copied: false };
        }
        return { ok: true, copied: true };
      }
      // C2: the file of an own design's version, or of an own node's signal, saved from the own drive. The
      // design is a row number of the last view, the signal a node's log name and its number; the folder is
      // chosen in a native box and comes back only as shown text, as for a kept design.
      if (action === 'save-own-file' || action === 'save-signal-file') {
        const ownDesign = action === 'save-own-file';
        const target = ownDesign ? rowOf(designRefs.own, first)?.name : first;
        const known = ownDesign
          ? Number.isInteger(second) && second >= 0 && second < (rowOf(designRefs.own, first)?.versions ?? 0)
          : typeof first === 'string' && /^(op|cm)\/[0-9]+$/.test(first) && Number.isInteger(second) && second >= 1;
        if (target === undefined || !known) return nothing;
        if (choosingDesignFolder) return { ok: true, canceled: true };
        choosingDesignFolder = true;
        try {
          const picked = await showOpenDialog({
            title: 'Choose the folder for the file', properties: ['openDirectory', 'createDirectory'],
          });
          if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
          const chosen = picked.filePaths[0];
          const reply = ownDesign
            ? await service.appSaveOwnDesignFile(folder, target, second, chosen)
            : await service.appSaveOwnSignalFile(folder, target, second, chosen);
          if (reply.ok === true && typeof reply.path === 'string') {
            return { ok: true, path: shownFolder(chosen, homeDir) };
          }
          return cleanReply(reply);
        } finally {
          choosingDesignFolder = false;
        }
      }
      // copy-id: the id goes from here to the clipboard and never into a reply
      if (first !== 'own' && first !== 'kept') return { ...REFUSED };
      const row = first === 'own' ? rowOf(designRefs.own, second)?.id : rowOf(designRefs.kept, second);
      if (row === undefined) return nothing;
      try {
        copyToClipboard(row);
      } catch {
        return { ok: true, copied: false };
      }
      return { ok: true, copied: true };
    },

    // The bases of the places tab and the base view (step 17.3b.4): by number, the Base IDs stay here. The
    // lines of the view are the command line's own (src/base-view.js); a Base ID in them is shown short, as in
    // the sheet.
    'angx:bases': async (action, index) => {
      if (action !== 'list' && action !== 'open' && action !== 'witness-target') return { ...REFUSED };
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      if (action === 'list') {
        const got = await service.appBases(folder);
        if (!got.ok) {
          baseIds = [];
          return cleanReply(got);
        }
        baseIds = got.bases.map((b) => b.id);
        return { ok: true, bases: got.bases.map((b, i) => ({ index: i, name: b.name })) };
      }
      if (!Number.isInteger(index) || index < 0 || index >= baseIds.length) {
        return { ok: false, error: NOTHING_CHANGED };
      }
      const got = await service.appBaseView(folder, baseIds[index]);
      if (action === 'witness-target') {
        // screens step (USER DECISION 5 B): the public Base ID for the witness form, only for a base the steward
        // holds a slip from (the command line needs that slip to know the id is a base)
        if (got.ok && got.slipHere === true) return { ok: true, baseId: baseIds[index] };
        return { ok: false, error: NOTHING_CHANGED };
      }
      return got.ok ? { ...got, lines: got.lines.map(shortIds) } : cleanReply(got);
    },

    // The search tab (step 17.5b, and the user's answers of 2026-12-01; it replaces `angx:query`): one channel, a
    // fixed set of words. `run` turns the box and the three choices into the command line's own options and asks the
    // same code as `angx query`; the rows come back as numbers and lines, the node ids stay here. `open` shows one row
    // with the command line's `show node`; `replicate` puts that node on the list to replicate, only for a node that is
    // neither the steward's own nor already on the list. It reads only the copies held; nothing is sent.
    'angx:search': async (action, fields) => {
      if (!['run', 'open', 'replicate'].includes(action)) return { ...REFUSED };
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      if (action !== 'run') {
        const row = Number.isInteger(fields) ? searchRows[fields] : undefined;
        if (row === undefined) return { ok: false, error: NOTHING_CHANGED };
        const allowed = !row.own && !row.listed;
        if (action === 'replicate') {
          if (!allowed) return { ok: false, error: NOTHING_CHANGED };
          const done = await service.appReplicateNode(folder, row.id);
          if (done.ok === true) row.listed = true;
          return done.ok === true ? { ok: true } : cleanReply(done);
        }
        // step S4: an own node gives its log name, any other the read-only copy view; never the plain text of
        // `show node`, and never the node's id
        let got = null;
        if (session !== null && session.state().running) {
          const leased = await session.withStore((store) => service.appOpenFoundWith(store, folder, row.id));
          if (leased.used) got = leased.result;
        }
        if (got === null) got = await service.appOpenFound(folder, row.id);
        if (got.ok !== true) return cleanReply(got);
        return got.kind === 'own' ? { ok: true, kind: 'own', name: got.name }
          : { ok: true, kind: 'copy', node: got.node, replicable: allowed };
      }
      const isObject = fields !== null && typeof fields === 'object' && !Array.isArray(fields);
      const get = (k) => (isObject && Object.hasOwn(fields, k) ? fields[k] : undefined);
      const [text, log, witnessed, type] = ['text', 'log', 'witnessed', 'type'].map(get);
      if (!typed(text) || !['any', 'operational', 'commons'].includes(log)
        || !['any', 'witnessed', 'not witnessed'].includes(witnessed) || !typed(type)
        || (type !== 'any' && !/^[a-z]{1,40}$/.test(type)) || text.trim().startsWith('--')) return { ...REFUSED };
      const args = ['--data', folder, 'query'];
      if (log !== 'any') args.push('--log', log);
      if (type !== 'any') args.push('--type', type);
      if (text.trim() !== '') args.push('--text', text.trim());
      if (witnessed !== 'any') args.push(witnessed === 'witnessed' ? '--witnessed' : '--not-witnessed');
      const out = [];
      let told = null;
      const code = await runSearch(folder, args, out, {
        answering: answeredBases(folder), onRows: (rows, bases) => { told = { rows, bases }; },
      });
      if (code !== 0 || told === null) {
        const lines = out.join('').replace(/\n$/, '').split('\n').map(shortIds);
        return { ok: false, error: plainCoreSentence(lines[0].replace(/^Error: /, '')) };
      }
      searchRows = told.rows;
      const places = await service.appBases(folder);
      return {
        ok: true,
        // step S1: a row's group (own, replicated or halls) is passed on, and nothing else but its number
        rows: told.rows.map((r, index) => ({
          index, lines: r.lines.map(shortIds), ...(SEARCH_GROUPS.includes(r.group) ? { group: r.group } : {}),
        })),
        bases: told.bases.map(shortIds),
        places: places.ok === true && places.bases.length > 0,
      };
    },

    // The file or folder of a line flow (step 17.3b.5): a native box opens here and the window is
    // told only a name or the folder as the home-folder-as-"~" text. "choose-save" waits for the folder answer.
    'angx:line-file': async (action, answer) => {
      if (!['choose-save', 'answer-save', 'choose-open', 'drop'].includes(action)) return { ...REFUSED };
      if (action === 'drop') {
        lineFiles = {};
        return { ok: true };
      }
      if (action === 'answer-save') {
        if (typeof lineFiles.saveFolder !== 'string' || lineFiles.saveConfirmed === true) {
          return { ok: false, error: NOTHING_HELD };
        }
        if (answer !== true && answer !== false) return { ok: false, error: NOT_YES_OR_NO };
        if (answer === false) {
          lineFiles = { ...lineFiles, saveFolder: undefined };
          return { ok: true, canceled: true };
        }
        lineFiles.saveConfirmed = true;
        return { ok: true };
      }
      if (choosingLineFile) return { ok: true, canceled: true };
      choosingLineFile = true;
      try {
        const saving = action === 'choose-save';
        const dialog = saving
          ? { title: 'Save the file', properties: ['openDirectory', 'createDirectory'] }
          : { title: 'Open the file', properties: ['openFile'] };
        let picked;
        try {
          picked = await showOpenDialog(dialog);
        } catch {
          return { ok: false, error: PICKER_NOT_OPENED_APP };
        }
        if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
        if (saving) {
          lineFiles.saveFolder = picked.filePaths[0];
          lineFiles.saveConfirmed = false;
          return { ok: true, pending: true, folder: shownFolder(picked.filePaths[0], homeDir) };
        }
        lineFiles.file = picked.filePaths[0];
        return { ok: true, name: path.basename(picked.filePaths[0]) };
      } finally {
        choosingLineFile = false;
      }
    },

    // The places and slips (a fix): by name, never by id or log name.
    'angx:places-view': async () => {
      const { folder, refusal } = workFolder();
      if (refusal) return refusal;
      return service.appPlacesView(folder);
    },

    // Writes every log into a folder the user picks. The window sends nothing: the dialog opens here. A folder that is
    // the data folder or inside it is refused before the question; the backup is written only after yes.
    'angx:export-backup': () => runPick('export', {
      before: () => {
        const { folder, refusal } = backupFolder();
        return refusal ? { refusal } : { context: folder };
      },
      dialog: () => ({ ...EXPORT_DIALOG }),
      check: (destination, dataFolder) => exportRefusal(destination, dataFolder),
    }),

    // Imports the.angx files of a folder the user picks, in order, and stops at the first refusal. A folder with no
    // backup file is refused before the question; the import runs only after yes.
    'angx:import-backup': () => runPick('import', {
      before: () => {
        const { folder, refusal } = backupFolder();
        return refusal ? { refusal } : { context: folder };
      },
      dialog: () => ({ ...IMPORT_DIALOG }),
      check: (source) => (backupFileNames(source).length === 0 ? { ok: false, error: NO_BACKUP_FILES } : null),
    }),

    // The user's answer to the question about the held pick. Only `true` or `false` counts. It carries no folder: it
    // answers the pick the main process holds, so the window can never change which folder is used.
    'angx:answer-pick': async (yes) => {
      if (pickState.phase !== 'held') return { ok: false, error: NOTHING_HELD };
      if (yes !== true && yes !== false) return { ok: false, error: NOT_YES_OR_NO };
      const held = pickState.held;
      const token = pickState.token;
      pickState.held = null;
      if (yes === false) {
        pickState.phase = 'idle';
        pickState.token += 1;
        return { ok: true, canceled: true };
      }
      pickState.phase = 'running';
      try {
        return await useHeldPick(held);
      } catch {
        return { ok: false, error: DATA_FOLDER_UNUSABLE };
      } finally {
        if (pickState.token === token) pickState.phase = 'idle';
      }
    },
  };
}
