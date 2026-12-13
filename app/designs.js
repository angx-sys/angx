import { inStoreTurn, plainCoreSentence, quietly } from './service.js';
import { SchemaError } from '../src/schema.js';
import { prepareAttachment, writerRefusal } from './attachment-hold.js';
import { attachDesignFile, AttachmentError } from '../src/attachment-write.js';
import { chooseDesignFile, fetchDesignFile, saveOwnFile } from '../src/design-file.js';
import { DESIGN_FETCH_SENTENCES, S7 } from '../src/attach-sentences.js';
import { POINTER_SENTENCES } from '../src/store.js';
import { plain } from '../src/query.js';

// The designs of the client (step 17.4c): what the tab "designs" needs from the core. Every answer is a plain
// object, { ok: true,... } or { ok: false, error }. The window never gets a key: a reply carries the log name and the
// design id, and the main process (app/handlers.js) turns them into row numbers before anything reaches the window.
// Requests take turns with every other request of the client (inStoreTurn). Nothing here opens a socket except
// appSaveDesignFile, which does what the command line's `design fetch` does, for a design this folder keeps, when the
// steward presses "save the file".

// Stand-in values for the three file fields, valid in form, used only to check the rest of a design entry before the
// file is put (as the command line does).
const STAND_IN_DESIGN_FILE = { drive: `hyper://${'0'.repeat(64)}`, drive_version: 1, file_hash: '0'.repeat(64) };
const HEX64 = /^[0-9a-f]{64}$/;
const NODE_NAME = /^(op|cm)\/[0-9]+$/;
const DESIGN_NAME = /^ds\/[0-9]+$/;
const NOTHING_WRITTEN = 'Nothing was written.';
const BAD_REQUEST = { ok: false, error: NOTHING_WRITTEN };
// The kept copy cannot be read: the same sentence the screen gives a damaged kept design (W5 of)
const KEPT_DAMAGED = 'One kept design failed its check and cannot be shown.';
const NOT_A_DESIGN_OR_DAMAGED = /is not a design of this folder|failed its check/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Which of the steward's nodes hold a pointer to which design that is not taken back (the newest word of that node).
async function pointedDesignIds(store, items) {
  const pointed = new Set();
  for (const node of items) {
    if (!node.valid) continue;
    const newest = new Map();
    for (const block of (await store.readNode(node.name)).blocks) {
      const body = block.body;
      if (body?.type === 'pointer' && typeof body.design_id === 'string') newest.set(body.design_id, body.stance);
    }
    for (const [id, stance] of newest) if (stance === 'worth-seeing') pointed.add(id);
  }
  return pointed;
}

// C2 (F3): every version of an own design, oldest first: its description and, when it names a file, the real size
// of that file as the own drive holds it (null when the drive cannot give it). The drive is read with sync stopped
// around the read, as for a file that is saved, and only when some version names a file.
async function ownEntries(store, dir, design) {
  const { blocks } = await store.readNode(design.name);
  const entries = blocks.map((b) => {
    const body = b.body ?? {};
    const named = typeof body.drive === 'string' && typeof body.file_hash === 'string';
    return {
      description: typeof body.description === 'string' ? body.description : null,
      file: named ? { size: null } : null,
      version: body.drive_version, hash: body.file_hash,
    };
  });
  if (entries.some((e) => e.file !== null)) {
    await quietly(dir, async () => {
      for (const e of entries) {
        if (e.file === null) continue;
        const bytes = await store.readDesignFile(design.name, e.version, e.hash);
        if (bytes !== null) e.file.size = bytes.length;
      }
    });
  }
  return entries.map((e) => ({ description: e.description, file: e.file }));
}

export function appDesignsView(dir) {
  return inStoreTurn(dir, async (store) => {
    const items = await store.list();
    const own = [];
    for (const d of await store.designs()) {
      own.push({
        name: d.name, designId: d.designId, description: d.description, domain: d.domain,
        openToPointers: d.openToPointers, source: d.source, valid: d.valid, versions: d.versions,
        entries: await ownEntries(store, dir, d),
      });
    }
    const pointed = await pointedDesignIds(store, items);
    const kept = [];
    for (const id of await store.heldDesigns()) {
      const held = await store.readHeldDesign(id);
      if (!held.ok || held.blocks.length === 0) {
        kept.push({
          id, description: null, domain: null, openToPointers: false, hasFile: false, valid: false,
          pointed: pointed.has(id),
        });
        continue;
      }
      const newest = held.blocks[held.blocks.length - 1].body ?? {};
      const file = chooseDesignFile(held.blocks);
      // 17.5d.2a: a kept design is another steward's log; its description is shown through `plain`
      // (only shown: the design id, the entries and the file are not touched)
      kept.push({
        id, description: typeof newest.description === 'string' ? plain(newest.description) : null,
        domain: newest.domain ?? null,
        openToPointers: newest.open_to_pointers === 'yes',
        hasFile: file.ok === true || file.reason !== 'no-file',
        valid: true, pointed: pointed.has(id),
      });
    }
    const nodes = items.filter((n) => n.valid && !n.retired).map((n) => ({ name: n.name, description: n.description }));
    return { ok: true, own, kept, nodes };
  });
}

