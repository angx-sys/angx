import { addCopy, readCopies, startNewList, CopiesFileError } from './copies-file.js';
import { consentStep, homeStep } from './steward-flow.js';
import { signConsent } from './collection.js';
import { saveHeldLogs, saveHeldBase, readHeldBase } from './held-logs.js';
import { logsToLeave } from './checkin.js';
import { plain } from './query.js';

// What `checkin` does after a copy was left (step 15A.2;): the copy is written in copies.json, the base's offer
// of a consent is shown and answered, and the node's home hall is recorded once the base's hall holds the node.
// The wording is src/steward-flow.js; this file only gathers what it needs from the folder and the connection.

const shortId = (id) => id.slice(0, 8);

// A name for a node the client may hold the log of: one of its own nodes, a log it keeps up with, else the
// short id. The home base comes from the node's own `home` entry, named when that base's identity is known here.
async function describeNode(store, nodeId, ownList, baseNames) {
  const own = ownList.find((n) => n.nodeId === nodeId);
  let blocks = null;
  if (own) blocks = (await store.readNode(own.name)).blocks;
  else {
    try {
      const got = await store.readReceivedByNodeId(nodeId);
      if (got.ok) blocks = got.blocks;
    } catch { blocks = null; }
  }
  const register = blocks?.find((b) => b.body?.type === 'register')?.body;
  const home = blocks?.find((b) => b.body?.type === 'home')?.body;
  // the name of the home base, if this folder holds that base's identity entry (a base whose logs it keeps up with)
  let homeBase = null;
  if (home !== undefined) {
    homeBase = baseNames.get(home.hall_base_id) ?? null;
    if (homeBase === null) {
      try {
        const identity = await store.readReceivedByNodeId(home.hall_base_id);
        homeBase = identity.ok ? nameOfBase(identity.blocks, home.hall_base_id) : null;
      } catch { homeBase = null; }
    }
    homeBase ??= shortId(home.hall_base_id);
  }
  return { name: register?.description ?? shortId(nodeId), homeBase, homeBaseId: home?.hall_base_id ?? null, blocks };
}

// W13: what `see <number>` shows about a witness on the consent screen, one line each: the witness by name, the
// home base by name (when known), the word, the message and the date of the cited entry, then the two ids. `d` is what
// describeNode gave; `citation` is "<node id>:<position>:<hash>". A home base that is not known leaves its two lines
// out; an entry that cannot be read leaves out the three lines that come from it. The stored word "not-real" is said
// as "not real".
export function witnessFullLines(d, citation) {
  const [nodeId, at] = citation.split(':');
  const entry = Array.isArray(d.blocks) ? d.blocks[Number(at)]?.body : undefined;
  const readable = entry?.type === 'witness' && typeof entry.word === 'string' && typeof entry.message === 'string'
    && typeof entry.ts === 'string';
  // 17.5d.2a: every name and the message come from someone else's log; they are shown through `plain`
  const lines = [`Witness: ${plain(d.name)}`];
  if (d.homeBase !== null && d.homeBase !== undefined) lines.push(`Home base: ${plain(d.homeBase)}`);
  if (readable) {
    lines.push(`Said: "${entry.word === 'not-real' ? 'not real' : entry.word}"`, `Message: ${plain(entry.message)}`,
      `Date: ${entry.ts.slice(0, 10)}`);
  }
  lines.push(`Node id: ${nodeId}`);
  if (typeof d.homeBaseId === 'string') lines.push(`Base ID: ${d.homeBaseId}`);
  return lines;
}

const nameOfBase = (identityBlocks, baseId) => identityBlocks?.[0]?.body?.name ?? shortId(baseId);

// N5, N5a and N5b: a damaged list of the bases where copies were left is never overwritten and never deleted.
export const COPIES_QUESTION = 'Your list of the bases where you left copies is damaged. Start a new list? '
  + 'The damaged one is kept aside. Type yes or no: ';
const COPIES_STARTED = 'A new list was started. Each base is added again at your next copy there.';
const COPIES_KEPT = 'Nothing was changed.';

// The list of copies, or the question when it is damaged: yes keeps the damaged file aside and starts an empty list
// (resolves []); no, or an input that ends, or any other answer, changes nothing (resolves null: the caller stops).
export async function copiesOrAsk(dir, io, { date }) {
  try {
    return readCopies(dir);
  } catch (e) {
    if (!(e instanceof CopiesFileError)) throw e;
  }
  const answer = String(await io.ask(COPIES_QUESTION)).trim().toLowerCase();
  if (answer === 'yes') {
    startNewList(dir, date);
    io.out(`${COPIES_STARTED}\n`);
    return [];
  }
  io.out(`${COPIES_KEPT}\n`);
  return null;
}

const today = (io) => new Date(typeof io.now === 'function' ? io.now() : Date.now()).toISOString().slice(0, 10);

