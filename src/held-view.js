import { readHeldLogs, readHeldBase, heldBaseIds, readHeard, readForks } from './held-logs.js';
import { readCopies, CopiesFileError } from './copies-file.js';

// What a client holds, read back as one world for the walk (step 16.3): the node logs of this folder, the
// node logs kept from the rooms it has left a copy in, the bases kept (identity, hall and lines) and the time each
// base last answered. Nothing is fetched and nothing is trusted as it lies on disk: every log was checked when
// read (src/held-logs.js). It judges nothing. Places come from the halls' own `added` entries and, for this
// steward's own view only, from this folder's copies.json: the steward's own record of the copies he left in person
// (screens step, user decision 4 A of 2026-12-15). It is given to the model as a copy and a check-in at that base,
// for a base this device holds and a node of this identity; it shapes only his own view and is never sent. A file
// that cannot be read adds no place here (the places tab says so).
// The steward of every own node is 'self' (as in src/line-commands.js); `held` is what src/partners-facts.js
// describes.

const short = (id) => id.slice(0, 8);
const registerOf = (blocks) => blocks?.map((b) => b.body).find((b) => b?.type === 'register');

export async function loadHeld(dir, store) {
  const own = await store.list();
  const nodes = new Map();
  for (const n of own) nodes.set(n.nodeId, (await store.readNode(n.name)).blocks);
  for (const [id, blocks] of readHeldLogs(dir)) if (!nodes.has(id)) nodes.set(id, blocks);
  const bases = [];
  const names = new Map();
  for (const id of heldBaseIds(dir)) {
    const b = readHeldBase(dir, id);
    if (b === null) continue;
    bases.push({
      id, collectionId: b.collectionId, partnersId: b.identity[0].body.partners_node_id,
      collection: b.collection, partners: b.partners,
    });
    names.set(id, b.identity[0].body.name);
  }
  // step 17.3b.1 (S3): the logs this steward replicates. Each one is read through the store's own
  // check. They are kept in lists of their own and never among `held.nodes`, so the model is never given them: a
  // replicated log never reaches, never gives a word and never counts for any check. `replicatedIds` is every one
  // that read and checked (also one a hall holds as well, which is then marked); `replicated` is those no hall
  // copy holds.
  const replicated = new Map();
  const replicatedIds = new Set();
  for (const key of await store.replicated()) {
    const got = await store.readReceived(key).catch(() => ({ ok: false }));
    if (!got.ok || got.blocks.length === 0) continue;
    replicatedIds.add(got.nodeId);
    if (!nodes.has(got.nodeId)) replicated.set(got.nodeId, got.blocks);
  }
  const ownIds = own.map((n) => n.nodeId);
  // the copies he left in person: one copy and one check-in at that base for each node of this identity
  let recorded = [];
  try { recorded = readCopies(dir); } catch (e) { if (!(e instanceof CopiesFileError)) throw e; }
  const heldIds = new Set(bases.map((b) => b.id));
  const copies = [];
  const checkins = [];
  for (const c of recorded) {
    const mine = own.find((n) => n.name === c.node);
    if (mine === undefined || !heldIds.has(c.base_id)) continue;
    const session = `copy:${c.base_id}:${mine.nodeId}`;
    if (copies.some((x) => x.session === session)) continue;
    copies.push({ node: mine.nodeId, base: c.base_id, session });
    checkins.push({ session, base: c.base_id, node: mine.nodeId });
  }
  return {
    held: {
      bases, nodes: [...nodes.values()], stewards: Object.fromEntries(ownIds.map((id) => [id, 'self'])),
      checkins, copies,
    },
    heard: readHeard(dir),
    // step 16.4: the ids of the logs (node, or a base's three logs) of which two versions were seen
    forks: new Set(readForks(dir).keys()),
    ownIds,
    replicated,
    replicatedIds,
    baseName: (id) => names.get(id) ?? short(id),
    nodeName: (id) => registerOf(nodes.get(id) ?? replicated.get(id))?.description ?? short(id),
    // the log (operational or commons) a held node's register says, or null when none is held
    nodeLog: (id) => registerOf(nodes.get(id) ?? replicated.get(id))?.log ?? null,
  };
}

// The base a steward typed: a whole Base ID, or a name held once (any case).
// { id }, { none: true } or { many: true }.
export function findBase(view, typed) {
  const ids = view.held.bases.map((b) => b.id);
  if (ids.includes(typed)) return { id: typed };
  const wanted = String(typed).toLowerCase();
  const same = ids.filter((id) => (view.baseName(id) ?? '').toLowerCase() === wanted);
  if (same.length === 1) return { id: same[0] };
  return same.length > 1 ? { many: true } : { none: true };
}
