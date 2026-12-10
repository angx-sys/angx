// The patterns of one node log (step 17.4b, D219 (3), D221): counts and dates, read from logs this device
// already holds and has checked. It counts and it never judges: no score, no rank, no total across nodes,
// no word of meaning (Safety 6). One place for every node view (own nodes, nodes opened in a room).
// It writes nothing and trusts nothing it was not given checked. The sentences are the screen's
// (app/screens.js); this file only gives numbers, dates and names.
//
// Dates are the writer's own clock (ENTRY-FORMAT section 3), as whole calendar days in UTC; the days of a gap are the
// difference of two calendar dates.

const TYPES = ['operational', 'learning', 'failure', 'retired'];
const STAMP = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}Z$/;
const CITE = /^[0-9a-f]{64}:[0-9]+$/;
const DAY = 86400000;
export const LONG_GAP_DAYS = 90; // D219 (1): a gap is long when it is over 90 days
export const EVEN_MIN_SIGNALS = 6; // D219 (1): "even" needs six or more signals

const text = (v) => typeof v === 'string';

// The calendar date (yyyy-mm-dd) and its day number, or null when the text is not a real UTC time in the writer's form.
function dateOf(ts) {
  const m = text(ts) ? STAMP.exec(ts) : null;
  if (m === null) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return new Date(at).toISOString().slice(0, 10) === date ? { date, day: at / DAY } : null;
}

// The signals of one log as they count: a known type, a text message and a real time. The register entry (position 0)
// and every other kind of entry are left out. Each keeps its place in the log.
function signalsOf(blocks) {
  const out = [];
  (Array.isArray(blocks) ? blocks : []).forEach((b, place) => {
    const s = b?.body;
    if (place === 0 || s?.type !== 'signal' || !TYPES.includes(s.signal_type) || !text(s.message)) return;
    const at = dateOf(s.ts);
    if (at !== null) out.push({ place, type: s.signal_type, ts: s.ts, ...at });
  });
  return out;
}

function monthsOf(sorted) {
  const [fy, fm] = sorted[0].date.split('-').map(Number);
  const [ly, lm] = sorted[sorted.length - 1].date.split('-').map(Number);
  const counts = new Map();
  for (const s of sorted) counts.set(s.date.slice(0, 7), (counts.get(s.date.slice(0, 7)) ?? 0) + 1);
  const months = [];
  for (let y = fy, m = fm; y < ly || (y === ly && m <= lm); m === 12 ? (y += 1, m = 1) : (m += 1)) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    months.push({ month: key, count: counts.get(key) ?? 0 });
  }
  return months.reverse(); // newest first
}

// The gaps between neighbouring signals by the writer's clock, in whole days.
function gapsOf(sorted) {
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) {
    const [before, after] = [sorted[i - 1], sorted[i]];
    gaps.push({ days: after.day - before.day, from: before.date, to: after.date });
  }
  return gaps;
}

// Learning signals in the other logs held here that point to this node ("<node id>:<number>" in resolved_via).
function citedCount(nodeId, heldLogs) {
  let n = 0;
  for (const other of heldLogs) {
    if (!Array.isArray(other) || other[0]?.body?.node_id === nodeId) continue; // this node's own log is never "other"
    for (const b of other) {
      const s = b?.body;
      if (s?.type === 'signal' && s.signal_type === 'learning' && text(s.resolved_via) && CITE.test(s.resolved_via)
        && s.resolved_via.startsWith(`${nodeId}:`)) n += 1;
    }
  }
  return n;
}

// The witness nodes of this node whose log this device holds and that have no signal of their own, only witness words.
function bareWitnesses(latest, heldLogs) {
  const ids = [...new Set(latest.map((w) => w.witnessNodeId))].sort();
  const names = [];
  for (const id of ids) {
    const theirs = heldLogs.find((l) => Array.isArray(l) && l[0]?.body?.node_id === id);
    if (theirs === undefined || theirs.some((b) => b?.body?.type === 'signal')) continue;
    const description = theirs[0].body.description;
    names.push(text(description) && description !== '' ? description : id.slice(0, 8));
  }
  return names;
}

// `blocks`: this node's log. `heldLogs`: every other log this device holds (arrays of blocks).
// `words`: the witness words about this node (wordsAbout, with proofs), `replaced` marking all but the
// highest seq of each witness. Null when the log has no signal that counts.
export function patternsOf({ nodeId, blocks, heldLogs = [], words = [] }) {
  const signals = signalsOf(blocks);
  if (signals.length === 0) return null;
  const sorted = [...signals].sort((p, q) => (p.ts < q.ts ? -1 : p.ts > q.ts ? 1 : p.place - q.place));
  const byType = Object.fromEntries(TYPES.map((t) => [t, signals.filter((s) => s.type === t).length]));
  const gaps = gapsOf(sorted);
  let longest = null;
  for (const g of gaps) if (longest === null || g.days > longest.days) longest = g;
  const longestGap = longest === null ? null : { days: longest.days, from: longest.from, to: longest.to };
  const sameGap = gaps.length > 0 && gaps.every((g) => g.days === gaps[0].days);
  const isEven = signals.length >= EVEN_MIN_SIGNALS && sameGap && gaps[0].days >= 1;
  const even = isEven ? { gaps: gaps.length, days: gaps[0].days } : null;
  const inLog = [...signals].sort((p, q) => p.place - q.place);
  const failures = inLog.filter((s) => s.type === 'failure');
  const withLearning = failures.filter((f) => inLog.some((s) => s.type === 'learning' && s.place > f.place)).length;
  const latest = words.filter((w) => w.replaced !== true);
  const witness = latest.length === 0 ? null : {
    real: latest.filter((w) => w.word === 'real').length,
    notReal: latest.filter((w) => w.word === 'not-real').length,
    nodes: new Set(latest.map((w) => w.witnessNodeId)).size,
    bases: new Set(latest.filter((w) => w.proof !== null && w.proof !== undefined).map((w) => w.proof.baseId)).size,
  };
  return {
    total: signals.length,
    byType,
    first: sorted[0].date,
    last: sorted[sorted.length - 1].date,
    months: monthsOf(sorted),
    longestGap,
    failures: { total: failures.length, withLearning },
    cited: citedCount(nodeId, heldLogs),
    witness,
    noticed: {
      longGap: longestGap !== null && longestGap.days > LONG_GAP_DAYS ? { ...longestGap } : null,
      even,
      bare: bareWitnesses(latest, heldLogs),
    },
  };
}
