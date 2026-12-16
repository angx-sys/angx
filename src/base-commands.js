import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Base } from './base.js';
import { Room } from './room.js';
import { PartnerLogs } from './partner-logs.js';
import { CollectionRefusal, retireBase } from './collection.js';
import { deriveBaseSigner } from './derivation.js';
import { readBaseSettings, writeBaseSettings, readBasePort, writeBasePort } from './base-settings.js';
import {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_COPIES, folderBytes, readRoomLimits, setRoomLimits,
} from './room-store.js';

// The base's own commands (step 15A.2;, OD1 A, OD8 A, OD9 A): the room's two limits, the hall list and its check,
// and retirement. The sentences are WORDING.md and. The base steward chooses nobody here: the hall is
// written by the room itself, and `base hall --check` only reports what the rule calls for.

const MB = 1048576; // one MB is 1,048,576 bytes (reviewer)
const HEX64 = /^[0-9a-f]{64}$/;

export const ROOM_SEES = 'This device sees every node that checks in. It keeps no record, but a changed program could.';
export const ROOM_FULL = 'The room is full. No more copies are taken until there is more space.';
const SIZES_APPROX = 'Sizes are approximate. Keep space free on the card for the system itself.';
const BELOW_HELD = 'That is below what the room holds. The room is full until there is more space. No copy is removed.';
const BAD_LIMIT = 'A limit must be a whole number above zero.';
const HALL_HEADING = 'Hall of this base:';
const HALL_EMPTY = 'The hall is empty.';
const HALL_MATCHES = 'The hall already matches the rule. Nothing would change.';
const RETIRE_LINES = [
  'Retiring this base is permanent.',
  'Nothing new enters its hall and no new line is made with it.',
  'Its lines stay, marked retired.',
];
const RETIRE_QUESTION = 'Retire this base? Type yes or no: ';
const RETIRED = 'This base is retired.';
const NOT_RETIRED = 'This base was not retired.';
const SUCCESSOR_SELF = 'The successor cannot be this base itself. Nothing was written.';
const BASE_NEEDS = 'base needs init, restore or room.';

const short = (id) => id.slice(0, 8);

// Going online (S4 A). F20, F21 and F22 are WORDING.md; S-W5, S-W6 and S-W7 are.
// F19 ((c)) no longer shows here: it is in the network part of the notice, shown before a base is made.
export const SERVING_WARNING = 'While this base serves, anyone who knows its Base ID '
  + "can find this device's internet address.";
const ONLINE_ASK = 'Should this base go online by itself every time it starts? Type yes or no: ';
export const ONLINE_ON = 'This base now goes online every time it starts. You can turn this off at any time.';
// User 2026-11-29: "news" became "updates".
export const ONLINE_OFF = 'This base stays off the internet. '
  + 'Its partners will not get its updates until it goes online.';
const NO_BOOTSTRAP = 'Nothing started. Sync needs at least one --bootstrap host:port.';
const BAD_BOOTSTRAP = 'Nothing started. A bootstrap address looks like host:port.';
// F36: the user dropped "Press Enter to stop." from this sentence
// User 2026-11-29: the sentence says replicate ((g)).
export const ONLINE_NOTE = "The base is replicating its partners' logs and serving its own.";
export const ONLINE_STOPPED = 'The base stopped replicating and serving.'; // S1 (17.4f)

export const isAddress = (text) => {
  const i = text.lastIndexOf(':');
  return i >= 1 && !/\s/.test(text.slice(0, i)) && /^[0-9]+$/.test(text.slice(i + 1))
    && Number(text.slice(i + 1)) >= 1 && Number(text.slice(i + 1)) <= 65535;
};

