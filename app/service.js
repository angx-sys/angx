import path from 'node:path';
import { Store as CoreStore } from '../src/store.js';
import { SchemaError, checkRegisterField, checkSignalField } from '../src/schema.js';
import { TransferError, backupFileName, exportAll, importLog } from '../src/transfer.js';
import { reasonForImport, reasonForNotSaved } from './backup.js';
import { STAND_IN_ATTACHMENT, prepareAttachment, writerRefusal } from './attachment-hold.js';
import { attachFile, AttachmentError } from '../src/attachment-write.js';
import { STORED_NO_SIGNAL } from '../src/attach-sentences.js';
import {
  MOVED_OR_COPIED_APP, PATH_UNDER_FILE_APP, NO_IDENTITY_APP, IDENTITY_FAILED_APP, IDENTITY_EXISTS_APP, FOLDER_HELD, isFolderHeld, isMovedOrCopied, isPathUnderFile,
} from '../src/folder-problems.js';
import {
  LIBRARY_BUSY, LIBRARY_DAMAGED_SHOWN, NOTHING_CHANGED, readLibrarySettings, readLibraryReplicates,
} from '../src/library-settings.js';
import { copyHeld, readHeldLogs } from '../src/held-logs.js';
import { readSlips, SlipsFileError } from '../src/slips-file.js';
import { readCopies, CopiesFileError } from '../src/copies-file.js';
import { baseNameOf, nodeViewOf, wordViews } from '../src/node-view.js';
import { patternsOf } from '../src/patterns.js';
import { replicateNodeId } from '../src/replicated.js';
import { logKeyFromNodeId } from '../src/derivation.js';
import { refreshReplicated } from '../src/client-refresh.js';
import { plain } from '../src/query.js';
import { rememberPass } from './answered-memory.js';
import { loadHeld } from '../src/held-view.js';
import { createReader, answerBase, baseFacts } from '../src/resolver.js';
import { baseViewLines } from '../src/base-view.js';
import { LogsTooLong, TOO_LONG_READ } from '../src/partners-facts.js';
import { readForks } from '../src/held-logs.js';

// What the init and status screens need from the core (to).
// Every function answers with a plain object: { ok: true,... } or { ok: false, error }.
// The seed appears only in the reply to appInit, and never in an error message.

// Requests take turns, so two arriving at once cannot fight over the data folder's lock.
let tail = Promise.resolve();
function inTurn(job) {
  const result = tail.then(job);
  tail = result.catch(() => {});
  return result;
}

// The one open store that sync and every action share (step 17.4e). It exists only while the client's sync hold
// (app/sync-hold.js) has sync running for that folder; the default is none, and then every request opens and closes the
// folder itself, as before. `shared` is { dir, store, around }: the store's close does nothing (the hold closes
// it), and `around(job)` stops sync before a job that opens a second handle on a served drive and
// starts it again after. Only the client's main process sets it.
let shared = null;
export function setSharedStore(record) {
  shared = record;
}
const sharedFor = (dir) => (shared !== null && shared.dir === dir ? shared : null);
const Store = {
  open: async (dir) => sharedFor(dir)?.store ?? CoreStore.open(dir),
  init: (...args) => CoreStore.init(...args),
};
// The shared open store for `dir`, or null (step M): the search reads through it while sync runs.
export function sharedStoreFor(dir) {
  return sharedFor(dir)?.store ?? null;
}
// The hold's own acts (start, pause, resume, a session's start and end) take their turn like any request.
export function exclusive(job) {
  return inTurn(job);
}
// Runs `job` with sync stopped around it when sync runs for `dir`; otherwise just runs it.
export function quietly(dir, job) {
  const record = sharedFor(dir);
  return record === null ? job() : record.around(job);
}

// An error text for the window when the data folder could not be opened: a sentence of its own for a moved or copied folder
// and for a path under a file, otherwise the one plain sentence. Nothing of the core's or the system's words goes after it.
function unusable(e) {
  if (e instanceof LogsTooLong) return { ok: false, error: TOO_LONG_READ }; // the approved read sentence alone
  if (isMovedOrCopied(e)) return { ok: false, error: MOVED_OR_COPIED_APP };
  if (isPathUnderFile(e)) return { ok: false, error: PATH_UNDER_FILE_APP };
  if (isFolderHeld(e)) return { ok: false, error: FOLDER_HELD };
  return { ok: false, error: DATA_FOLDER_UNUSABLE };
}

// ---- nodes (step 7): the node list and the Register Node form ----
// Every error text for the window: plain, with anything that looks like a 64-character key removed.
const hideKeys = (text) => String(text).replace(/[0-9a-f]{64}/gi, '[hidden]');

// ---- names for the node view and the places (step 17.2) ----
const shortOf = (id) => id.slice(0, 8);

// (baseNameOf, the witness words and the node view itself are in src/node-view.js, shared with the room, step 17.3b.2)

// The name of a node: its description when it is one of this identity's own nodes or a log this folder keeps, else
// the first 8 characters of its id.
async function nodeNameOf(store, ownList, nodeId) {
  const own = ownList.find((n) => n.nodeId === nodeId);
  if (own !== undefined) return typeof own.description === 'string' ? own.description : shortOf(nodeId);
  try {
    const got = await store.readReceivedByNodeId(nodeId);
    const register = got.ok ? got.blocks?.[0]?.body : null;
    if (register?.type === 'register' && typeof register.description === 'string') return register.description;
  } catch { /* told by the short id */ }
  return shortOf(nodeId);
}

