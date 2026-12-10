// The sentences that tell a viewer what the walk found (step 16.3; D196 Q1 to Q13, D197 H1 to H5b, approved
// exactly by the owner, rule 29). This is the only code that says "reached" (Safety 6): every line here is made
// from an answer of the resolver (src/resolver.js), which gets its answers from the rules model; nothing here
// judges anything, and a line that the answer does not support is never made. No score, no count of witnesses
// and no mark of trust is ever produced (D38).

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const steps = (n) => plural(n, 'step', 'steps');

// Q1, Q2: how near a node or base the walk reached is.
export const reachedLine = (n) => (n === 0 ? 'Reached, your own place.' : `Reached, ${steps(n)} away.`);
// Q3
export const NOT_REACHED = 'Not reached from your places.';

// Q4 to Q7: one witness's word, about a node (what was seen working) or about a base (a shared space).
// D1 (D242): the sentence about a node depends on the log of the node: R1, N1 (operational), R2, N2 (commons).
// With no known log the word is shown alone.
const MEANING = {
  node: {
    operational: {
      real: 'I saw this work, and it exists and runs as described.',
      'not-real': 'I saw this work, and it is not as described.',
    },
    commons: {
      real: 'I saw or used this provision, and it is given freely as described.',
      'not-real': 'I saw or used this provision, and it is not given as described.',
    },
  },
  base: {
    // W7, W8 (D242), replace the sentences of D219 (3) and D195
    real: 'I was here, and this is an open, shared space: anyone can walk in at its open times '
      + 'without paying or joining, and the device stands where everyone can see it.',
    'not-real': 'I was here, and this is not the open, shared space it claims to be.',
  },
};
// The meaning sentence of one word, or null when there is none to say (a node whose log is not known).
export function meaningOf(about, word, log) {
  const set = about === 'base' ? MEANING.base : MEANING.node[log];
  return set?.[word] ?? null;
}
const HEAD = { real: 'Real', 'not-real': 'Not real' };
// W1 (owner 2026-11-21): a witness in your own place is "in your own place", not "0 steps away". An unknown distance is
// never said as a number: the caller leaves such a witness out.
export function wordLine({ about, word, by, steps: away, log = null }) {
  if (HEAD[word] === undefined || (about !== 'node' && about !== 'base')) {
    throw new Error('wordLine: no sentence for this word');
  }
  if (!Number.isInteger(away) || away < 0) throw new Error('wordLine: the distance is not known');
  const meaning = meaningOf(about, word, log);
  const where = away === 0 ? 'in your own place' : `${steps(away)} away`;
  return meaning === null ? `${HEAD[word]}, by ${by}, ${where}.` : `${HEAD[word]}, by ${by}, ${where}: ${meaning}`;
}

// Q8, Q9
export const CUT_WARNING = 'Warning: a line to this base was cut, with two "not real" as evidence.';
export const NOT_A_START = 'You said "not real" about this place, so your view no longer starts here. '
  + 'Only you see this.';

// Q14 (step 16.4, D199; D161 (3)): two different versions of a log were seen, both signed by its one key. A warning
// only: the copy held is the first one seen, nothing counts or does not count because of it, and the second version is
// never shown as the log. Shown next to the node or base whose log forked, and for that alone.
export const FORK_NODE = 'Warning: two different versions of this node\'s log were seen. '
  + 'Your copy keeps the first one you saw.';
export const FORK_BASE = 'Warning: two different versions of a log of this base were seen. '
  + 'Your copy keeps the first one you saw.';

// Q10: a base that did not answer is read from the last copy held; no day count is invented when none is known.
export const lastCopyLine = (days) => (days === null || days === undefined ? null
  : 'This base did not answer. Showing the last copy you hold, '
    + `last heard from ${plural(days, 'day', 'days')} ago, by your clock.`);
// Q11
export const noCopyLine = (base) => `Not reached yet: the way goes through ${base}, `
  + 'which did not answer, and you hold no copy of it.';
// Q12 (B4.4, D238): `names` is the way taken, the place it started at first and the base reached last; every base on
// the way is named, none is left out, and the number of steps is the number of arrows.
export function waySentence(names) {
  return `Why: your place ${names.join(' → ')}.`;
}
// Q13
export const quietLine = (days) => (days === null || days === undefined ? null
  : `Nothing new from this base for ${plural(days, 'day', 'days')}, by your clock.`);

// H1 to H5b: why a node sits, or does not sit, in the hall of a base. `why` is `whyHall` of the model; `context`
// holds the names to say: `base`, `witness`, `between` (two base names) and `steps` (how far the hall is).
export function hallWhyLines(why, context) {
  if (why === null || why === undefined) return [];
  if (why.sits) {
    const reach = context.steps === 0 ? 'which is your own place' : `which you reach, ${steps(context.steps)}`;
    const lines = [
      `Why: this node sits in the hall of ${context.base}, ${reach}.`,
      `Why: its steward left a copy at ${context.base}, and two people said "real" after meeting it there.`,
    ];
    if (why.circle) {
      lines.push(`Why: one of them is a peer of ${context.base}, and one a peer of a base joined to it.`);
    }
    return lines;
  }
  if (why.reason === 'word-changed') {
    return [`Why not: ${context.witness} changed their word on the "real" it entered on.`];
  }
  if (why.reason === 'line-ended') {
    const [a, b] = context.between;
    return [`Why not: the line between ${a} and ${b} ended, so the "real" from that side no longer counts.`];
  }
  return [`Why not: this node is not in the hall of ${context.base}.`];
}