// Decides whether this run goes online and says what the steward must be told. `given` is { sync: 'on'|'off'|undefined,
// bootstrap: [...] }. Resolves { online, bootstrap }, or null after printing why nothing starts (exit 1). The question
// is asked only when nothing is kept and `--sync` was not given; an input that ends first keeps nothing and stays off
// for this run.
export async function decideOnline({ base, given, io }) {
  const { needsAddressWarning } = await import('./sync.js');
  if (given.bootstrap.length > 0 && !given.bootstrap.every(isAddress)) {
    io.err(`Error: ${BAD_BOOTSTRAP}\n`);
    return null;
  }
  const kept = readBaseSettings(base.dir);
  const bootstrap = given.bootstrap.length > 0 ? [...new Set(given.bootstrap)] : kept.bootstrap;
  let online = kept.online === true;
  let warned = false;
  const warn = () => {
    if (needsAddressWarning(bootstrap)) io.out(`${SERVING_WARNING}\n`);
    warned = true;
  };
  const keep = (answer) => {
    writeBaseSettings(base.dir, { online: answer, bootstrap });
    online = answer;
    io.out(`${answer ? ONLINE_ON : ONLINE_OFF}\n`);
  };
  if (given.sync === 'on') keep(true);
  else if (given.sync === 'off') keep(false);
  else if (kept.online === null) {
    warn();
    const answer = String(await io.ask(ONLINE_ASK)).trim().toLowerCase();
    if (answer === 'yes') keep(true);
    else if (answer === 'no') keep(false);
    else online = false;
  } else if (given.bootstrap.length > 0 && kept.online === true) {
    writeBaseSettings(base.dir, { online: true, bootstrap });
  }
  if (online) {
    // (b): the room never refuses to open over going online; with no bootstrap it opens offline and says so
    // in the sentence of `sync`. The kept answer stays as it is.
    if (bootstrap.length === 0) {
      io.err(`${NO_BOOTSTRAP}\n`);
      online = false;
    } else if (!warned) warn();
  }
  return { online, bootstrap };
}

// Opens the room and keeps its port (step M4). An explicit `port` is used as given and a busy one fails as before
// (EADDRINUSE). With none, the port kept from the last start is tried first; if it is busy the room takes a new free
// port. Whatever port the room ends on is kept for the next start; a port that cannot be kept never stops the room.
export async function startRoomKeepingPort(base, { port, ...options } = {}) {
  const wanted = port === undefined || port === null ? readBasePort(base.dir) : port;
  let room;
  try {
    room = await Room.start(base, { ...options, port: wanted ?? 0 });
  } catch (e) {
    const explicit = port !== undefined && port !== null;
    if (e.code !== 'EADDRINUSE' || explicit || wanted === null) throw e;
    room = await Room.start(base, { ...options, port: 0 });
  }
  try {
    const got = room.address()?.port;
    if (got !== readBasePort(base.dir)) writeBasePort(base.dir, got);
  } catch { /* the port is not kept; the room goes on */ }
  return room;
}

// Starts what going online means: the base keeps up with its partners' logs and serves its own three.
// Resolves an object with stop. The room is already open; it never touches the swarm.
export async function startOnline(base, room, bootstrap) {
  const { BaseReplicator } = await import('./base-replicate.js');
  const { serveBase } = await import('./base-serve.js');
  const serving = await serveBase(base, { bootstrap });
  const replicator = new BaseReplicator(room, { bootstrap });
  try {
    await replicator.start();
  } catch (e) {
    await serving.close();
    throw e;
  }
  return {
    async stop() {
      await replicator.stop().catch(() => {});
      await serving.close().catch(() => {});
    },
  };
}

export const HALL_FAILED = 'The hall could not be updated. It is tried again when something changes.';

// What the base's own screen says while the room is open (W2 of, F13): once when the room becomes full, and
// once for each new failure of the hall update. Returns a function that gives the lines to print now (often
// none). A fake room
// with `full` and `hall.stats.lastError` is enough, as in the hall-update tests.
export function roomNotices(room) {
  let saidFull = false;
  let lastSaid = null;
  return () => {
    const lines = [];
    const error = room.hall?.stats?.lastError ?? null;
    if (error !== null && error !== lastSaid) lines.push(HALL_FAILED);
    lastSaid = error;
    // The notices run on a timer. Nothing they do may end the program: a size that cannot be measured this second is
    // measured again the next (step 15A.3, a fix).
    let full = saidFull;
    try { full = room.full(); } catch { return lines; }
    if (full && !saidFull) lines.push(ROOM_FULL);
    saidFull = full;
    return lines;
  };
}

// Opens the base folder the way `base room` does; null after printing why.
async function openBase(dir, io) {
  try {
    return await Base.open(dir);
  } catch (e) {
    if (e.code === 'ESTEWARDFOLDER' || e.code === 'EUNFINISHED') {
      io.err(`Error: ${e.message}\n`);
      return null;
    }
    if (e.code === 'ENOBASE') {
      io.err(`Error: ${BASE_NEEDS}\n`);
      return null;
    }
    throw e;
  }
}