// The fields of a design entry from what the window typed: only the four, the source only when it holds something.
function designEntry(fields) {
  const entry = {};
  if (!isPlainObject(fields)) return entry;
  if (Object.hasOwn(fields, 'description')) entry.description = fields.description;
  if (Object.hasOwn(fields, 'domain')) entry.domain = fields.domain;
  if (Object.hasOwn(fields, 'open_to_pointers')) entry.open_to_pointers = fields.open_to_pointers;
  if (typeof fields.source === 'string' && fields.source.trim() !== '') entry.source = fields.source;
  return entry;
}

// The core's own sentence for a refused field (a SchemaError), with log names and keys taken out.
const refusal = (e) => ({ ok: false, error: plainCoreSentence(e.message) });

// A new design (`name` is null) or a new version of a design of this folder. `attachment` is the file the main process
// holds, { bytes, clean }, never from the window. Order, as the command line does it: the whole entry is
// checked with stand-in file values, then the file is looked at again and put, and the entry that names it is written
// last.
export function appSaveDesign(dir, name, fields, attachment) {
  if (name !== null && (typeof name !== 'string' || !DESIGN_NAME.test(name))) {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  return inStoreTurn(dir, async (store) => {
    const entry = designEntry(fields);
    const write = (given) => (name === null ? store.createDesign(given) : store.addDesignVersion(name, given));
    try {
      if (attachment === undefined || attachment === null) {
        await write(entry);
        return { ok: true };
      }
      await store.checkDesign(name, { ...entry, ...STAND_IN_DESIGN_FILE });
      const ready = prepareAttachment(attachment);
      if (!ready.ok) return { ok: false, error: ready.error };
      const target = name ?? await store.nextDesignName();
      //: the put and the read that checks the file when the design is written both need sync stopped (17.4e)
      return await quietly(dir, async () => {
        let stored;
        try {
          stored = await attachDesignFile(store, target, ready.bytes);
        } catch (e) {
          if (e instanceof AttachmentError) return { ok: false, error: writerRefusal(e.code) };
          throw e;
        }
        await write({ ...entry, ...stored });
        return { ok: true };
      });
    } catch (e) {
      if (e instanceof SchemaError || NOT_A_DESIGN_OR_DAMAGED.test(e.message)) return refusal(e);
      throw e;
    }
  });
}

const POINTER_VERBS = ['check', 'post', 'take-back-check', 'take-back'];

// The four acts of a pointer. `check` and `take-back-check` write nothing and say whether the act would be
// accepted; `post` and `take-back` write. A take-back is made in every node of the steward that holds a pointer to
// the design. The core's sentences reach the window as they are; no log name is in them.
export function appPointer(dir, action, designId, nodeName, message) {
  if (!POINTER_VERBS.includes(action) || typeof designId !== 'string' || !HEX64.test(designId)) {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  const posting = action === 'check' || action === 'post';
  if (posting && (typeof nodeName !== 'string' || !NODE_NAME.test(nodeName))) {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  return inStoreTurn(dir, async (store) => {
    try {
      if (posting) {
        const given = { design_id: designId, stance: 'worth-seeing' };
        if (typeof message === 'string' && message.trim() !== '') given.message = message;
        if (action === 'check') await store.checkPointer(nodeName, given);
        else await store.pointer(nodeName, given);
        return { ok: true };
      }
      const holders = [];
      for (const node of await store.list()) {
        if (!node.valid) continue;
        const mine = (await store.readNode(node.name)).blocks
          .filter((b) => b.body?.type === 'pointer' && b.body.design_id === designId);
        if (mine.length > 0 && mine[mine.length - 1].body.stance === 'worth-seeing') holders.push(node.name);
      }
      if (holders.length === 0) return { ok: false, error: POINTER_SENTENCES.nothingToTakeBack };
      for (const holder of holders) {
        const given = { design_id: designId, stance: 'taken-back' };
        if (action === 'take-back-check') await store.checkPointer(holder, given);
        else await store.pointer(holder, given);
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof SchemaError || Object.values(POINTER_SENTENCES).includes(e.message)) return refusal(e);
      throw e;
    }
  });
}

// What the command line says for each way a design file fetch ends (src/attach-sentences.js); the ones that cannot
// come from a button on a kept design (a folder the box chose that is not a folder, a design not kept, one's own) say
// what `design fetch` says when it knows no better.
const SAVE_REFUSALS = { ...DESIGN_FETCH_SENTENCES, damaged: KEPT_DAMAGED };

// The answer to a save of a file the steward's own drive holds (C2): the file is in `saveTo` ({ ok, path }), or
// was already there ({ ok, exists }), or a sentence of `design fetch` says why not. A folder that cannot be
// written to and a name or a number that is not there are "Nothing was written." (the folder comes from a native box).
function ownSaved(result) {
  if (result.status === 'ok') return { ok: true, path: result.path };
  if (result.status === 'exists') return { ok: true, exists: true };
  if (result.status === 'bad-folder') return { ...BAD_REQUEST };
  return { ok: false, error: SAVE_REFUSALS[result.status] ?? S7 };
}

// "save the file" of one version of an own design (C2, F3): `entry` is the version's number, the first being 0.
// The file is read from the own drive, so nothing reaches a network.
export function appSaveOwnDesignFile(dir, name, entry, saveTo) {
  if (typeof name !== 'string' || !DESIGN_NAME.test(name) || !Number.isSafeInteger(entry) || entry < 0
    || typeof saveTo !== 'string') {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  return inStoreTurn(dir, async (store) => {
    if (!(await store.designs()).some((d) => d.name === name)) return { ...BAD_REQUEST };
    const { blocks } = await store.readNode(name);
    if (entry >= blocks.length) return { ...BAD_REQUEST };
    const chosen = chooseDesignFile(blocks, entry);
    if (!chosen.ok) return { ok: false, error: SAVE_REFUSALS[chosen.reason] ?? NOTHING_WRITTEN };
    const bytes = await quietly(dir, () => store.readDesignFile(name, chosen.driveVersion, chosen.hash));
    if (bytes === null) return { ok: false, error: SAVE_REFUSALS['no-file'] };
    return ownSaved(saveOwnFile(bytes, chosen.hash, { saveTo }));
  });
}

// "save the file" of the file a signal of the steward's own node names (C2, F15): `seq` is the signal's number.
export function appSaveOwnSignalFile(dir, name, seq, saveTo) {
  if (typeof name !== 'string' || !NODE_NAME.test(name) || !Number.isSafeInteger(seq) || seq < 1
    || typeof saveTo !== 'string') {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  return inStoreTurn(dir, async (store) => {
    const { blocks } = await store.readNode(name);
    const body = blocks[seq]?.body;
    if (body?.type !== 'signal' || typeof body.attachment_hash !== 'string'
      || !Number.isSafeInteger(body.attachment_version)) {
      return { ...BAD_REQUEST };
    }
    const bytes = await quietly(dir, () => store.readAttachment(name, body.attachment_version, body.attachment_hash));
    if (bytes === null) return { ok: false, error: SAVE_REFUSALS['no-file'] };
    return ownSaved(saveOwnFile(bytes, body.attachment_hash, { saveTo }));
  });
}

// "save the file" of a kept design: the file goes into `saveTo`, a folder the steward chose in a native box (the main
// process). `network` is { bootstrap } for a test network or the real network by default, as for "refresh".
// `hooks.fetchFile` is the tests' stand-in for the network fetch; the program never sets it.
export function appSaveDesignFile(dir, designId, saveTo, network, hooks = {}) {
  if (typeof designId !== 'string' || !HEX64.test(designId) || typeof saveTo !== 'string') {
    return Promise.resolve({ ...BAD_REQUEST });
  }
  return inStoreTurn(dir, async (store) => {
    const fetchFile = hooks.fetchFile ?? fetchDesignFile;
    const options = { saveTo };
    if (Array.isArray(network?.bootstrap) && network.bootstrap.length > 0) options.bootstrap = network.bootstrap;
    else if (network?.publicNetwork === true) options.publicNetwork = true;
    const result = await quietly(dir, () => fetchFile(store, designId, options));
    if (result.status === 'ok') return { ok: true, path: result.path };
    if (result.status === 'exists') return { ok: true, exists: true };
    return { ok: false, error: SAVE_REFUSALS[result.status] ?? S7 };
  });
}
