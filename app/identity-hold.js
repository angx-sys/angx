import { readdirSync } from 'node:fs';
import path from 'node:path';
import { Store } from '../src/store.js';
import { copyHeld } from '../src/held-logs.js';
import { looksLikeSeed, SEED_REFUSAL } from '../src/base-setup.js';
import {
  OTHER_SEED, BACKUP_IS_A_BASE, NOT_AN_EXPORT_NEWLINE, NOT_AN_EXPORT_HEADER_LINE, NOT_AN_EXPORT_HEADER,
  EXPORT_NO_ENTRIES,
} from '../src/transfer.js';

// Step D (F21, the sheet D-S1): what the client's main process does to restore a steward's identity from a backup
// folder and the seed. The window never sends a path: the folder of the backup is chosen in a system box here, and the
// window is told only its name. The seed arrives once, as typed text, in the verb `restore`; it is checked, handed to
// `Store.restore` and dropped. No reply, no error text and no state kept here holds it. The only copy that stays is the
// working copy `Store.restore` writes as the file `seed` of the data folder (as `init` does). Sentences: the approved
// ones of and the core's own (src/transfer.js).

const REFUSED = { ok: false, error: 'refused: not a valid request for this step' };
const E1 = 'This could not be done. Try again.';
export const NO_BACKUP_FILES = 'No backup files were found in this folder.';
export const NODE_FILE_MISSING = 'A node file of this backup is missing. Choose a complete backup.';
export const IDENTITY_FILE_MISSING = 'Restore refused: the identity file is missing. '
  + 'Add identity.angx from the backup.';
// A file that fails its check: the window shows this approved sentence (user 2026-12-13) and never the core's
// own, which may name a log. The core's sentence without a name is src/transfer.js `failedCheckSentence`.
export const FILE_FAILED_CHECK = 'A backup file failed its check. Nothing was written.';
const CORE_FAILED_CHECK = 'a backup file failed its check; nothing was written';
const FOLDER_DIALOG = { title: 'Choose the backup folder of the identity.', properties: ['openDirectory'] };
const MAX_TEXT = 2000;

const SAME = new Set([
  OTHER_SEED, BACKUP_IS_A_BASE, NOT_AN_EXPORT_NEWLINE, NOT_AN_EXPORT_HEADER_LINE, NOT_AN_EXPORT_HEADER,
  EXPORT_NO_ENTRIES, IDENTITY_FILE_MISSING,
]);

// What the window may be told of an error: a fixed sentence, or one of two mapped from a core sentence that holds a log
// name; anything else (it may hold a path) is the plain E1 sentence.
function shown(e) {
  const message = e instanceof Error ? e.message : '';
  if (SAME.has(message)) return message;
  const named = /^the backup file for \S+ failed its check; nothing was written$/.test(message);
  if (message === CORE_FAILED_CHECK || named) return FILE_FAILED_CHECK;
  if (/^Restore refused: (op|cm|ds)\/\d+ is missing/.test(message)) return NODE_FILE_MISSING;
  return E1;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function createIdentityHold({ showOpenDialog = async () => ({ canceled: true, filePaths: [] }) } = {}) {
  let chosen = null; // { dir, backup, files }

  const verbs = {
    async folder(dir) {
      chosen = null;
      let picked;
      try {
        picked = await showOpenDialog({ ...FOLDER_DIALOG });
      } catch {
        return { ok: false, error: NO_BACKUP_FILES };
      }
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
      const backup = picked.filePaths[0];
      let names = [];
      try {
        names = readdirSync(backup, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.angx')).map((e) => e.name).sort();
      } catch { /* an unreadable folder holds no backup files */ }
      if (names.length === 0) return { ok: false, error: NO_BACKUP_FILES };
      chosen = { dir, backup, files: names.map((n) => path.join(backup, n)) };
      return { ok: true, name: path.basename(backup) };
    },

    async restore(dir, f) {
      const asked = isObject(f) && typeof f.typed === 'string' && f.typed.length <= MAX_TEXT;
      if (chosen === null || chosen.dir !== dir || !asked) return { ...REFUSED };
      const typed = f.typed.replace(/\s+/g, '');
      if (!looksLikeSeed(typed)) return { ok: false, error: SEED_REFUSAL };
      let store;
      try {
        store = await Store.restore(dir, Buffer.from(typed, 'hex'), chosen.files);
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
      try {
        const st = await store.status();
        const items = await store.list();
        let held = false;
        try {
          const kept = copyHeld(chosen.backup, dir);
          held = kept.logs + kept.bases + kept.forks > 0;
        } catch { /* they are rebuilt at the next visit */ }
        chosen = null;
        return { ok: true, identity: st.identity.slice(0, 8), nodes: items.length, held };
      } catch {
        return { ok: false, error: E1 };
      } finally {
        await store.close();
      }
    },
  };

  return {
    // `folder` is the data folder in use, given by the caller and never by the window; `verb` is one of the fixed words
    async act(folder, verb, fields) {
      if (typeof verb !== 'string' || !Object.hasOwn(verbs, verb) || typeof folder !== 'string') return { ...REFUSED };
      try {
        return await verbs[verb](folder, fields);
      } catch {
        return { ok: false, error: E1 };
      }
    },
  };
}