// The witness words held about a node, by name, each with the receipt or stamp that came with it (only when the
// signatures check now). A read that fails shows no words and never hides the node.
async function witnessWordsOf(store, dir, nodeId) {
  try {
    const words = await store.witnessWords(nodeId, { withProof: true });
    const ownList = await store.list();
    const names = new Map();
    for (const w of words) {
      if (!names.has(w.witnessNodeId)) names.set(w.witnessNodeId, await nodeNameOf(store, ownList, w.witnessNodeId));
    }
    return wordViews(words, (id) => names.get(id), (id) => baseNameOf(dir, id));
  } catch {
    return [];
  }
}

// The patterns of a node (step 17.4b), counted by src/patterns.js from the logs this folder holds.
// A log whose check failed gets none, and a read that fails shows none and never hides the node.
// Names from other logs are cleaned.
async function patternsFor(store, nodeId, blocks, valid) {
  if (valid !== true) return null;
  try {
    const patterns = patternsOf({
      nodeId, blocks, heldLogs: await store.heldLogs(), words: await store.witnessWords(nodeId, { withProof: true }),
    });
    if (patterns !== null) patterns.noticed.bare = patterns.noticed.bare.map((name) => plain(name));
    return patterns;
  } catch {
    return null;
  }
}

// The whole id of one of this identity's own nodes, for "copy node id" (W2): it goes to the clipboard in the main
// process and is never put in a reply to the window.
export function appNodeId(dir, name) {
  const notOurs = { ok: false, error: 'node: is not a node of this identity' };
  if (typeof name !== 'string' || !NODE_NAME.test(name)) return Promise.resolve(notOurs);
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return unusable(e);
    }
    try {
      if (!(await store.list()).some((n) => n.name === name)) return notOurs;
      return { ok: true, nodeId: store.nodeId(name) };
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

// The places view (a fix of the open items): the bases where a copy was left and the slips this folder holds, by
// name, never by id or log name. `visible` is true once there is anything to show; the window then offers the tab.
export function appPlacesView(dir) {
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: true, visible: false, copies: [], slips: [] };
      return unusable(e);
    }
    try {
      let slips;
      let copies;
      try {
        slips = readSlips(dir);
        copies = readCopies(dir);
      } catch (e) {
        if (e instanceof SlipsFileError || e instanceof CopiesFileError) return { ok: false, error: e.message };
        throw e;
      }
      const ownList = await store.list();
      // 17.5d.2a: the names shown are cleaned (a slip's node can be one whose log another steward wrote)
      const named = async ({ body }) => ({
        ts: body.ts, nodeName: plain(await nodeNameOf(store, ownList, body.node_id)),
        // screens step: the base that gave the slip, by its name (the short id when this folder does not hold it)
        baseName: baseNameOf(dir, body.base_id),
      });
      return {
        ok: true,
        visible: slips.length > 0 || copies.length > 0,
        copies: copies.map((c) => ({ baseName: baseNameOf(dir, c.base_id), date: c.date })),
        slips: await Promise.all(slips.map(named)),
      };
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

// Every node of both logs, operational first. Only short ids leave the core. A damaged identity log does not hide
// the nodes (Constraint 8); a folder with no identity simply has none.
export function appListNodes(dir) {
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: true, nodes: [] };
      return unusable(e);
    }
    try {
      const items = await store.list();
      const reply = {
        ok: true,
        nodes: items.map((n) => ({
          log: n.name.startsWith('cm/') ? 'commons' : 'operational',
          name: n.name,
          shortId: n.nodeId.slice(0, 8),
          nodeType: n.nodeType,
          description: n.description,
          location: n.location,
          signalCount: n.signalCount,
          retired: n.retired,
          logCheck: n.valid ? 'PASS' : 'FAILED',
        })),
      };
      // the window is told that a log is missing from a series, never which one. Absent when there is no gap.
      if ((await store.seriesGaps()).length > 0) reply.gap = true;
      return reply;
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}
// What the core says when the identity log is missing or does not verify (src/store.js); the app shows IDENTITY_FAILED_APP for it (c2).
const CORE_NO_IDENTITY = 'No valid identity log: run init first';
const NODE_NAME = /^(op|cm)\/(0|[1-9][0-9]*)$/;

// One node for the node view (step 8). The window names it by the log name that listNodes carried; only short
// ids leave the core. Order of refusals: the name, then the folder, then the node. A refusal touches nothing.
// An entry that does not read as a signal is left out; logCheck says FAILED when the log does not verify.
// C2 (F15): a signal of the steward's own node that names a file gets `file: { size }`, the real size of the
// file as the own drive holds it (null when the drive cannot give it). Other signals get no such key. The drive
// is read with sync stopped around the read, and only when some signal names a file.
async function addFileSizes(dir, store, name, blocks, signals) {
  const named = signals.filter((s) => {
    const body = blocks[s.seq]?.body;
    return typeof body?.attachment_hash === 'string' && Number.isSafeInteger(body.attachment_version);
  });
  if (named.length === 0) return;
  await quietly(dir, async () => {
    for (const s of named) {
      const body = blocks[s.seq].body;
      const bytes = await store.readAttachment(name, body.attachment_version, body.attachment_hash);
      s.file = { size: bytes === null ? null : bytes.length };
    }
  });
}