// S-W3: said once when logs were newly kept.
const LOGS_KEPT = "The logs of this base's hall were kept on this device.";
const askedLogs = new WeakSet(); // the base serves them once on a connection

// The node logs of this base's hall and of the witnesses behind them, kept on this device (S1 B). Never throws:
// a base that cannot serve them leaves the device as it was. Says S-W3 only when something new was kept.
const hallLogsOf = new WeakMap(); // the logs this base served on a connection, for the sentence of step 16.7 (W-a)
// How many entries of a node's log this base holds, as it served them on this connection (0 when it served none).
export const baseCopyLength = (conn, nodeId) => hallLogsOf.get(conn)?.get(nodeId)?.length ?? 0;
async function keepHallLogs({ dir, conn, io }) {
  if (askedLogs.has(conn)) return;
  askedLogs.add(conn);
  try {
    const served = await conn.hallLogs();
    hallLogsOf.set(conn, served);
    const { kept } = saveHeldLogs(dir, served);
    if (kept > 0) io.out(`${LOGS_KEPT}\n`);
  } catch { /* the logs are tried again at the next check-in */ }
}

const baseFetches = new WeakMap(); // the base serves each of its logs once on a connection
// Keeps the base's identity and collection logs just fetched, so a later visit at another base can compare the halls
// (step 15A.3a, finding 28). Never throws: what does not check is not kept.
function keepBase(dir, fetched) {
  try {
    saveHeldBase(dir, fetched.baseId, fetched.identity.blocks, fetched.collection.blocks, {
      partners: fetched.partners?.blocks ?? null, answered: true, // the base itself just answered
    });
  } catch { /* kept again at the next check-in */ }
}

export const baseLogsOf = (conn, store) => {
  if (!baseFetches.has(conn)) baseFetches.set(conn, conn.fetchBaseLogs({ corestore: store.corestore }));
  return baseFetches.get(conn);
};

// A check-in where a copy of this node is already held in this room: the base's logs and the logs of its hall are kept
// again, so what the device holds is not older than this visit (S1 B). Nothing is asked and nothing is written to
// a node log.
export async function onCheckIn({ store, dir, conn, name, io }) {
  const copies = await copiesOrAsk(dir, io, { date: today(io) });
  if (copies === null) return;
  if (!copies.some((c) => c.node === name && c.base_id === conn.slip.body.base_id)) return;
  try { keepBase(dir, await baseLogsOf(conn, store)); } catch { /* tried again at the next check-in */ }
  await keepHallLogs({ dir, conn, io });
}

// C4 (F33): the base's own logs and the logs of its hall are kept again on this device, as a check-in does, so that a
// word that cites the hall (a "not real" about a node) is made from what the base holds now. Never throws.
export async function refreshHeldHall({ store, dir, conn, io }) {
  try { keepBase(dir, await baseLogsOf(conn, store)); } catch { /* the logs held stay as they were */ }
  await keepHallLogs({ dir, conn, io });
}

// After a copy was left: the copy is recorded, the consent is asked if the base waits for it, the home hall is
// written, and then the logs of the hall are kept.
export async function afterCopy(ctx) {
  try {
    await afterCopyInner(ctx);
  } finally {
    await keepHallLogs(ctx);
  }
}

// A copy left while witnessing (step 16.7, USER DECISION 1 B): the copy is recorded as a check-in copy is, and the
// hall's logs are kept. No consent is asked and the home hall is not written; the next check-in asks that one question.
export async function afterWitnessCopy({ store, dir, conn, name, io }) {
  try {
    if ((await copiesOrAsk(dir, io, { date: today(io) })) === null) return;
    addCopy(dir, { baseId: conn.slip.body.base_id, node: name, date: today(io) });
    // the base's own logs too, as at check-in: `line accept` needs them held (found by the test of step 16.7)
    try { keepBase(dir, await baseLogsOf(conn, store)); } catch { /* kept again at the next check-in */ }
  } finally {
    await keepHallLogs({ dir, conn, io });
  }
}

