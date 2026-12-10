import { checkBaseField } from './schema.js';

// The words and checks of setting a base up and restoring one, shared by the command line (src/cli.js `base init` and
// `base restore`) and the client's main process (app/base-hold.js), so that both say the same sentences (WORDING.md
// rule 6). The sentences are those of D140 (lines 7 to 17), the owner's answers of 2026-11-06 (N1, N2, N4, N6 to
// N8, N10), D183 (N4) and D219 (3) (the seed refusal, 2026-11-29). Nothing here opens a folder or writes a file.

export const BASE_SEED_LINES = [
  'THE BASE SEED: SHOWN ONCE',
  'This seed is the master key for this base. It is not your own seed.',
  'Write it twice on paper.',
  'Seal one copy in an envelope and keep it in the space, somewhere that stays locked.',
  'Keep the other copy yourself, as the base steward.',
  'Anyone who has this seed can make this base sign anything.',
  'It is shown on this screen only once. This device keeps a working copy so the base can sign. '
    + 'Never share, sync or back up this folder.',
];
export const BASE_PUBLIC_WARNING = 'Location and contact are public and can never be removed.';
// The four questions (owner, 2026-11-06; N4 of D183 for the location). The command line asks them with a colon and a
// space after; the client uses them as labels, without that ending.
export const BASE_PROMPTS = {
  name: 'Name of the space (required, up to 64 characters): ',
  description: 'Description of the space (optional, up to 120 characters): ',
  location: 'Location (required; region or locality, not an exact address; up to 64 characters): ',
  contact: 'Contact (optional, up to 64 characters): ',
};
export const BASE_CHECK_HEADER = 'CHECK THE BASE SEED';
export const BASE_RETYPE_WRONG = "That is not the same as this base's seed. Check the paper and type it again.";
export const BASE_READY = 'The base is ready.';
export const BASE_RESTORED = 'The base is restored. Its room is empty: stewards leave their copies again.';
export const BASE_FORM_KEYS = ['name', 'description', 'location', 'contact'];
export const BASE_REQUIRED_SENTENCE = { name: 'A name is required.', location: 'A location is required.' };
export const baseTooLong = (max) => `That is longer than ${max} characters. Type it again.`;
// D219 (3), owner 2026-11-29, in the command line and the client alike
export const SEED_REFUSAL = 'The seed must be exactly 64 characters, '
  + 'made of the numbers 0 to 9 and the letters a to f.';
export const looksLikeSeed = (text) => typeof text === 'string' && /^[0-9a-fA-F]{64}$/.test(text);

// One answer of the form. `answer` is trimmed text. An empty optional answer is fine; an empty required one, or one the
// schema refuses, gives { ok: false, error } with the sentence to show.
export function checkBaseFormAnswer(key, answer) {
  if (answer === '') {
    return BASE_REQUIRED_SENTENCE[key] === undefined ? { ok: true } : { ok: false, error: BASE_REQUIRED_SENTENCE[key] };
  }
  const checked = checkBaseField(key, answer);
  if (checked.ok) return { ok: true };
  return { ok: false, error: checked.rule === 'too-long' ? baseTooLong(checked.max) : checked.message };
}
