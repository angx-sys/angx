import { answerNode } from './resolver.js';
import {
  reachedLine, NOT_REACHED, wordLine, hallWhyLines, waySentence, lastCopyLine, noCopyLine, quietLine, FORK_NODE,
} from './answer-lines.js';

// `angx query` (step 16.3): the Querying index of SCHEMA.md (node type, location, signal type, timestamp,
// witness activity, referenced signal, built from, signal text) asked of the nodes the viewer's walk reaches,
// from the copies held, never from the copies in a room. No country code (decision 3). A filter
// only reads what a log holds; whether a node is reached, and which "real" counts for the viewer, is the
// resolver's answer (src/resolver.js) and nothing else.
// B5: only the node's own entries are read for it; a note in another steward's log is never shown next to
// this node.

// The help text of `angx query`: the sentences the user approved line by line (HQ1 to HQ10, 2026-11-21). A
// wrong use of the command prints it too, on the error stream, and nothing else.
export const QUERY_HELP = [
  'Search own nodes, replicated nodes and nodes in reached halls, by what their logs say.',
  '',
  '--log operational or commons: only nodes of that log.',
  '--type TYPE: only nodes of that type, such as water or tools.',
  '--location WORDS: only nodes whose location holds these words.',
  '--signal-type TYPE: only nodes with a signal of that type.',
  '--since DATE and --until DATE: only signals dated in that time, by their writers\' own clocks.',
  '--witnessed or --not-witnessed: only nodes with, or without, a "real" that counts for you.',
  '--cites ID: only nodes with a signal that cites that signal.',
  '--built-from WORDS: only nodes that say they were built from these words.',
  '--text WORDS: only nodes whose description or a signal holds these words.',
  '',
  'It reads only the copies held on this device. Nothing is sent.',
].join('\n');
export const QUERY_NOTHING = 'Nothing found.';

const WITH_VALUE = {
  '--log': 'log', '--type': 'type', '--location': 'location', '--signal-type': 'signalType', '--since': 'since',
  '--until': 'until', '--cites': 'cites', '--built-from': 'builtFrom', '--text': 'text',
};
const day = (text) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const at = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== text ? null : at;
};

// The command line of `angx query`: { filters }, { help: true } or { bad: true } (any wrong use).
export function parseQuery(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  const filters = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--witnessed' || arg === '--not-witnessed') {
      filters[arg === '--witnessed' ? 'witnessed' : 'notWitnessed'] = true;
    } else if (Object.hasOwn(WITH_VALUE, arg)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--') || value.trim() === '') return { bad: true };
      i += 1;
      filters[WITH_VALUE[arg]] = value;
    } else {
      return { bad: true };
    }
  }
  if (filters.witnessed && filters.notWitnessed) return { bad: true };
  if (filters.log !== undefined && !['operational', 'commons'].includes(filters.log)) return { bad: true };
  for (const k of ['since', 'until']) {
    if (filters[k] === undefined) continue;
    filters[k] = day(filters[k]);
    if (filters[k] === null) return { bad: true };
  }
  return { filters };
}

// What one node log says about itself: the register entry and the signals it holds. `blocks` are `{ body }`.
export function nodeFacts(blocks) {
  const register = blocks.map((b) => b.body).find((b) => b?.type === 'register');
  const signals = blocks.map((b) => b.body).filter((b) => b?.type === 'signal');
  const cited = blocks.map((b) => b.body).flatMap((b) => {
    if (b?.type === 'witness' && typeof b.signal === 'string') return [b.signal];
    if (b?.type === 'signal' && typeof b.resolved_via === 'string') return [b.resolved_via];
    return [];
  });
  return {
    log: register?.log ?? null, nodeType: register?.node_type ?? null, name: register?.description ?? null,
    location: register?.location ?? null, builtFrom: register?.built_from ?? null, signals, cited,
  };
}

// every word of `words` is in `text`, in any case
const holdsWords = (text, words) => typeof text === 'string'
  && String(words).toLowerCase().split(/\s+/).filter(Boolean).every((w) => text.toLowerCase().includes(w));

