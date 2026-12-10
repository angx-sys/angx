import { readdirSync } from 'node:fs';
import path from 'node:path';
import {
  Base, LOGS_NOT_HERE, NOT_EMPTY, NOT_A_FOLDER, NO_BASE_HERE, TWO_FILES_SAME_LOG, BASE_UNFINISHED,
} from '../src/base.js';
import { BASE_RESTORE_REFUSALS } from '../src/transfer.js';
import { Room } from '../src/room.js';
import { privateAddresses } from '../src/private-address.js';
import { seedsMatch } from '../src/crypto.js';
import { readBaseSettings, writeBaseSettings } from '../src/base-settings.js';
import {
  BASE_FORM_KEYS, BASE_REQUIRED_SENTENCE, BASE_RETYPE_WRONG, checkBaseFormAnswer, looksLikeSeed, SEED_REFUSAL,
} from '../src/base-setup.js';
import { HOLDS_A_STEWARD } from '../src/store.js';
import {
  ONLINE_NOTE, ONLINE_ON, ROOM_FULL, HALL_FAILED, startOnline, isAddress, limitsAsked, currentLimits,
  applyLimits, LIMITS_BAD, hallState, hallList, hallCheck, retireIntro, retireNow, RETIRE_QUESTION_TEXT,
  RETIRED_TEXT, NOT_RETIRED_TEXT, SERVING_WARNING,
} from '../src/base-commands.js';

// Step 17.4.4 (D219, owner decisions 2, 3 B and the sheet 17.4-S1): what the client's main process does for a base. The
// window never sends a folder: the caller (app/handlers.js) gives the folder in use, and a reply holds no path. It
// sends only fixed verbs and typed text, and every reply is a plain object. The seed of a new base is made and held
// here; the window is shown it once, the retyped seed is compared here, and nothing is written before it matches (E4,
// D140). The seed is never in any other reply. The room listens only on a private address of this device (never the
// any-address); going online uses the entry points the steward typed and nothing else (no default network). The
// sentences are the command line's own (src/base-commands.js, src/base-setup.js) and the ones approved in D219 (3).