// C2 (F17): what the node view knows about a node's "built from", or null when it has none. A node id is told
// from a link; for a node id the answer says whether the node is one of this folder's own nodes (its log name, short id
// and description, so the window can open it). Nothing is fetched.
// C4 (F17): a node replicated here (a copy on this machine) is held too, as a copy: it opens read-only.
const NODE_ID = /^[0-9a-f]{64}$/;

// What this folder holds of a node id: an own node (`own` is its log name) or a replicated copy (`blocks`), else null.
async function heldInfo(store, id) {
  const own = (await store.list()).find((n) => n.nodeId === id);
  if (own !== undefined) return { own: own.name, description: own.description ?? '', blocks: null };
  const keys = await store.replicated();
  if (!keys.includes(id) && !keys.includes(logKeyFromNodeId(id))) return null;
  const got = await store.readReceivedByNodeId(id).catch(() => ({ ok: false }));
  const register = got.ok ? got.blocks?.[0]?.body : null;
  if (register?.type !== 'register' || typeof register.description !== 'string') return null;
  return { own: null, description: plain(register.description), blocks: got.blocks };
}

async function builtFromViewOf(store, builtFrom) {
  if (typeof builtFrom !== 'string' || builtFrom === '') return null;
  if (NODE_ID.test(builtFrom)) {
    const info = await heldInfo(store, builtFrom);
    if (info === null) return { kind: 'node', held: null };
    const held = { name: info.own, shortId: builtFrom.slice(0, 8), description: info.description };
    if (info.own === null) held.copy = true;
    return { kind: 'node', held };
  }
  if (/^(https?|hyper):\/\//.test(builtFrom)) return { kind: 'link' };
  return { kind: 'text' };
}

// Every string inside a view, cleaned of control characters (a copy comes from someone else's log).
function cleanedView(value) {
  if (typeof value === 'string') return plain(value);
  if (Array.isArray(value)) return value.map(cleanedView);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanedView(v)]));
  }
  return value;
}

// C4 (F17): the node view of a replicated copy held here, read-only. Nothing is fetched.
export function appShowCopy(dir, id) {
  if (typeof id !== 'string' || !NODE_ID.test(id)) return Promise.resolve({ ok: false, error: NOTHING_CHANGED });
  return inStoreTurn(dir, async (store) => {
    // The log check is the one the core runs on a replicated log (readReceivedByNodeId: the received core's own check,
    // the signer, and every entry): the node view says PASS only from that answer, and a copy that fails shows nothing.
    const keys = await store.replicated();
    if (!keys.includes(id) && !keys.includes(logKeyFromNodeId(id))) return { ok: false, error: NOTHING_CHANGED };
    const got = await store.readReceivedByNodeId(id).catch(() => ({ ok: false }));
    if (got.ok !== true || got.blocks?.[0]?.body?.type !== 'register') return { ok: false, error: NOTHING_CHANGED };
    const log = got.blocks[0].body.log === 'commons' ? 'commons' : 'operational';
    const view = nodeViewOf({
      blocks: got.blocks, valid: got.ok === true, nodeId: id, log, inLibrary: false, witnessWords: [],
    });
    return view.ok ? { ok: true, node: cleanedView(view.node) } : { ok: false, error: NOTHING_CHANGED };
  });
}

// Step S4 (a fix of the review): what "open" on a search row needs. An own node gives its log name (the
// window opens it with the same call as a click on [ operational ] or [ commons ]); any other node gives the read-only
// copy view of a copy held here: a replicated copy as the core's check read it, or a log kept from a hall (kept only
// when it checked: src/held-logs.js). Nothing is fetched, and the node's id goes no further than this function.
// `appOpenFoundWith` reads through a store that is already open (the one of a check-in, lent by the session: step M4);
// `appOpenFound` takes its turn and opens the folder itself, or uses the one shared with a running sync.
export async function appOpenFoundWith(store, dir, id) {
  if (typeof id !== 'string' || !NODE_ID.test(id)) return { ok: false, error: NOTHING_CHANGED };
  const own = (await store.list()).find((n) => n.nodeId === id);
  if (own !== undefined) return { ok: true, kind: 'own', name: own.name };
  let blocks = null;
  const keys = await store.replicated();
  if (keys.includes(id) || keys.includes(logKeyFromNodeId(id))) {
    const got = await store.readReceivedByNodeId(id).catch(() => ({ ok: false }));
    if (got.ok === true) blocks = got.blocks;
  }
  if (blocks === null) blocks = readHeldLogs(dir).get(id) ?? null;
  if (blocks === null || blocks[0]?.body?.type !== 'register') return { ok: false, error: NOTHING_CHANGED };
  const log = blocks[0].body.log === 'commons' ? 'commons' : 'operational';
  const view = nodeViewOf({ blocks, valid: true, nodeId: id, log, inLibrary: false, witnessWords: [] });
  return view.ok ? { ok: true, kind: 'copy', node: cleanedView(view.node) } : { ok: false, error: NOTHING_CHANGED };
}

export function appOpenFound(dir, id) {
  if (typeof id !== 'string' || !NODE_ID.test(id)) return Promise.resolve({ ok: false, error: NOTHING_CHANGED });
  return inStoreTurn(dir, (store) => appOpenFoundWith(store, dir, id));
}