// Does a node pass the filters? Signal filters (--signal-type, --since, --until, --text) must all be met by one signal.
export function matchesFilters(facts, filters, answer) {
  if (filters.log !== undefined && facts.log !== filters.log) return false;
  if (filters.type !== undefined && facts.nodeType !== filters.type) return false;
  if (filters.location !== undefined && !holdsWords(facts.location, filters.location)) return false;
  if (filters.builtFrom !== undefined && !holdsWords(facts.builtFrom, filters.builtFrom)) return false;
  if (filters.cites !== undefined && !facts.cited.includes(filters.cites)) return false;
  const witnessed = answer.shown.witnesses.length > 0;
  if (filters.witnessed === true && !witnessed) return false;
  if (filters.notWitnessed === true && witnessed) return false;
  // step S1: the text may be in the node's description; then the text is met, and only the other signal filters
  // are asked of a signal. Otherwise one signal must hold the text, as before.
  const textInName = filters.text !== undefined && holdsWords(facts.name, filters.text);
  const textInSignal = filters.text !== undefined && !textInName;
  const bySignal = ['signalType', 'since', 'until'].some((k) => filters[k] !== undefined) || textInSignal;
  if (bySignal) {
    const ok = facts.signals.some((s) => {
      if (filters.signalType !== undefined && s.signal_type !== filters.signalType) return false;
      const at = Date.parse(s.ts);
      if (filters.since !== undefined && !(at >= filters.since)) return false;
      if (filters.until !== undefined && !(at < filters.until + 24 * 3600 * 1000)) return false;
      if (textInSignal && !holdsWords(s.message, filters.text)) return false;
      return true;
    });
    if (!ok) return false;
  }
  return true;
}

// The nodes the viewer reaches that pass the filters, nearest first, one row for each node.
export function queryNodes(held, steward, filters, options = {}) {
  const rows = [];
  for (const blocks of held.nodes ?? []) {
    const id = blocks[0]?.body?.node_id;
    if (typeof id !== 'string') continue;
    const answer = answerNode(held, steward, id, options);
    if (!answer.reached) continue;
    const facts = nodeFacts(blocks);
    if (matchesFilters(facts, filters, answer)) rows.push({ id, facts, answer });
  }
  return rows.sort((a, b) => a.answer.steps - b.answer.steps || (a.id < b.id ? -1 : 1));
}

// The steward's own nodes that pass the same filters (step S1, user 2026-12-14): listed whether or not a
// hall reaches them, first, each asked about as it is (a node no hall holds is "not reached"). `ownIds` is a Set of the
// node ids of this steward's own nodes; `held.nodes` holds their logs.
export function queryOwn(held, steward, ownIds, filters, options = {}) {
  const rows = [];
  for (const blocks of held.nodes ?? []) {
    const id = blocks[0]?.body?.node_id;
    if (typeof id !== 'string' || !ownIds.has(id)) continue;
    const answer = answerNode(held, steward, id, options);
    const facts = nodeFacts(blocks);
    if (matchesFilters(facts, filters, answer)) rows.push({ id, facts, answer, own: true });
  }
  return rows.sort((a, b) => (a.id < b.id ? -1 : 1));
}

// The replicated nodes that pass the same filters (step 17.3b.1 S3, user decision 1 A of 2026-11-29): listed
// by id (since step S1: after the own nodes, before the reached ones). `replicated` is a Map of node id ->
// blocks that the model was never given, so each is asked about as a node no hall holds: not reached, and no word
// that counts.
export function queryReplicated(held, steward, replicated, filters, options = {}) {
  const rows = [];
  for (const [id, blocks] of replicated) {
    const answer = answerNode(held, steward, id, options);
    const facts = nodeFacts(blocks);
    if (matchesFilters(facts, filters, answer)) rows.push({ id, facts, answer, replicated: true });
  }
  return rows.sort((a, b) => (a.id < b.id ? -1 : 1));
}