// only a page that is not ours gets here
const REFUSED = { ok: false, error: 'refused: not a valid request for this step' };
const NO_ENTRY = 'Nothing started. Add at least one network entry point first.';
const BAD_ENTRY = 'Nothing started. A network entry point looks like host:port.';
const NO_ADDRESS = 'No private address was found on this device. Turn on the Wi-Fi hotspot first.';
const OFF_BY_ITSELF = 'This base will not go online by itself when it starts.';
const RESTORE_DIALOG = { title: 'Choose the backup folder of this base', properties: ['openDirectory'] };
const MAX_TEXT = 2000;
// E1 (17.4f, owner 2026-11-30): the text of an unexpected error may hold a path (D43, D65), so it never reaches the
// window. An error text goes through only when it equals one of the fixed sentences the core or the client already
// exports (none holds a path); everything else is E1. There is no check of the error's code: only the text counts.
const E1 = 'This could not be done. Try again.';
const OWN_SENTENCES = new Set([
  LOGS_NOT_HERE, SEED_REFUSAL, BASE_RETYPE_WRONG, LIMITS_BAD, HOLDS_A_STEWARD, ...Object.values(BASE_REQUIRED_SENTENCE),
  NOT_EMPTY, NOT_A_FOLDER, NO_BASE_HERE, TWO_FILES_SAME_LOG, BASE_UNFINISHED, ...BASE_RESTORE_REFUSALS,
]);
function shown(e) {
  const message = e instanceof Error ? e.message : '';
  return OWN_SENTENCES.has(message) ? message : E1;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.length <= MAX_TEXT;

export function createBaseHold({
  showOpenDialog = async () => ({ canceled: true, filePaths: [] }), loopback = false, interfaces, now = Date.now,
} = {}) {
  let session = null; // { dir, base, room, online, name, retired, warned, successor }
  let setup = null; // { dir, form, seed (a Buffer, held until the retype matches) }
  let restore = null; // { dir, files }

  const addresses = () => privateAddresses(interfaces).filter((h) => loopback || h !== '127.0.0.1');

  async function closeSession() {
    const s = session;
    session = null;
    if (s === null) return;
    await s.online?.stop().catch(() => {});
    await s.room?.close().catch(() => {});
    await s.base.close().catch(() => {});
  }

  function forgetSetup() {
    if (setup !== null && setup.seed !== undefined) setup.seed.fill(0);
    setup = null;
    restore = null;
  }

  async function stopOnline() {
    if (session?.online) {
      await session.online.stop().catch(() => {});
      session.online = null;
    }
  }

  async function closeRoom() {
    await stopOnline();
    if (session?.room) {
      await session.room.close().catch(() => {});
      session.room = null;
    }
  }

  async function openRoom(host) {
    const list = addresses();
    if (list.length === 0) return { ok: false, error: NO_ADDRESS };
    const chosen = host === undefined ? list[0] : host;
    if (typeof chosen !== 'string' || !list.includes(chosen)) return { ...REFUSED };
    if (session.room) return { ok: true };
    session.room = await Room.start(session.base, { host: chosen, port: 0, now });
    return { ok: true };
  }

  async function view() {
    const s = session;
    const settings = readBaseSettings(s.dir);
    const list = addresses();
    const room = s.room;
    const notices = [];
    if (room) {
      try { if (room.full()) notices.push(ROOM_FULL); } catch { /* measured again at the next look */ }
      if ((room.hall?.stats?.lastError ?? null) !== null) notices.push(HALL_FAILED);
    }
    const address = room ? room.address() : null;
    return {
      ok: true,
      name: s.name,
      baseId: s.base.baseId,
      retired: s.retired,
      room: {
        open: room !== null, host: address?.host ?? null, port: address?.port ?? null,
        code: room ? room.code() : null, timeLeft: room ? room.codeTimeLeft() : null,
      },
      addresses: list,
      noAddress: list.length === 0,
      online: { running: s.online !== null, saved: settings.online, entries: settings.bootstrap },
      firstOnline: settings.online === null && !s.warned,
      warnings: [SERVING_WARNING],
      limits: currentLimits(s.base.dir),
      notices,
    };
  }

  async function open(dir, fields) {
    if (session !== null && session.dir !== dir) await closeSession();
    if (session === null) {
      let base;
      try {
        base = await Base.open(dir);
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
      let name = null;
      let retired = false;
      try {
        name = (await base.readLog('base/identity')).blocks[0]?.body?.name ?? null;
        retired = (await base.readLog('base/collection')).blocks.some((b) => b.body?.action === 'retired');
      } catch { /* a log that cannot be read leaves the name empty; the screens say what they can */ }
      session = {
        dir, base, room: null, online: null, name, retired, warned: false, successor: undefined, asked: false,
      };
      if (!retired) {
        const host = isObject(fields) && 'host' in fields ? fields.host : undefined;
        const opened = await openRoom(host);
        if (!opened.ok && opened.error !== NO_ADDRESS) {
          await closeSession();
          return opened;
        }
        const saved = readBaseSettings(dir);
        if (session.room && saved.online === true && saved.bootstrap.length > 0) {
          try {
            session.online = await startOnline(session.base, session.room, saved.bootstrap);
          } catch {
            session.online = null;
          }
        }
      }
    }
    return view();
  }

  // ---- the verbs: a fixed set of words; anything else is refused ----
  const verbs = {
    async form(dir, f) {
      if (!isObject(f) || !BASE_FORM_KEYS.every((k) => text(f[k]))) return { ...REFUSED };
      try {
        Base.checkFolder(dir);
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
      const form = {};
      for (const key of BASE_FORM_KEYS) {
        const answer = f[key].trim();
        const checked = checkBaseFormAnswer(key, answer);
        if (!checked.ok) return { ok: false, field: key, error: checked.error };
        if (answer !== '') form[key] = answer;
      }
      try {
        Base.checkForm(form);
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
      forgetSetup();
      setup = { dir, form, seed: undefined };
      return { ok: true };
    },

    async seed(dir) {
      if (setup === null || setup.dir !== dir) return { ...REFUSED };
      if (setup.seed === undefined) setup.seed = Base.newSeed();
      return { ok: true, seed: setup.seed.toString('hex') };
    },

    async check(dir, f) {
      const ready = setup !== null && setup.dir === dir && setup.seed !== undefined;
      if (!ready || !isObject(f) || !text(f.typed)) return { ...REFUSED };
      if (!seedsMatch(setup.seed.toString('hex'), f.typed)) return { ok: false, error: BASE_RETYPE_WRONG };
      const { form, seed } = setup;
      try {
        const { base } = await Base.init(dir, form, { seed });
        const baseId = base.baseId;
        await base.close();
        forgetSetup();
        return { ok: true, baseId };
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
    },

    async 'restore-folder'(dir) {
      let picked;
      try {
        picked = await showOpenDialog({ ...RESTORE_DIALOG });
      } catch {
        return { ok: false, error: LOGS_NOT_HERE };
      }
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true };
      const folder = picked.filePaths[0];
      let names = [];
      try {
        names = readdirSync(folder, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.angx')).map((e) => e.name).sort();
      } catch { /* an unreadable folder holds no logs */ }
      if (names.length === 0) return { ok: false, error: LOGS_NOT_HERE };
      restore = { dir, files: names.map((n) => path.join(folder, n)) };
      return { ok: true, name: path.basename(folder) };
    },

    async restore(dir, f) {
      if (restore === null || restore.dir !== dir || !isObject(f) || !text(f.typed)) return { ...REFUSED };
      const typed = f.typed.replace(/\s+/g, '');
      if (!looksLikeSeed(typed)) return { ok: false, error: SEED_REFUSAL };
      try {
        const base = await Base.restore(dir, Buffer.from(typed, 'hex'), restore.files);
        const baseId = base.baseId;
        await base.close();
        forgetSetup();
        return { ok: true, baseId };
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
    },

    open: (dir, f) => open(dir, f),

    async state(dir) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      return view();
    },

    async 'room-close'(dir) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      await closeRoom();
      return view();
    },

    async 'room-open'(dir, f) {
      if (session === null || session.dir !== dir || session.retired) return { ...REFUSED };
      const host = isObject(f) && 'host' in f ? f.host : undefined;
      const opened = await openRoom(host);
      return opened.ok ? view() : opened;
    },

    async 'online-go'(dir, f) {
      const free = session !== null && session.dir === dir && session.room !== null && session.online === null;
      if (!free) return { ...REFUSED };
      const entries = isObject(f) && Array.isArray(f.entries) ? f.entries : null;
      if (entries === null || !entries.every(text)) return { ...REFUSED };
      const given = [...new Set(entries.map((e) => e.trim()).filter((e) => e !== ''))];
      if (given.length === 0) return { ok: false, error: NO_ENTRY };
      if (!given.every(isAddress)) return { ok: false, error: BAD_ENTRY };
      try {
        session.online = await startOnline(session.base, session.room, given);
      } catch (e) {
        session.online = null;
        return { ok: false, error: shown(e) };
      }
      session.warned = true;
      return { ...(await view()), note: ONLINE_NOTE };
    },

    async 'online-stop'(dir) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      await stopOnline();
      return view();
    },

    async 'online-saved'(dir, f) {
      const typed = isObject(f) && typeof f.on === 'boolean' && Array.isArray(f.entries) && f.entries.every(text);
      if (session === null || session.dir !== dir || !typed) return { ...REFUSED };
      const kept = readBaseSettings(dir);
      const given = [...new Set(f.entries.map((e) => e.trim()).filter((e) => e !== ''))];
      if (!given.every(isAddress)) return { ok: false, error: BAD_ENTRY };
      const bootstrap = given.length > 0 ? given : kept.bootstrap;
      if (f.on && bootstrap.length === 0) return { ok: false, error: NO_ENTRY };
      writeBaseSettings(dir, { online: f.on, bootstrap });
      return { ...(await view()), note: f.on ? ONLINE_ON : OFF_BY_ITSELF };
    },

    async limits(dir, f) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      const typedBoth = isObject(f) && typeof f.mb === 'string' && typeof f.copies === 'string';
      if (!typedBoth) return { ok: false, error: LIMITS_BAD };
      const asked = limitsAsked(f.mb, f.copies);
      if (asked === null) return { ok: false, error: LIMITS_BAD };
      return { ok: true, lines: applyLimits(session.base.dir, asked) };
    },

    async hall(dir) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      return { ok: true, ...hallList(await hallState(session.base, session.room)) };
    },

    async 'hall-check'(dir) {
      if (session === null || session.dir !== dir) return { ...REFUSED };
      const checked = hallCheck(await hallState(session.base, session.room));
      return checked.error === undefined ? { ok: true, lines: checked.lines } : { ok: false, error: checked.error };
    },

    async 'retire-ask'(dir, f) {
      if (session === null || session.dir !== dir || session.retired) return { ...REFUSED };
      const given = isObject(f) && text(f.successor) && f.successor.trim() !== '' ? f.successor.trim() : undefined;
      const intro = retireIntro(session.base, given);
      if (intro.error !== undefined) return { ok: false, error: intro.error };
      session.successor = given;
      session.asked = true;
      return { ok: true, lines: intro.lines, question: RETIRE_QUESTION_TEXT };
    },

    async retire(dir, f) {
      const asked = session !== null && session.dir === dir && session.asked;
      if (!asked || !isObject(f) || typeof f.yes !== 'boolean') return { ...REFUSED };
      session.asked = false;
      if (!f.yes) return { ok: true, lines: [NOT_RETIRED_TEXT] };
      const done = await retireNow(session.base, session.successor);
      if (done.error !== undefined) return { ok: false, error: done.error };
      session.retired = true;
      await closeRoom();
      return { ok: true, lines: [RETIRED_TEXT] };
    },
  };

  return {
    // `folder` is the folder in use, given by the caller and never by the window; `verb` is one of the fixed words
    async act(folder, verb, fields) {
      if (typeof verb !== 'string' || !Object.hasOwn(verbs, verb)) return { ...REFUSED };
      if (typeof folder !== 'string') return { ...REFUSED };
      try {
        return await verbs[verb](folder, fields);
      } catch (e) {
        return { ok: false, error: shown(e) };
      }
    },
    async closeAll() {
      forgetSetup();
      await closeSession();
    },
  };
}
