import { RoomError } from './room-wire.js';
import { nameFromBlocks, nodeViewOf, wordsAbout, wordViews, baseNameOf, baseIsNamed } from './node-view.js';
import { patternsOf } from './patterns.js';
import { replicateNodeId } from './replicated.js';
import { baseLogsOf } from './steward-checkin.js';
import { plain } from './query.js';

// What the window does with the room of a base it is checked in at (step 17.3b.2; S6 to S8;
// user decisions 2 and 4 of 2026-11-29). The one object the window talks to, made on an open check-in
// connection. It lists the copies
// left in person, opens one of them as the node view shows a node (the same words, read from the logs the room served),
// and saves a node id to replicate, as if typed. It keeps NOTHING of what it reads: no file is written, no log is
// stored, the list of replicated logs changes only on `replicate`. Every text that comes from a log of someone else is
// cleaned of control characters before it leaves here.

// The words of a row, from rows 10 and 11 of the decision message ("not yet witnessed") and the sheet 17.3-S1, frame 3
// (the log, the node type and the words, with the middle dot between them). The mark "not yet witnessed" is only
// on a node that is not in this base's hall (user decision A, 2026-11-29); a node in the hall has no mark and no
// other words.
const ROW_LINE = (register, inHall) => {
  const kind = `${register.log ?? 'operational'} · ${register.node_type}`;
  return inHall ? kind : `${kind} · not yet witnessed`;
};

const refusal = (e) => {
  if (e instanceof RoomError) return { ok: false, sentence: e.message };
  throw e;
};

// Every string inside a view, cleaned (names, messages and types all come from someone else's log).
function cleaned(value) {
  if (typeof value === 'string') return plain(value);
  if (Array.isArray(value)) return value.map(cleaned);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleaned(v)]));
  }
  return value;
}

export function createRoomBrowser({ store, dir, conn }) {
  return {
    // { ok: true, rows: [{ id, name, line }] } or { ok: false, sentence }
    async list() {
      try {
        const rows = await conn.roomList();
        const mine = new Set((await store.list()).map((n) => n.nodeId)); // C4 (F27)
        // the name of the base as this device holds it (kept at an earlier check-in), else the first 8 characters of
        // its Base ID
        let baseName = baseNameOf(dir, conn.slip.body.base_id);
        let baseNamed = baseIsNamed(dir, conn.slip.body.base_id);
        if (!baseNamed) {
          // C4 (F26; checked by probe: nothing is kept yet while the room shows): the name from the base's own
          // identity log. It is the fetch the check-in makes anyway and uses again (one fetch for each connection).
          try {
            const named = (await baseLogsOf(conn, store)).identity.blocks[0]?.body?.name;
            if (typeof named === 'string' && named !== '') { baseName = named; baseNamed = true; }
          } catch { /* the base could not serve its logs: it stays "a base" with the start of its id */ }
        }
        return {
          ok: true,
          baseNamed,
          baseName: plain(baseName),
          rows: rows.map((r) => ({
            id: r.id,
            name: plain(typeof r.register.description === 'string' ? r.register.description : r.id.slice(0, 8)),
            line: plain(ROW_LINE(r.register, r.inHall)),
            own: mine.has(r.id),
          })),
        };
      } catch (e) {
        return refusal(e);
      }
    },
    // { ok: true, node } (the node view of src/node-view.js) or { ok: false, sentence }
    async open(id) {
      let logs;
      try {
        logs = await conn.roomOpen(id);
      } catch (e) {
        return refusal(e);
      }
      const blocks = logs.get(id);
      const witnessLogs = [...logs].filter(([key]) => key !== id).map(([, list]) => list);
      const names = new Map([...logs].map(([key, list]) => [key, nameFromBlocks(key, list)]));
      const words = wordsAbout(witnessLogs, id, { withProof: true });
      const view = nodeViewOf({
        blocks, valid: true, nodeId: id, log: blocks[0].body?.log === 'commons' ? 'commons' : 'operational',
        inLibrary: false,
        witnessWords: wordViews(words, (key) => names.get(key) ?? key.slice(0, 8), (baseId) => baseNameOf(dir, baseId)),
        // step 17.4b: the same counting as the node view of an own node, from the logs the room served
        patterns: patternsOf({ nodeId: id, blocks, heldLogs: witnessLogs, words }),
      });
      if (!view.ok) return { ok: false, sentence: 'That log could not be read. Nothing was kept.' };
      return { ok: true, node: cleaned(view.node) };
    },
    // { ok: true } or { ok: false, sentence }: the typed-id rule of the replicated list
    replicate: (id) => replicateNodeId(store, id),
  };
}