async function afterCopyInner({ store, dir, conn, name, io }) {
  const baseId = conn.slip.body.base_id;
  const date = today(io);
  if ((await copiesOrAsk(dir, io, { date })) === null) return;
  addCopy(dir, { baseId, node: name, date });
  const ownList = await store.list();
  const me = ownList.find((n) => n.name === name);
  const baseNames = new Map();

  // the consent screen, if the base is waiting for this node's steward
  const info = new Map();
  const witnessOf = (citation) => citation.split(':')[0];
  const keyPair = store.nodeKeyPair(name);
  const cited = async (citation) => {
    const id = witnessOf(citation);
    if (!info.has(id)) info.set(id, await describeNode(store, id, ownList, baseNames));
    return info.get(id);
  };
  // W10: the screen names the base, so the base's own logs are taken now, once, on this connection (the base
  // serves each log once; the logs are used again below). A base that cannot serve them is shown by the first 8
  // characters of its Base ID, and the old way of fetching, after the signature, is kept for that case.
  let early = null;
  try {
    early = await baseLogsOf(conn, store);
    baseNames.set(baseId, nameOfBase(early.identity.blocks, baseId));
  } catch {
    early = null;
    baseFetches.delete(conn);
  }
  const consent = await consentStep({
    io, conn, nodeName: me?.description ?? name, baseId, ...(early === null ? {} : { baseName: baseNames.get(baseId) }),
    witnessLine: (c) => {
      const d = info.get(witnessOf(c));
      return d.homeBase === null ? d.name : `${d.name}, home base ${d.homeBase}`;
    },
    witnessFull: (c) => witnessFullLines(info.get(witnessOf(c)), c),
    sign: (offer) => signConsent({
      seedHex: Buffer.from(keyPair.secretKey).subarray(0, 32).toString('hex'), baseId, targetNodeId: store.nodeId(name),
      real_1: offer.real_1, real_2: offer.real_2,
    }),
    // the names are looked up before the screen is drawn (the screen itself is synchronous)
    prepare: async (offer) => { await cited(offer.real_1); await cited(offer.real_2); },
  });
  if (consent.offered === true && consent.signed !== true) return;

  // the home hall, once the base's hall holds the node (the hall update runs after the copy, and after a signature)
  const nodeId = store.nodeId(name);
  const holds = (collection) => {
    let at = -1;
    collection.forEach((b, i) => {
      if (b.body?.target_node_id !== nodeId) return;
      if (b.body.action === 'added') at = i;
      else if (b.body.action === 'removed') at = -1;
    });
    return at >= 0;
  };
  // The base answers an offer only when its hall update is idle, so the question below is also the wait: the hall
  // pass that a copy or a signature started is finished when it is answered. The base serves each of its logs once
  // on a connection, so the logs are fetched once, here, after that wait.
  let fetched;
  try {
    if (consent.signed === true) await conn.consentOffer();
    if (early === null) {
      fetched = await (consent.signed === true
        ? conn.fetchBaseLogs({ corestore: store.corestore }) : baseLogsOf(conn, store));
    } else {
      // the identity and the partners are the ones taken for the name; the collection is asked for again, because
      // the hall pass that this visit started may have made it longer (the same request as step 15A.2c). A
      // collection that did not grow is the one already held.
      fetched = early;
      try {
        fetched = { ...early, collection: await conn.refetchBaseLog({ which: 'collection', held: early.collection }) };
      } catch { /* not longer: the first one stands */ }
    }
  } catch { return; }
  baseNames.set(baseId, nameOfBase(fetched.identity.blocks, baseId));
  keepBase(dir, fetched);
  if (!holds(fetched.collection.blocks)) return;
  const halls = [{
    baseId, collectionId: fetched.collection.id, blocks: fetched.collection.blocks, identity: fetched.identity.blocks,
  }];
  let copiesLeft;
  try {
    copiesLeft = readCopies(dir).filter((c) => c.node === name).map((c) => c.base_id);
  } catch (e) {
    if (e instanceof CopiesFileError) { io.err(`Error: ${e.message}\n`); return; }
    throw e;
  }
  // the other halls of this node that this folder holds: the logs of the bases visited before, kept at those visits
  // (held/bases; step 15A.3a). A base whose logs are not kept is not offered; Store.home checks every hall again.
  for (const other of copiesLeft.filter((id) => id !== baseId)) {
    const kept = readHeldBase(dir, other);
    if (kept === null) continue;
    baseNames.set(other, nameOfBase(kept.identity, other));
    halls.push({ baseId: other, collectionId: kept.collectionId, blocks: kept.collection, identity: kept.identity });
  }
  const done = await homeStep({
    io, nodeName: me?.description ?? name, currentBaseId: baseId,
    home: (choice) => store.home(name, { halls, copiesLeft, ...(choice === undefined ? {} : { choice }) }),
    baseName: (id) => baseNames.get(id) ?? shortId(id),
  });
  if (done.recorded !== null) await sendAgain({ store, conn, name });
}

// Step 15A.2c: the home entry was written in this visit, so the copy this base holds lacks it. The node's
// log is sent to the room again on the same connection (checked by probe: the room takes a second copy frame and
// keeps the longer log; a repeat of a held node is an update, not a new copy). Nothing is said: the copy sentence
// was said already.
// A refusal or a failure leaves the base's copy as it was; the next copy visit sends it.
async function sendAgain({ store, conn, name }) {
  let logs = null;
  try {
    logs = await logsToLeave(store, name);
    await conn.leaveCopy(logs);
  } catch { /* the next copy visit sends it */ } finally {
    if (logs !== null) await logs.close();
  }
}