// Step M (M7): the node view of the copy in row `index` of the tab "replicated". The row's number is all the
// window sends; the node id is found here and goes no further. A row with no copy yet, or a number that is no row,
// changes nothing.
export async function appShowReplicatedRow(dir, index) {
  const found = await inStoreTurn(dir, async (store) => {
    const keys = await store.replicated();
    if (!isIndex(index, keys.length)) return null;
    const got = await store.readReceived(keys[index]).catch(() => ({ ok: false }));
    return got.ok === true && typeof got.nodeId === 'string' ? got.nodeId : null;
  });
  if (found === null) return { ok: false, error: NOTHING_CHANGED };
  return appShowCopy(dir, found);
}

// C4 (F31): the description of a node id held here (an own node or a replicated copy), or null.
export function appDescribeNode(dir, id) {
  if (typeof id !== 'string' || !NODE_ID.test(id)) return Promise.resolve({ ok: false, error: NOTHING_CHANGED });
  return inStoreTurn(dir, async (store) => {
    const info = await heldInfo(store, id);
    return { ok: true, description: info === null ? null : info.description };
  });
}

export function appShowNode(dir, name) {
  if (typeof name !== 'string' || !NODE_NAME.test(name)) return Promise.resolve({ ok: false, error: 'node: is not a node of this identity' });
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return unusable(e);
    }
    try {
      const { blocks, valid } = await store.readNode(name);
      if (blocks.length === 0) return { ok: false, error: 'node: is not registered' };
      // (e): whether the node is in the library decides which button the node view offers. A damaged file
      // reads as no.
      const inLibrary = readLibrarySettings(dir).nodes.includes(store.nodeId(name));
      // the view itself is src/node-view.js, which the nodes of a room are shown with too (step 17.3b.2)
      const shown = nodeViewOf({
        blocks, valid, nodeId: store.nodeId(name), log: name.startsWith('cm/') ? 'commons' : 'operational', inLibrary,
        witnessWords: await witnessWordsOf(store, dir, store.nodeId(name)),
        forked: readForks(dir).has(store.nodeId(name)), // step 17.3b.4: a second version of this log was seen
        patterns: await patternsFor(store, store.nodeId(name), blocks, valid), // step 17.4b
      });
      if (shown.ok === true) {
        await addFileSizes(dir, store, name, blocks, shown.node.signals);
        const view = await builtFromViewOf(store, shown.node.registration.builtFrom);
        if (view !== null) shown.node.builtFromView = view;
      }
      return shown;
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}
const REGISTER_KEYS = ['log', 'node_type', 'description', 'location', 'contact', 'curation', 'built_from'];

// Registers a node with exactly the answers the form can give: only those keys are copied, so a window can never
// supply type, seq, ts, node_id or prev. The core checks every answer again and signs the entry.
export function appRegisterNode(dir, fields) {
  return inTurn(async () => {
    const answers = {};
    // The answer to the library question ((d)): only "yes" or "no" counts, and it is never signed.
    let library = null;
    if (fields !== null && typeof fields === 'object' && !Array.isArray(fields)) {
      for (const key of REGISTER_KEYS) if (Object.hasOwn(fields, key)) answers[key] = fields[key];
      if (fields.library === 'yes' || fields.library === 'no') library = fields.library;
    }
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      if (library === 'yes' && isFolderHeld(e)) return { ok: false, error: LIBRARY_BUSY };
      return unusable(e);
    }
    try {
      const { name, nodeId } = await store.register(answers);
      const reply = { ok: true, name, shortId: nodeId.slice(0, 8) };
      if (library === 'no') reply.library = 'kept-off';
      if (library === 'yes') {
        try {
          await store.setLibraryNode(name, true);
          reply.library = 'added';
        } catch (e) {
          if (e.code !== 'LIBRARY_DAMAGED') throw e;
          reply.library = 'not-added'; // registered, and the settings could not be read ((f))
        }
      }
      if (library !== null) reply.libraryOn = readLibrarySettings(dir).on;
      return reply;
    } catch (e) {
      if (e.message === CORE_NO_IDENTITY) return { ok: false, error: IDENTITY_FAILED_APP };
      if (e instanceof SchemaError) return { ok: false, error: hideKeys(e.message) };
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

// ---- the library (step 9.9) ----
// Only short ids leave the core, and no log name: the window names a node by the log name that listNodes carried.

// The words for a refused change: the settings could not be read, or another program holds the folder, or the
// core's own sentence for a node that is not there.
function libraryRefusal(e) {
  if (e?.code === 'LIBRARY_DAMAGED') return { ok: false, error: `${LIBRARY_DAMAGED_SHOWN} ${NOTHING_CHANGED}` };
  if (isFolderHeld(e)) return { ok: false, error: LIBRARY_BUSY };
  if (e?.message === 'node: is not registered') return { ok: false, error: e.message };
  return unusable(e);
}

// What the Library tab shows. A damaged library.json is part of the answer (problem: 'damaged'), not a failure.
export function appLibraryView(dir) {
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return unusable(e);
    }
    try {
      const v = await store.libraryView();
      return {
        ok: true,
        view: {
          problem: v.problem,
          on: v.on,
          nodes: v.nodes.map((n) => ({
            shortId: n.nodeId.slice(0, 8),
            nodeType: n.nodeType,
            description: n.description,
            location: n.location,
            signalCount: n.signalCount,
          })),
          // 17.5d.2a: the description of a replicated node is another steward's text, shown through `plain`
          replicated: v.replicated.map((r) => ({
            shortKey: r.key.slice(0, 8),
            description: typeof r.description === 'string' ? plain(r.description) : r.description,
          })),
          // The library key goes to the window only while the library is on ((c)); the core omits it when off.
          ...(typeof v.key === 'string' ? { key: v.key } : {}),
        },
      };
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

const MUST_BE_BOOLEAN = { ok: false, error: 'library: must be true or false' };

export function appLibrarySetOn(dir, on) {
  if (typeof on !== 'boolean') return Promise.resolve({ ...MUST_BE_BOOLEAN });
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return libraryRefusal(e);
    }
    try {
      await store.setLibraryOn(on);
      return { ok: true, on };
    } catch (e) {
      return libraryRefusal(e);
    } finally {
      await store.close();
    }
  });
}

// Adds a node to the library or takes it out. The reply says whether the switch is on, which decides the note.
// ---- the tab "replicated" (step 17.3b.3,;) ----
// The window sends typed form text (a node id: public) or a row's number and one answer; never a key or a
// path. Rows are
// numbered by their place on the list to replicate. Every sentence is one that exists already (the replicate refusals,
// "Nothing was changed."); every text that comes from a log of someone else is cleaned of control characters.
const isIndex = (v, length) => Number.isInteger(v) && v >= 0 && v < length;

// Exported for app/designs.js (step 17.4c): the designs work in the same queue, so two requests never fight over the
// folder.
export function inStoreTurn(dir, job, refuse = unusable) {
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return refuse(e);
    }
    try {
      return await job(store);
    } catch (e) {
      return refuse(e);
    } finally {
      await store.close();
    }
  });
}

