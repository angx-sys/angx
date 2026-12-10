import {
  reachedLine, NOT_REACHED, NOT_A_START, CUT_WARNING, wordLine, waySentence, quietLine, FORK_BASE,
} from './answer-lines.js';
import { plain } from './query.js';

// The lines that say what this device knows about one base (step 17.3b.4, D218): `show base` of the command line and
// the base view of the client both print exactly these, so that both use the same words (WORDING.md rule 6). It is a
// pure
// reading of what was already checked: it writes nothing, reads nothing from disk and counts nothing itself.
// `view` is src/held-view.js `loadHeld`; `answer` is `answerBase` of src/resolver.js for the base `id`; `now` is the
// time in milliseconds, for the quiet days.
const DAY_MS = 24 * 3600 * 1000;

export function baseViewLines({ view, id, answer, now }) {
  const lines = [`Base: ${plain(view.baseName(id))}`, `Base ID: ${id}`, ''];
  lines.push(answer.reached ? reachedLine(answer.steps) : NOT_REACHED);
  if (answer.reached && answer.via.length >= 2) {
    lines.push(waySentence(answer.via.map((b) => plain(view.baseName(b)))));
  }
  // finding 8 (D213 (3)): the base the steward said "not real" about is no longer a place the view starts from
  if (answer.notAStart) lines.push(NOT_A_START);
  for (const w of answer.words) {
    lines.push(wordLine({ about: 'base', word: w.word, by: plain(view.nodeName(w.witness)), steps: w.steps }));
  }
  if (answer.warnings.some((w) => w.type === 'evidence')) lines.push(CUT_WARNING);
  // step 16.4 (D199), Q14: a fork seen in the identity, hall or partner log of this base
  const held = view.held.bases.find((b) => b.id === id);
  if ([id, held?.collectionId, held?.partnersId].some((x) => x !== undefined && view.forks.has(x))) {
    lines.push(FORK_BASE);
  }
  const heard = view.heard[id];
  const quiet = heard === undefined ? null : quietLine(Math.max(0, Math.floor((now - heard) / DAY_MS)));
  if (quiet !== null) lines.push(quiet);
  return lines;
}