// A whole number of at least 1 from text; null when it is anything else.
const count = (text) => {
  if (typeof text !== 'string' || !/^[0-9]{1,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
};

// `base room --max-size <MB> --max-copies <number>` (either or both): sets the limits and says what they are now.
// Resolves 0 or 1.
export async function baseLimits(dir, { size, copies }, io) {
  const asked = limitsAsked(size, copies);
  if (asked === null) {
    io.err(`Error: ${BAD_LIMIT}\n`);
    return 1;
  }
  const base = await openBase(dir, io);
  if (base === null) return 1;
  try {
    for (const line of applyLimits(base.dir, asked)) io.out(`${line}\n`);
    return 0;
  } finally {
    await base.close();
  }
}

// The numbers of a change of limits, or null when one given is not a whole number above zero. Shared with the client
// (step 17.4.4): `size` and `copies` are text or undefined.
export function limitsAsked(size, copies) {
  const mb = size === undefined ? null : count(size);
  const n = copies === undefined ? null : count(copies);
  const badSize = size !== undefined && (mb === null || !Number.isSafeInteger(mb * MB));
  if (badSize || (copies !== undefined && n === null)) return null;
  return { mb, n };
}

export const LIMITS_BAD = BAD_LIMIT;

// What the room takes now, in MB and in copies (the kept file, else the defaults).
export function currentLimits(baseDir) {
  const now = readRoomLimits(baseDir, { max_bytes: DEFAULT_MAX_BYTES, max_copies: DEFAULT_MAX_COPIES });
  return { mb: Math.round(now.max_bytes / MB), copies: now.max_copies };
}

// Sets the limits (either or both) and returns the lines to say: the two sentences, the sizes note and, when the room
// already holds more, the sentence that says so.
export function applyLimits(baseDir, { mb, n }) {
  const now = readRoomLimits(baseDir, { max_bytes: DEFAULT_MAX_BYTES, max_copies: DEFAULT_MAX_COPIES });
  const limits = { max_bytes: mb === null ? now.max_bytes : mb * MB, max_copies: n === null ? now.max_copies : n };
  setRoomLimits(baseDir, limits);
  const copyWord = limits.max_copies === 1 ? 'copy' : 'copies'; // F23
  const lines = [`The room takes up to ${Math.round(limits.max_bytes / MB)} MB of copies.`,
    `The room takes up to ${limits.max_copies} ${copyWord}.`, SIZES_APPROX];
  const room = path.join(baseDir, 'room');
  const folders = existsSync(room) ? readdirSync(room, { withFileTypes: true }) : [];
  const held = folders.filter((e) => e.isDirectory() && HEX64.test(e.name)).length;
  if (held > limits.max_copies || folderBytes(room) > limits.max_bytes) lines.push(BELOW_HELD);
  return lines;
}

// C4 (F34): the nodes that left the hall, from the base's own collection log: each node whose last entry is
// "removed", with the date of that entry, in the order they left. The log already holds this; nothing new is written.
export function leftHall(blocks) {
  const last = new Map();
  blocks.forEach((b, position) => {
    const body = b?.body;
    if (body?.type !== 'collection' || (body.action !== 'added' && body.action !== 'removed')) return;
    last.set(body.target_node_id, { action: body.action, position, ts: body.ts });
  });
  return [...last.entries()]
    .filter(([, e]) => e.action === 'removed')
    .sort((p, q) => p[1].position - q[1].position)
    .map(([node, e]) => ({ node, date: String(e.ts).slice(0, 10) }));
}

// What the room's hall holds now, who waits for a signature, and what the rule would add or remove (nothing written).
// `running` (step 17.4.4): the client already has the room open, so its hall is read; the command line starts a room
// that opens no socket and closes it again.
export async function hallState(base, running = null) {
  const room = running ?? await Room.start(base, { hallUpdate: true, hallPass: false, listen: false });
  try {
    const standing = new Map();
    const collection = (await base.readLog('base/collection')).blocks;
    for (const b of collection) {
      if (b.body?.action === 'added') standing.set(b.body.target_node_id, true);
      if (b.body?.action === 'removed') standing.delete(b.body.target_node_id);
    }
    const checked = await room.hall.check();
    const nameOf = async (id) => {
      const copy = await room.copyOf(id);
      const register = copy.ok ? copy.blocks.find((b) => b.body?.type === 'register')?.body : undefined;
      return register?.description ?? null;
    };
    const label = async (id, tail) => {
      const name = await nameOf(id);
      return `${name === null ? '' : `${name}, `}${short(id)}${tail}`;
    };
    return {
      retired: checked.retired === true,
      standing: await Promise.all([...standing.keys()].map((id) => label(id, ', in the hall'))),
      waiting: await Promise.all(checked.skipped.filter((s) => s.code === 'waiting-for-consent')
        .map((s) => label(s.node, ", waits for its steward's signature"))),
      wouldAdd: await Promise.all(checked.added.map((id) => label(id, ''))),
      wouldRemove: await Promise.all(checked.removed.map((id) => label(id, ''))),
      left: await Promise.all(leftHall(collection).map(async (l) => (
        { label: await label(l.node, ''), date: l.date }
      ))),
    };
  } finally {
    if (running === null) await room.close();
  }
}

// The lines of `base hall` and of the client's hall screen, from the state above: { heading, rows, empty }.
export function hallList(s) {
  const list = { heading: HALL_HEADING, rows: [...s.standing, ...s.waiting], empty: HALL_EMPTY };
  if (s.left?.length > 0) list.left = s.left; // C4 (F34): only when someone has left
  return list;
}

// The lines of `base hall --check`: { error } for a retired base, else { lines }.
export function hallCheck(s) {
  if (s.retired) return { error: 'This base is retired. Nothing was written.' };
  if (s.wouldAdd.length === 0 && s.wouldRemove.length === 0) return { lines: [HALL_MATCHES] };
  return {
    lines: [`The rule calls for: add ${s.wouldAdd.length}, remove ${s.wouldRemove.length}. Nothing was written.`,
      ...s.wouldAdd.map((l) => `would add ${l}`), ...s.wouldRemove.map((l) => `would remove ${l}`)],
  };
}

// `base hall [--check]`: lists the hall (and who waits for a signature), or says what the rule calls for.
// Writes nothing.
export async function baseHall(dir, args, io) {
  if (args.some((a) => a !== '--check')) {
    io.err(`Error: ${BASE_NEEDS}\n`);
    return 1;
  }
  const check = args.length === 1;
  const base = await openBase(dir, io);
  if (base === null) return 1;
  try {
    const s = await hallState(base);
    if (!check) {
      const list = hallList(s);
      io.out(`${list.heading}\n`);
      io.out(list.rows.length === 0 ? `${list.empty}\n` : `${list.rows.join('\n')}\n`);
      return 0;
    }
    const checked = hallCheck(s);
    if (checked.error !== undefined) {
      io.err(`Error: ${checked.error}\n`);
      return 1;
    }
    io.out(`${checked.lines.join('\n')}\n`);
    return 0;
  } finally {
    await base.close();
  }
}

// What retiring says before it asks (step 17.4.4, shared with the client): the three lines and, when a successor is
// named, F35. `{ error }` when the successor is the base itself.
export function retireIntro(base, successor) {
  const own = new Set([base.baseId, deriveBaseSigner(base.seed, 'base/collection').pub,
    deriveBaseSigner(base.seed, 'base/partners').pub]);
  if (successor !== undefined && own.has(successor)) return { error: SUCCESSOR_SELF };
  const lines = [...RETIRE_LINES];
  if (successor !== undefined) {
    // F35: "<base name> (<Base ID>)"; a base whose logs this base does not hold is named by the first 8
    // characters
    const held = new PartnerLogs(base.dir).read(successor);
    const successorName = held?.identity?.[0]?.body?.name ?? short(successor);
    lines.push(`${successorName} (${successor}) is named as the successor. It inherits no hall, room or line.`);
  }
  return { lines };
}

export const RETIRE_QUESTION_TEXT = 'Retire this base?';
export const RETIRED_TEXT = RETIRED;
export const NOT_RETIRED_TEXT = NOT_RETIRED;

// Writes the retirement. `{ error }` when the collection refuses it.
export async function retireNow(base, successor) {
  try {
    await retireBase(base, { bases: [], nodes: [], stewards: {}, checkins: [], copies: [] },
      successor === undefined ? {} : { successor });
  } catch (e) {
    if (e instanceof CollectionRefusal || e?.name === 'SchemaError') return { error: e.message };
    throw e;
  }
  return {};
}

// `base retire [--successor <Base ID>] [--yes]`: always asks, unless --yes. The successor has no weight.
export async function baseRetire(dir, args, io) {
  let successor;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--yes') yes = true;
    else if (args[i] === '--successor' && i + 1 < args.length && !args[i + 1].startsWith('--')
      && successor === undefined) {
      successor = args[++i];
    } else {
      io.err(`Error: ${BASE_NEEDS}\n`);
      return 1;
    }
  }
  const base = await openBase(dir, io);
  if (base === null) return 1;
  try {
    const intro = retireIntro(base, successor);
    if (intro.error !== undefined) {
      io.err(`Error: ${intro.error}\n`);
      return 1;
    }
    io.out(`${intro.lines.join('\n')}\n`);
    if (!yes) {
      const answer = String(await io.ask(RETIRE_QUESTION)).trim().toLowerCase();
      if (answer !== 'yes') {
        io.out(`${NOT_RETIRED}\n`);
        return 0;
      }
    }
    const done = await retireNow(base, successor);
    if (done.error !== undefined) {
      io.err(`Error: ${done.error}\n`);
      return 1;
    }
    io.out(`${RETIRED}\n`);
    return 0;
  } finally {
    await base.close();
  }
}