export function appReplicatedView(dir) {
  return inStoreTurn(dir, async (store) => {
    const keys = await store.replicated();
    const inLibrary = new Set(readLibraryReplicates(dir));
    const rows = [];
    for (const [index, key] of keys.entries()) {
      const got = await store.readReceived(key).catch(() => ({ ok: false }));
      const register = got.ok ? got.blocks?.[0]?.body : null;
      const held = register?.type === 'register' && typeof register.description === 'string';
      rows.push({
        index,
        shortKey: key.slice(0, 8),
        name: held ? plain(register.description) : null,
        // step M (M8): the line starts with the first 8 characters of the node id; the whole id is not sent
        line: held
          ? plain(`${got.nodeId.slice(0, 8)} · ${register.log ?? 'operational'} · ${register.node_type} · replicated`)
          : null,
        held,
        inLibrary: held && inLibrary.has(got.nodeId),
      });
    }
    return { ok: true, visible: keys.length > 0, rows };
  });
}

export function appReplicateNode(dir, typed) {
  return inStoreTurn(dir, async (store) => {
    // step 17.5b (user decision 1 A): sync reads the list to replicate only when it starts, so it is stopped
    // around the act and starts again by itself: the node added now is copied while sync runs
    const done = await quietly(dir, () => replicateNodeId(store, typed));
    return done.ok ? { ok: true } : { ok: false, error: done.sentence };
  });
}

export function appStopReplicating(dir, index) {
  return inStoreTurn(dir, async (store) => {
    const keys = await store.replicated();
    if (!isIndex(index, keys.length)) return { ok: false, error: NOTHING_CHANGED };
    await store.removeReplicated(keys[index]);
    return { ok: true };
  });
}

export function appSetLibraryReplicated(dir, index, inLibrary) {
  return inStoreTurn(dir, async (store) => {
    const keys = await store.replicated();
    if (!isIndex(index, keys.length) || typeof inLibrary !== 'boolean') return { ok: false, error: NOTHING_CHANGED };
    const got = await store.readReceived(keys[index]).catch(() => ({ ok: false }));
    if (!got.ok) return { ok: false, error: NOTHING_CHANGED };
    try {
      await store.setLibraryReplicated(got.nodeId, inLibrary);
    } catch (e) {
      if (e?.code === 'LIBRARY_DAMAGED') return libraryRefusal(e);
      return { ok: false, error: NOTHING_CHANGED };
    }
    return { ok: true, inLibrary };
  }, libraryRefusal);
}

// The one network act of the client (user decision 1 A): pressed by the steward, never by itself. `network` is
// { bootstrap } for the test network or { publicNetwork: true } for the real one; main.js gives the real one. With none
// given there is no network: the refresh refuses to start (B12, rule 25).
export function appRefreshReplicated(dir, network = {}) {
  return inStoreTurn(dir, async (store) => {
    // the pass of this press is remembered for the search too (step 17.5b)
    const refresh = { ...(network.refresh ?? {}), onPass: (r) => rememberPass(dir, r.bases) };
    const done = await quietly(dir, () => refreshReplicated(store, { ...network, refresh }));
    if (done.tooLong === true) return { ok: false, error: TOO_LONG_READ }; //
    return { ok: true, ...done };
  });
}

