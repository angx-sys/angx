import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

// The local library file, library.json in the data folder (D108 (c), D112): whether the library is switched on,
// and which of the owner's nodes are on it. Public ids only, never a secret. Off by default. A missing file
// reads as off with no problem (a first run); a damaged file reads as off with the problem marked, and the
// caller says so with the sentence below (D110 (h)). Nothing here is read from a peer.

// The owner's sentence, exactly as in D110 (h).
export const LIBRARY_SETTINGS_DAMAGED = 'The library settings could not be read, so the library is treated as off.';

// The owner's sentences of step 9.9, exactly as in D114 (f) and (i). The sentence above stays for the tests that
// check it; the screens use these.
export const LIBRARY_DAMAGED_SHOWN = 'The library is off because its settings could not be read.';
export const NOTHING_CHANGED = 'Nothing was changed.';
export const LIBRARY_BUSY =
  "This can't be changed while angx sync or another angx window is running. Stop it, then try again.";

const FILE = 'library.json';
const NOT_VALID = 'the library settings are not valid';
const NODE_ID = /^[0-9a-f]{64}$/;

// True for exactly { on: boolean, nodes: [unique 64-hex ids] } and no other field.
// A list of unique 64-hex ids.
const isIdList = (list) => Array.isArray(list) && list.every((id) => typeof id === 'string' && NODE_ID.test(id))
  && new Set(list).size === list.length;

// Step 17.3b.3 (D217): the file may also hold `replicates`, the nodes of others that the steward
// replicates and has put in the library (ENTRY-FORMAT section 11.1). It is written only when it has an
// entry, so a file without any is exactly the old file, and it is never one of the own `nodes`.
function isValid(settings) {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const keys = Object.keys(settings).sort();
  const plain = keys.length === 2 && keys[0] === 'nodes' && keys[1] === 'on';
  const withList = keys.length === 3 && keys[0] === 'nodes' && keys[1] === 'on' && keys[2] === 'replicates';
  if (!plain && !withList) return false;
  if (typeof settings.on !== 'boolean') return false;
  if (!isIdList(settings.nodes)) return false;
  if (withList) {
    if (!isIdList(settings.replicates)) return false;
    if (settings.replicates.some((id) => settings.nodes.includes(id))) return false;
  }
  return true;
}

// The ids of the nodes of others in the library (second kind of line), [] when there are none or the file is damaged.
export function readLibraryReplicates(dir) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, FILE), 'utf8'));
    return isValid(parsed) && parsed.replicates !== undefined ? [...parsed.replicates] : [];
  } catch {
    return [];
  }
}

// { on, nodes, problem }. problem is null, or 'damaged'.
export function readLibrarySettings(dir) {
  let text;
  try {
    text = readFileSync(path.join(dir, FILE), 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return { on: false, nodes: [], problem: null };
    return { on: false, nodes: [], problem: 'damaged' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { on: false, nodes: [], problem: 'damaged' };
  }
  if (!isValid(parsed)) return { on: false, nodes: [], problem: 'damaged' };
  return { on: parsed.on, nodes: [...parsed.nodes], problem: null };
}

// Writes to a temporary file and renames it over library.json, so a stop half way cannot leave a half-written file.
// `replicates` is kept as the file has it unless the settings give one (an empty one leaves the key out).
export function writeLibrarySettings(dir, settings) {
  const known = ['on', 'nodes', 'replicates'];
  if (settings === null || typeof settings !== 'object' || Object.keys(settings).some((k) => !known.includes(k))) {
    throw new Error(NOT_VALID);
  }
  const replicates = settings.replicates ?? readLibraryReplicates(dir);
  const whole = replicates.length > 0 ? { ...settings, replicates } : { on: settings.on, nodes: settings.nodes };
  if (!isValid(whole)) throw new Error(NOT_VALID);
  const target = path.join(dir, FILE);
  const temporary = `${target}.tmp`;
  const text = replicates.length > 0
    ? { on: whole.on, nodes: whole.nodes, replicates: whole.replicates } : { on: whole.on, nodes: whole.nodes };
  writeFileSync(temporary, JSON.stringify(text, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, target);
}
