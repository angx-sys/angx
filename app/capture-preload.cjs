// The stand-in bridge of the master sheet's capture window (step 17.5c.2b,; user decision 1 A, the security
// list). A.cjs file because a sandboxed preload cannot be an ES module. It has the same function names as
// preload.cjs, but it
// never talks to the main process, the disk or the network: every function only replays the answers it was given in the
// window's own arguments (`--angx-scene=<JSON>`, set by tools/master-sheet.js). It holds no sentence and no data of its
// own; what a frame shows comes from the scene the capture tool builds from the real modules. The arguments of a call
// are ignored. A function with no answer never settles, and says so on the console, so a frame cannot show a
// made-up reply.
const { contextBridge } = require('electron');

const NAMES = [
  'getFolder', 'chooseFolder', 'useDefaultFolder', 'status', 'init', 'listNodes', 'checkRegisterField', 'registerNode',
  'showNode', 'checkSignalField', 'listSuccessorChoices', 'postSignal', 'chooseAttachment', 'dropAttachment',
  'exportBackup', 'importBackup', 'answerPick', 'libraryView', 'setLibraryOn', 'setLibraryNode', 'startSession',
  'sessionState', 'answerSession', 'endSession', 'placesView', 'copyNodeId', 'room', 'replicated', 'privacy', 'sync',
  'designs', 'bases', 'search', 'lineFile', 'base', 'identityRestore',
];

function sceneAnswers(argv) {
  const prefix = '--angx-scene=';
  const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith(prefix));
  if (!arg) return {};
  try {
    const scene = JSON.parse(arg.slice(prefix.length));
    return scene && typeof scene.answers === 'object' && scene.answers !== null ? scene.answers : {};
  } catch {
    return {};
  }
}

const answers = sceneAnswers(process.argv);
const used = {};
const never = () => new Promise(() => {});
const copy = (value) => JSON.parse(JSON.stringify(value));

function replay(name) {
  const list = Array.isArray(answers[name]) ? answers[name] : [];
  if (list.length === 0) {
    console.log('[capture-missing] ' + name);
    return never();
  }
  const at = used[name] || 0;
  const answer = list[Math.min(at, list.length - 1)];
  used[name] = at + 1;
  if (answer !== null && typeof answer === 'object' && answer.__pending === true) return never();
  return Promise.resolve(copy(answer));
}

const bridge = {};
for (const name of NAMES) bridge[name] = () => replay(name);
contextBridge.exposeInMainWorld('angx', bridge);