// The bases of the places tab (step 17.3b.4, user decision 4 A): the bases where a copy was left (copies.json)
// that this device also holds, by name. The Base IDs go to the main process only; the window is given numbers.
export function appBases(dir) {
  return inStoreTurn(dir, async (store) => {
    let copies;
    try {
      copies = readCopies(dir);
    } catch (e) {
      if (e instanceof CopiesFileError) return { ok: false, error: e.message };
      throw e;
    }
    const view = await loadHeld(dir, store);
    const held = new Set(view.held.bases.map((b) => b.id));
    const ids = [...new Set(copies.map((c) => c.base_id))].filter((id) => held.has(id));
    return { ok: true, bases: ids.map((id) => ({ id, name: plain(view.baseName(id)) })) };
  });
}

const NOT_A_HELD_BASE = 'This device does not hold that base.';

// The base view: the lines `show base` prints, from the one function both use (src/base-view.js).
export function appBaseView(dir, baseId) {
  return inStoreTurn(dir, async (store) => {
    const view = await loadHeld(dir, store);
    if (typeof baseId !== 'string' || !view.held.bases.some((b) => b.id === baseId)) {
      return { ok: false, error: NOT_A_HELD_BASE };
    }
    const answer = answerBase(view.held, 'self', baseId, { reader: createReader() });
    const lines = baseViewLines({ view, id: baseId, answer, now: Date.now() });
    // screens step: three plain facts for the buttons of the view; a slips file that cannot be read is no slip
    const { peerHere, lineCount } = baseFacts(view.held, baseId, { reader: createReader() });
    let slipHere = false;
    try {
      slipHere = readSlips(dir).some((s) => s.body.base_id === baseId);
    } catch (e) {
      if (!(e instanceof SlipsFileError)) throw e;
    }
    return { ok: true, name: plain(view.baseName(baseId)), lines, peerHere, lineCount, slipHere };
  });
}

export function appLibrarySetNode(dir, name, inLibrary) {
  if (typeof name !== 'string' || !NODE_NAME.test(name)) {
    return Promise.resolve({ ok: false, error: 'node: is not a node of this identity' });
  }
  if (typeof inLibrary !== 'boolean') return Promise.resolve({ ...MUST_BE_BOOLEAN });
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return libraryRefusal(e);
    }
    try {
      await store.setLibraryNode(name, inLibrary);
      return { ok: true, inLibrary, libraryOn: readLibrarySettings(dir).on };
    } catch (e) {
      return libraryRefusal(e);
    } finally {
      await store.close();
    }
  });
}

// The fields the Register Node form can check. `log` is decided by the tab, never by a form field.
const FORM_FIELDS = ['node_type', 'description', 'location', 'contact', 'curation', 'built_from'];
const LOGS = ['operational', 'commons'];

// Asks the core whether one typed answer is acceptable, in the core's own words. Refusals follow the core's
// "field: rule" pattern. A field name is repeated back only if it looks like a plain field name.
// Order of refusals: the field, then the log, then the value. Nothing here touches a data folder.
export function appCheckRegisterField(field, value, log) {
  if (typeof field !== 'string' || !FORM_FIELDS.includes(field)) {
    const shown = typeof field === 'string' && /^[a-z_]{1,32}$/.test(field) ? field : 'field';
    return { ok: false, message: `${shown}: is not a form field` };
  }
  if (!LOGS.includes(log)) return { ok: false, message: 'log: must be operational or commons' };
  if (value !== undefined && typeof value !== 'string') return { ok: false, message: `${field}: must be text` };
  const result = checkRegisterField(field, value, { log });
  return result.ok ? { ok: true } : { ok: false, message: result.message };
}

// The same for the Post Signal form (item 1): only signal_type and message are typed answers; the successor is a choice
// and is checked inside the post. No `known` is passed, so neither field's check depends on another answer.
// Order of refusals: the field, then the value type, then the core's own text. Nothing here touches a data folder.
const SIGNAL_FORM_FIELDS = ['signal_type', 'message'];

export function appCheckSignalField(field, value) {
  if (typeof field !== 'string' || !SIGNAL_FORM_FIELDS.includes(field)) {
    const shown = typeof field === 'string' && /^[a-z_]{1,32}$/.test(field) ? field : 'field';
    return { ok: false, message: `${shown}: is not a form field` };
  }
  if (value !== undefined && typeof value !== 'string') return { ok: false, message: `${field}: must be text` };
  const result = checkSignalField(field, value);
  return result.ok ? { ok: true } : { ok: false, message: result.message };
}

// The nodes a retiring node may name as its successor (item 3): this identity's own nodes from both logs, operational
// first, without the node itself, retired nodes or nodes whose log fails its check. `items` is Store.list, which only holds
// names with entries.
function successorChoicesOf(items, name) {
  return items
    .filter((n) => n.name !== name && !n.retired && n.valid)
    .map((n) => ({
      name: n.name,
      shortId: n.nodeId.slice(0, 8),
      log: n.name.startsWith('cm/') ? 'commons' : 'operational',
      description: n.description,
    }));
}

