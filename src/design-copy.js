import { blockFromBytes, verifyEntries } from './log.js';

// A design log received from another client or left in a room (step 14.4; D144 A1 and C13, ENTRY-FORMAT 15.3 and 15.6).
// Two things live here: which design a node cites, and the check of a design log taken from a peer. The check looks at
// the length and the byte length BEFORE any block is downloaded (D143 (10), (13)): Hypercore commits both only
// after the signature over the tree has been checked, so a peer cannot name a smaller size than the log has
// (checked in source: hypercore 11.39.0 lib/core.js, as in src/room.js). Nothing here writes a file or lists a copy.

export const MAX_DESIGN_ENTRIES = 10000;
export const MAX_DESIGN_BYTES = 64 * 1024 * 1024;
export const DESIGN_DOWNLOAD_MS = 120000; // how long the download of one design may take once its length is known

// The design id a built_from text cites: `hyper://` + 64 lowercase hex with an optional /path, or the bare 64-hex id.
// Anything else (a web link, upper case, a shorter or longer id) cites nothing.
export function citedDesignId(text) {
  if (typeof text !== 'string') return null;
  const isId = (value) => /^[0-9a-f]{64}$/.test(value);
  if (!text.startsWith('hyper://')) return isId(text) ? text : null;
  const id = text.slice(8, 72);
  const path = text.slice(72);
  return isId(id) && (path === '' || (path.startsWith('/') && !/\s/.test(path))) ? id : null;
}

// The ids cited by a node log: the register entry (seq 0) only, a later entry never counts.
export function citedFromBlocks(blocks) {
  const first = Array.isArray(blocks) ? blocks[0]?.body : undefined;
  if (first?.type !== 'register') return [];
  const id = citedDesignId(first.built_from);
  return id === null ? [] : [id];
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Takes one design log from a core that a peer is serving: waits for it to have `minLength` entries, checks the
// limits, only then downloads it, and checks the single signer and the entries as a design log of `designId`.
// Resolves with
// { ok: true, length, byteLength } or { ok: false, reason }, reason one of 'stopped', 'too-long', 'too-big',
// 'bad-signer', 'bad-entries', 'timeout' (the download took longer than `downloadMs`:
// a peer announced a log and does not serve it; the blocks that came stay in the store, unlisted).
// The length used is the one recorded before the download: whatever a peer appends later
// is never downloaded. `stopped()` ends the waiting (the sync was stopped, or the copy is over).
export async function takeDesign(core, designId, {
  maxEntries = MAX_DESIGN_ENTRIES, maxBytes = MAX_DESIGN_BYTES, stopped = () => false, pollMs = 50, minLength = 1,
  downloadMs = DESIGN_DOWNLOAD_MS,
} = {}) {
  try {
    await core.ready();
    // One update waits at a time: a new one every poll would pile up while nobody serves the log.
    let waiting = null;
    while (core.length < minLength) {
      if (stopped()) return { ok: false, reason: 'stopped' };
      waiting ??= core.update({ wait: true }).catch(() => {}).finally(() => { waiting = null; });
      await Promise.race([waiting, wait(pollMs)]);
      if (core.length < minLength) await wait(pollMs); // an update with no peer returns at once: never spin
    }
    const info = await core.info();
    if (info.length > maxEntries) return { ok: false, reason: 'too-long' };
    if (info.byteLength > maxBytes) return { ok: false, reason: 'too-big' };
    // A limit of zero or less is over at once: no download is started and no timer races it (step FD.6).
    if (downloadMs <= 0) return { ok: false, reason: stopped() ? 'stopped' : 'timeout' };
    const range = core.download({ start: 0, end: info.length });
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, downloadMs)); });
    const outcome = await Promise.race([range.done().then(() => 'done'), late]).finally(() => clearTimeout(timer));
    if (outcome === 'timeout') {
      range.destroy();
      return { ok: false, reason: stopped() ? 'stopped' : 'timeout' };
    }
    const signers = core.manifest?.signers;
    if (!signers || signers.length !== 1 || Buffer.from(signers[0].publicKey).toString('hex') !== designId) {
      return { ok: false, reason: 'bad-signer' };
    }
    const blocks = [];
    for (let i = 0; i < info.length; i++) blocks.push(blockFromBytes(Buffer.from(await core.get(i, { wait: false }))));
    if (!verifyEntries(designId, blocks, 'design')) return { ok: false, reason: 'bad-entries' };
    return { ok: true, length: info.length, byteLength: info.byteLength };
  } catch {
    return { ok: false, reason: stopped() ? 'stopped' : 'bad-entries' };
  }
}
