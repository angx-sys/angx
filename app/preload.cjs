// The bridge between the page and the app. It is a .cjs file because a sandboxed preload
// cannot be an ES module or load other local files. It hands the page the functions listed below, nothing else (D43, D48, D59, D61, D67, D70).
// None of them takes a folder path or a key: only the native picker chooses the folder, and the only arguments are
// the client type, typed form text, a node's log name and the signal form's answers, which the core checks again.
// exportBackup and importBackup take no argument at all: the folder is chosen in the main process (D67).
// answerPick sends exactly one argument, the owner's yes or no; it answers the folder the main process holds (D70).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('angx', {
  getFolder: () => ipcRenderer.invoke('angx:get-folder'),
  chooseFolder: () => ipcRenderer.invoke('angx:choose-folder'),
  useDefaultFolder: () => ipcRenderer.invoke('angx:use-default-folder'),
  status: () => ipcRenderer.invoke('angx:status'),
  init: (clientType) => ipcRenderer.invoke('angx:init', clientType),
  listNodes: () => ipcRenderer.invoke('angx:list-nodes'),
  checkRegisterField: (field, value, log) => ipcRenderer.invoke('angx:check-register-field', field, value, log),
  registerNode: (fields) => ipcRenderer.invoke('angx:register-node', fields),
  showNode: (name) => ipcRenderer.invoke('angx:show-node', name),
  checkSignalField: (field, value) => ipcRenderer.invoke('angx:check-signal-field', field, value),
  listSuccessorChoices: (name) => ipcRenderer.invoke('angx:list-successor-choices', name),
  postSignal: (name, fields) => ipcRenderer.invoke('angx:post-signal', name, fields),
  // The attach part of Post Signal (step 17.1g, D43): no argument at all. The file is chosen in the main process, so no
  // path comes from the page and none goes back to it.
  chooseAttachment: () => ipcRenderer.invoke('angx:choose-attachment'),
  dropAttachment: () => ipcRenderer.invoke('angx:drop-attachment'),
  // Check in, witness and forget (step 17.2, D212). The command line's own flows run in the main process; the window
  // sends typed form text and fixed answers only, and gets lines, one question and the end back. A node id typed or
  // pasted is a public id; a key or a path never goes through (D43).
  startSession: (kind, fields) => ipcRenderer.invoke('angx:session-start', kind, fields),
  sessionState: () => ipcRenderer.invoke('angx:session-state'),
  answerSession: (text) => ipcRenderer.invoke('angx:session-answer', text),
  endSession: () => ipcRenderer.invoke('angx:session-end'),
  placesView: () => ipcRenderer.invoke('angx:places-view'),
  // The bases of the places tab and the files of the line flows (step 17.3b.4 and 17.3b.5, D218). An
  // action word from a fixed set, a base's number, typed text and one answer; never a key or a
  // path, and never a Base ID: the file or folder is chosen in a box the main process opens.
  bases: (action, index) => ipcRenderer.invoke('angx:bases', action, index),
  // The search tab (step 17.5b): an action word (run, open, replicate), the box and the choices, or a row number.
  search: (action, fields) => ipcRenderer.invoke('angx:search', action, fields),
  lineFile: (action, answer) => ipcRenderer.invoke('angx:line-file', action, answer),
  // A base (step 17.4.4, D219): a verb from a fixed set and typed text (the form, the typed seed, an address chosen
  // from the list the main process gave, the entry points, two numbers). The main process holds the base and its
  // room; no folder or path comes from the page. The seed of a new base is in the one reply to the verb "seed" and
  // in no other.
  base: (verb, fields) => ipcRenderer.invoke('angx:base', verb, fields),
  // The room of the base the steward is checked in at, and the tab "replicated" (step 17.3b.2 and 17.3b.3, D217). An
  // action word from a fixed set, a row's number, typed text (a node id: public) and one answer; never a
  // key, a path or the
  // id of a room row. `replicated('refresh')` is the one act that reaches the network, and only when pressed.
  room: (action, index) => ipcRenderer.invoke('angx:room', action, index),
  replicated: (action, first, second) => ipcRenderer.invoke('angx:replicated', action, first, second),
  // The privacy notice (step 17.4d, D224): one fixed word, `view` or `accept`. It carries no folder and no path.
  privacy: (word) => ipcRenderer.invoke('angx:privacy', word),
  // The sync line of the bar (step 17.4e, D226): one fixed word, `view`, `pause` or `resume`. It carries no folder and
  // no path; the main process works out the folder and answers with the state and the core's sentence.
  sync: (word) => ipcRenderer.invoke('angx:sync', word),
  // The tab "designs" (step 17.4c, D223): an action word from a fixed set, a row's number, typed form text and one
  // answer. Never a key, a log name, a design id or a path: the rows are numbered by the main process, the folder for
  // a saved file is chosen in a native box, and `designs('save-file')` is the one act that reaches the network, only
  // when pressed.
  designs: (action, first, second, third, fourth) => (
    ipcRenderer.invoke('angx:designs', action, first, second, third, fourth)
  ),
  // "copy node id": only the node's log name goes; the id is copied in the main process and never comes back (W2).
  copyNodeId: (name) => ipcRenderer.invoke('angx:copy-node-id', name),
  exportBackup: () => ipcRenderer.invoke('angx:export-backup'),
  importBackup: () => ipcRenderer.invoke('angx:import-backup'),
  answerPick: (yes) => ipcRenderer.invoke('angx:answer-pick', yes),
  // The library (step 9.9, D114): no argument, one answer, or a node's log name and one answer.
  // Never a folder or a key.
  libraryView: () => ipcRenderer.invoke('angx:library-view'),
  setLibraryOn: (on) => ipcRenderer.invoke('angx:library-set-on', on),
  setLibraryNode: (name, inLibrary) => ipcRenderer.invoke('angx:library-set-node', name, inLibrary),
});
