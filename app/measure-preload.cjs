// The stand-in bridge of the hidden measuring window (step 17.1d). A.cjs file because a sandboxed
// preload cannot be an ES module. It has the same function names as preload.cjs, but every one answers at
// once with a fixed, made-up reply: it never talks to the main process, the disk or the network, and holds no real
// folder, identity or key. The measuring page uses it to reach the Register Node form and to make it show a one-line
// refusal; nothing a steward sees comes from here.
const { contextBridge } = require('electron');

const IDENTITY = 'a'.repeat(64);
const REFUSAL = 'Your identity failed its check. Do not rely on this identity.';
const ok = (extra) => Promise.resolve({ ok: true, ...extra });
const no = (error) => Promise.resolve({ ok: false, error });
const FOLDER = { folder: '/data', shown: '/data', isDefault: true, settingsFile: '/settings.json', problem: null };
const READY = { state: 'ready', identity: IDENTITY, clientType: 'space', nodeCount: 0, logCheck: 'PASS' };

contextBridge.exposeInMainWorld('angx', {
  getFolder: () => ok(FOLDER),
  chooseFolder: () => ok({ canceled: true }),
  useDefaultFolder: () => ok({ folder: '/data' }),
  status: () => ok(READY),
  init: () => no(REFUSAL),
  listNodes: () => ok({ nodes: [] }),
  checkRegisterField: () => ok({}),
  registerNode: () => no(REFUSAL),
  showNode: () => no(REFUSAL),
  checkSignalField: () => ok({}),
  listSuccessorChoices: () => ok({ choices: [] }),
  postSignal: () => no(REFUSAL),
  chooseAttachment: () => ok({ canceled: true }),
  dropAttachment: () => ok({}),
  exportBackup: () => no(REFUSAL),
  importBackup: () => no(REFUSAL),
  answerPick: () => no(REFUSAL),
  libraryView: () => no(REFUSAL),
  setLibraryOn: () => no(REFUSAL),
  setLibraryNode: () => no(REFUSAL),
  // check in, witness and places (step 17.2): the measuring page never uses them, so each only refuses
  startSession: () => no(REFUSAL),
  sessionState: () => no(REFUSAL),
  answerSession: () => no(REFUSAL),
  endSession: () => no(REFUSAL),
  placesView: () => no(REFUSAL),
  copyNodeId: () => no(REFUSAL),
  // the room and the tab "replicated" (step 17.3b.2 and 17.3b.3): refused here as well
  room: () => no(REFUSAL),
  replicated: () => no(REFUSAL),
  privacy: () => no(REFUSAL), // the notice (17.4d): refused here as well
  sync: () => no(REFUSAL), // the sync line (17.4e): refused here as well
  // the tab "designs" (step 17.4c): refused here as well
  designs: () => no(REFUSAL),
  // the bases, the search tab and the line files (step 17.3b.4, 17.3b.5 and 17.5b): refused here as well
  bases: () => no(REFUSAL),
  search: () => no(REFUSAL),
  lineFile: () => no(REFUSAL),
  base: () => no(REFUSAL),
  identityRestore: () => no(REFUSAL),
});