// Order of refusals: the name, then the folder, then the node. A refusal touches nothing. The window sends back a
// choice's `name`, and never draws it; no sentence here holds a log name or a key.
export function appListSuccessorChoices(dir, name) {
  if (typeof name !== 'string' || !NODE_NAME.test(name)) return Promise.resolve({ ok: false, error: 'node: is not a node of this identity' });
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return unusable(e);
    }
    try {
      const st = await store.status();
      if (st.state !== 'ready' || !st.identityValid) return { ok: false, error: IDENTITY_FAILED_APP };
      const items = await store.list();
      if (!items.some((n) => n.name === name)) return { ok: false, error: 'node: is not registered' };
      return { ok: true, choices: successorChoicesOf(items, name) };
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

// A sentence from the core that still reaches the window: 64-character keys shown as [hidden], and a log name such as
// "op/0" replaced by "node". A service export only, not a bridge function.
export function plainCoreSentence(text) {
  return hideKeys(text).replace(/\b(op|cm)\/\d+\b/g, 'node');
}

const NOT_A_CHOICE = 'successor_node_id: is not one of the successor choices';
// What Store.signal says when it refuses a node on its own (src/store.js #loadForSignal).
const CORE_SIGNAL_REFUSAL = /register it first|refusing to append/;

// Posts one signal (item 2). Order of refusals: the name (a), the folder (b), the node (c), a damaged log (d), a retired
// node (e), the fields (f), the successor against the choices as they are now (g). A refusal touches nothing and no sentence
// holds a log name or a key. Only signal_type, message and successor are read from `fields`, each only as the window's own
// key: attachment, resolved_via and anything else are never looked at. The successor is a choice's name; the full id is
// worked out here, inside the core, and never leaves it. The core checks everything again when it signs.
// `attachment` (step 17.1g) is the file the main process holds, { bytes, clean }, never a path and never from the
// window.
export function appPostSignal(dir, name, fields, attachment) {
  if (typeof name !== 'string' || !NODE_NAME.test(name)) return Promise.resolve({ ok: false, error: 'node: is not a node of this identity' });
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: false, error: NO_IDENTITY_APP };
      return unusable(e);
    }
    try {
      const st = await store.status();
      if (st.state !== 'ready' || !st.identityValid) return { ok: false, error: IDENTITY_FAILED_APP };
      const items = await store.list();
      const node = items.find((n) => n.name === name);
      if (!node) return { ok: false, error: 'node: is not registered' };
      if (!node.valid) return { ok: false, error: "node: its log is damaged, so no signal can be posted. Do not rely on this node's log." };
      if (node.retired) return { ok: false, error: 'node: is retired, so no more signals can be posted' };

      if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
        return { ok: false, error: 'fields: must be an object with signal_type and message' };
      }
      const own = (key) => (Object.hasOwn(fields, key) ? fields[key] : undefined);
      const signalType = own('signal_type');
      const message = own('message');
      const successor = own('successor');
      for (const [field, value] of [['signal_type', signalType], ['message', message]]) {
        const checked = appCheckSignalField(field, value);
        if (!checked.ok) return { ok: false, error: checked.message };
      }
      const entry = { signal_type: signalType, message };
      if (successor !== undefined) {
        if (signalType !== 'retired') {
          return { ok: false, error: `successor_node_id: is only allowed on a retired signal; this signal_type is '${signalType}'` };
        }
        if (typeof successor !== 'string') return { ok: false, error: 'successor_node_id: must be text' };
        if (!successorChoicesOf(items, name).some((c) => c.name === successor)) return { ok: false, error: NOT_A_CHOICE };
        entry.successor_node_id = store.nodeId(successor);
      }

      if (attachment === undefined || attachment === null) {
        await store.signal(name, entry);
        return { ok: true, shortId: node.nodeId.slice(0, 8) };
      }
      // A held file (step 17.1g): the whole signal is checked first with stand-in values, then the file is looked
      // at again and put last, as the command line does. A failure after the file is stored says so (STORED_NO_SIGNAL).
      await store.checkSignal(name, { ...entry, ...STAND_IN_ATTACHMENT });
      const ready = prepareAttachment(attachment);
      if (!ready.ok) return { ok: false, error: ready.error };
      // a second handle on a drive that sync serves stalls, for the put and for the read that checks
      // the file when the signal is written (checked by probe, 17.4e). So both are done with sync stopped around them.
      const refused = await quietly(dir, async () => {
        let stored;
        try {
          stored = await attachFile(store, name, ready.bytes);
        } catch (e) {
          if (e instanceof AttachmentError) return { ok: false, error: writerRefusal(e.code) };
          throw e;
        }
        try {
          await store.signal(name, { ...entry, ...stored });
        } catch (e) {
          const known = e instanceof SchemaError || CORE_SIGNAL_REFUSAL.test(e.message);
          const sentence = known ? plainCoreSentence(e.message) : unusable(e).error;
          return { ok: false, error: `${sentence} ${STORED_NO_SIGNAL}` };
        }
        return null;
      });
      if (refused !== null) return refused;
      return { ok: true, shortId: node.nodeId.slice(0, 8) };
    } catch (e) {
      if (e.message === CORE_NO_IDENTITY) return { ok: false, error: IDENTITY_FAILED_APP };
      if (e instanceof SchemaError || CORE_SIGNAL_REFUSAL.test(e.message)) {
        return { ok: false, error: plainCoreSentence(e.message) };
      }
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

export function appStatus(dir) {
  return inTurn(async () => {
    let store;
    try {
      store = await Store.open(dir);
    } catch (e) {
      if (e.code === 'ENOENT') return { ok: true, state: 'no-identity' };
      // Step 17.4.4 (user decision 2 A): a folder that holds a base is opened in base mode, never as a steward's
      if (e.code === 'EBASEFOLDER') return { ok: true, state: 'base' };
      return unusable(e);
    }
    try {
      const st = await store.status();
      if (st.state === 'incomplete') return { ok: true, state: 'incomplete', identity: st.identity, message: st.message };
      return {
        ok: true,
        state: 'ready',
        identity: st.identity,
        clientType: st.clientType,
        nodeCount: st.nodeCount,
        logCheck: st.identityValid ? 'PASS' : 'FAILED',
      };
    } catch (e) {
      return unusable(e);
    } finally {
      await store.close();
    }
  });
}

export function appInit(dir, clientType) {
  return inTurn(async () => {
    let created;
    try {
      created = await Store.init(dir, clientType);
    } catch (e) {
      if (e instanceof SchemaError) return { ok: false, error: e.message };
      if (e.code === 'ENOTEMPTY' || e.code === 'ENOTAFOLDER') return { ok: false, error: e.message };
      if (e.code === 'EEXIST') {
        return { ok: false, error: IDENTITY_EXISTS_APP };
      }
      return unusable(e);
    }
    const { store, seed } = created;
    try {
      const st = await store.status();
      return { ok: true, seed: seed.toString('hex'), identity: st.identity, clientType: st.clientType };
    } finally {
      await store.close();
    }
  });
}

// ---- export and import of backups (step 10.5) ----
// The folder arrives from the main process, never from the window. Replies hold no path, no key, no log name and none of the
// system's own words: a node is named by its description, a backup file by its file name.

const DATA_FOLDER_UNUSABLE = 'Could not use the data folder (it may be damaged or unreadable).';

// Opens the data folder for a backup request. Any failure, including no identity there, is the one plain sentence.
async function openForBackup(dir) {
  try {
    return await Store.open(dir);
  } catch {
    return null;
  }
}

// The description of the node stored under a log name, or null when there is none or it cannot be read.
async function describeLog(store, name) {
  try {
    return (await store.list()).find((n) => n.name === name)?.description ?? null;
  } catch {
    return null;
  }
}

// Writes every log of the data folder into the folder the user picked. `saved` counts files; a log that could not be saved
// is listed by file name and node description.
export function appExportBackup(dir, destination) {
  return inTurn(async () => {
    const store = await openForBackup(dir);
    if (store === null) return { ok: false, error: DATA_FOLDER_UNUSABLE };
    try {
      let result;
      let gap = false;
      try {
        result = await exportAll(store, destination);
        gap = (await store.seriesGaps()).length > 0;
      } catch (e) {
        if (e instanceof TransferError) {
          return e.code === 'write-failed' ? { ok: false, incomplete: true, error: e.message } : { ok: false, error: e.message };
        }
        return { ok: false, error: DATA_FOLDER_UNUSABLE };
      }
      const saved = result.written.length;
      // step 17.3b.3: the logs kept from other places go into the backup too, as `export` does; no new line
      // is said, and a failure leaves the backup of the identity and nodes as it is (held/ is rebuilt at
      // the next visit)
      if (saved > 0) {
        try { copyHeld(dir, destination); } catch { /* rebuilt at the next visit */ }
      }
      // with a gap the reply says so (never which log); without one it keeps exactly its old shape.
      // C2 (F19): the restore line names design files when the backup holds one, as the command line does (A27)
      const designs = result.written.some((w) => w.name.startsWith('ds/'));
      if (result.failed.length === 0) {
        if (gap) return { ok: true, canceled: false, saved, total: saved, notSaved: [], gap: true };
        return designs ? { ok: true, canceled: false, saved, designs: true } : { ok: true, canceled: false, saved };
      }
      const notSaved = [];
      for (const f of result.failed) {
        notSaved.push({
          file: backupFileName(f.name),
          node: f.name === 'identity' ? null : await describeLog(store, f.name),
          reason: reasonForNotSaved(f.reason),
        });
      }
      const reply = { ok: true, canceled: false, saved, total: saved + result.failed.length, notSaved };
      if (gap) reply.gap = true;
      return reply;
    } finally {
      await store.close();
    }
  });
}

// Imports the given backup files in the order given, and stops at the first refusal. `files` comes from the main
// process. Nothing from a refused file is written; the files after it are not tried.
export function appImportBackup(dir, files) {
  return inTurn(async () => {
    const store = await openForBackup(dir);
    if (store === null) return { ok: false, error: DATA_FOLDER_UNUSABLE };
    try {
      let updated = 0;
      let upToDate = 0;
      for (let i = 0; i < files.length; i++) {
        try {
          const result = await importLog(store, files[i]);
          if (result.added > 0) updated++;
          else upToDate++;
        } catch (e) {
          const named = e instanceof TransferError && (e.code === 'stored-damaged' || e.code === 'conflict') && e.log !== 'identity';
          return {
            ok: false, stopped: true, updated, upToDate,
            file: path.basename(files[i]),
            reason: reasonForImport(e, named ? await describeLog(store, e.log) : null),
            notTried: files.length - i - 1,
          };
        }
      }
      // step 17.3b.3: what the backup folder keeps from other places comes back too, each file
      // checked again as it
      // is read; a failure leaves the import as it was (rebuilt at the next visit)
      if (files.length > 0) {
        try { copyHeld(path.dirname(files[0]), dir); } catch { /* rebuilt at the next visit */ }
      }
      return { ok: true, canceled: false, updated, upToDate };
    } finally {
      await store.close();
    }
  });
}