// Text that came from a log or a peer is shown without control characters, so it cannot move the cursor, change
// the terminal, flip the direction of a line (U+202A to U+202E, U+2066 to U+2069), hide characters (U+200B to
// U+200F, U+FEFF) or end a line the terminal does not count (U+2028, U+2029). Step 16.8b, finding 4. The ranges
// are written by number: controls, DEL and C1; zero-width and direction marks; the line and paragraph
// separators; the bidi embeddings and isolates; the byte order mark.
const HIDDEN = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069],
  [0xfeff, 0xfeff]];
const RANGE = ([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`;
const HIDDEN_TEXT = new RegExp(`[${HIDDEN.map(RANGE).join('')}]`, 'gu');
export const plain = (text) => String(text).replace(HIDDEN_TEXT, ' ');

// The lines that say what the resolver answered about one node: used by the query rows and by `show node`.
// `names` has `nameOfNode(id)` and `nameOfBase(id)`.
// Every name comes from a log of someone else, so every name is cleaned here, whatever the caller did (step 16.3).
// `log` is the log of the node the words are about: it picks the meaning sentence; null says no sentence.
export function answerLines(answer, names, log = null) {
  const base = (id) => plain(names.nameOfBase(id));
  const node = (id) => plain(names.nameOfNode(id));
  const lines = [answer.reached ? reachedLine(answer.steps) : NOT_REACHED];
  if (answer.reached) {
    if (answer.via.length >= 2) lines.push(waySentence(answer.via.map(base)));
    lines.push(...hallWhyLines(answer.why, { base: base(answer.base), steps: answer.steps }));
  } else if (answer.why !== null && answer.why !== undefined) {
    const reason = answer.why;
    lines.push(...hallWhyLines(reason, {
      base: base(answer.whyBase), witness: reason.witness === undefined ? '' : node(reason.witness),
      between: (reason.between ?? []).map(base),
    }).filter((line) => line.startsWith('Why not:')));
  }
  for (const w of answer.words ?? []) {
    lines.push(wordLine({ about: 'node', word: w.word, by: node(w.witness), steps: w.steps, log }));
  }
  return lines;
}

// The bases of the walk, one block each, and the bases named but not held. With `answering` null only the copies
// held were read (step 16.3, user decision 1 A): each base says how long since the viewer last heard from it
// (Q13). With a list of the bases that answered, a base that did not is shown from its last copy (Q10). A base
// named by a held line and not held at all is "not reached yet" (Q11). `walk` is what `walkFrom` returns.
export function walkLines(walk, { answering, nameOfBase }) {
  const lines = [];
  for (const row of walk.rows) {
    if (row.state.kind !== 'last-copy') continue;
    const line = answering === null ? quietLine(row.state.daysAgo)
      : (answering.includes(row.base) ? null : lastCopyLine(row.state.daysAgo));
    lines.push(plain(nameOfBase(row.base)));
    if (line !== null) lines.push(`  ${line}`);
  }
  for (const missing of walk.notReachedYet) lines.push(noCopyLine(plain(nameOfBase(missing.base))));
  return lines;
}

export function queryRowLines(row, names) {
  const f = row.facts;
  // row 1 of the decision message of 2026-11-29 (17.3b.1): the word "replicated", last, on a replicated node
  const isReplicated = row.replicated === true || names.replicatedIds?.has(row.id);
  const mark = row.own === true ? 'own' : (isReplicated ? 'replicated' : null);
  const parts = [f.log, f.nodeType, f.location, mark].filter((p) => p !== null && p !== undefined).map(plain);
  const head = `${plain(f.name ?? row.id.slice(0, 8))}  ${row.id.slice(0, 8)}  ${parts.join(' · ')}`;
  const lines = answerLines(row.answer, names, f.log ?? null);
  if (names.forkedNodes?.has(row.id)) lines.push(FORK_NODE); // step 16.4, Q14
  return [head, ...lines.map((line) => `  ${line}`)];
}
