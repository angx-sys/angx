import path from 'node:path';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { blockFromBytes, verifyEntries } from './log.js';
import { blockHash } from './partners-facts.js';
import { MAX_BASE_LOG_ENTRIES } from './partners.js';
import { makeProof, noteFork, readForkFolder } from './fork-proof.js';

// The three logs of every base this base has a standing line with, kept whole on disk (step 15.7b, D174; D165 (6),
// D172 (4)). They are public signed logs, kept in one plain file for each base: <base folder>/partners/<Base ID>.json,
// mode 0600, the blocks in text form. Every read checks every block again (signer, chain, entry format, the identity
// entry naming the other two logs), so a damaged or altered file counts as not held. A snapshot is kept only if it is
// at least as long as what is held, extends it (the held blocks are its first blocks), and fits the folder cap.
// Nothing is ever deleted by this code: a longer snapshot replaces the file by a rename. No network here:
// src/base-replicate.js fetches, this file only stores and reads.

const HEX64 = /^[0-9a-f]{64}$/;
const CITATION = /^([0-9a-f]{64}):(\d+):([0-9a-f]{64})$/;
export const DEFAULT_MAX_PARTNER_BYTES = 1024 * 1024 * 1024;
const KINDS = ['identity', 'collection', 'partners'];

// Reads and checks a candidate { identity, collection, partners } (arrays of blocks) for the base `baseId`; returns the
// held-base shape of src/partners-facts.js or null.
function checked(baseId, logs) {
  try {
    if (!HEX64.test(baseId) || !logs || KINDS.some((k) => !Array.isArray(logs[k]))) return null;
    const { identity, collection, partners } = logs;
    if (identity.length !== 1 || !verifyEntries(baseId, identity, 'base')) return null;
    const named = identity[0].body;
    if (!HEX64.test(named.collection_node_id) || !HEX64.test(named.partners_node_id)) return null;
    if (collection.length > MAX_BASE_LOG_ENTRIES || partners.length > MAX_BASE_LOG_ENTRIES) return null;
    if (collection.length > 0 && !verifyEntries(named.collection_node_id, collection, 'collection')) return null;
    if (partners.length > 0 && !verifyEntries(named.partners_node_id, partners, 'partners')) return null;
    return {
      id: baseId,
      identity,
      collectionId: named.collection_node_id,
      partnersId: named.partners_node_id,
      collection,
      partners,
    };
  } catch {
    return null;
  }
}

const sameBytes = (a, b) => Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)) === 0;
const sameStart = (held, longer) => held.every((b, i) => longer[i] && sameBytes(b, longer[i]));
const text64 = (blocks) => blocks.map((b) => Buffer.from(b.bytes).toString('base64'));

export class PartnerLogs {
  #dir;
  #maxBytes;

  constructor(baseDir, { maxBytes = DEFAULT_MAX_PARTNER_BYTES } = {}) {
    this.#dir = path.join(baseDir, 'partners');
    this.#maxBytes = maxBytes;
  }

  get dir() { return this.#dir; }

  // The proofs of forks noted in this folder (step 16.4): a Map of log id -> proof, each checked again now.
  forks() { return readForkFolder(path.join(this.#dir, 'forks')); }

  #file(baseId) { return path.join(this.#dir, `${baseId}.json`); }

  // the base ids with a file here
  list() {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir).map((f) => /^([0-9a-f]{64})\.json$/.exec(f)?.[1]).filter(Boolean);
  }

  // The held logs of one base, checked again, or null (nothing held, a link, damaged, or failing a check).
  read(baseId) {
    if (!HEX64.test(baseId)) return null;
    try {
      const file = this.#file(baseId);
      if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return null;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed?.base !== baseId) return null;
      const logs = {};
      for (const k of KINDS) {
        if (!Array.isArray(parsed[k]) || parsed[k].some((s) => typeof s !== 'string')) return null;
        logs[k] = parsed[k].map((s) => blockFromBytes(Buffer.from(s, 'base64')));
      }
      return checked(baseId, logs);
    } catch {
      return null;
    }
  }

  // every held base that still reads and checks, in the shape the model is given
  bases() {
    return this.list().map((id) => this.read(id)).filter(Boolean);
  }

  #sizeNow() {
    if (!existsSync(this.#dir)) return 0;
    return readdirSync(this.#dir).reduce((sum, f) => sum + statSync(path.join(this.#dir, f)).size, 0);
  }

  // Keep a snapshot. { ok: true } or { ok: false, why }: 'invalid' (does not read as this base's three logs),
  // 'shorter' (a log is shorter than the one held), 'fork' (the held blocks are not its first blocks), 'cap' (the
  // folder would pass its cap).
  async write(baseId, logs) {
    const next = checked(baseId, logs);
    if (next === null) return { ok: false, why: 'invalid' };
    const held = this.read(baseId);
    if (held !== null) {
      // step 16.4 (D199): a log that differs from the held one at a held number is a fork, whatever else is said of it
      // below: the proof of each log that forked is kept, and the held copy stays (first seen)
      const ids = { identity: baseId, collection: next.collectionId, partners: next.partnersId };
      for (const k of KINDS) {
        const proof = makeProof(ids[k], held[k], next[k]);
        if (proof !== null) noteFork(path.join(this.#dir, 'forks'), proof);
      }
      for (const k of ['collection', 'partners']) {
        if (next[k].length < held[k].length) return { ok: false, why: 'shorter' };
      }
      for (const k of KINDS) if (!sameStart(held[k], next[k])) return { ok: false, why: 'fork' };
    }
    const text = JSON.stringify({
      base: baseId,
      identity: text64(next.identity),
      collection: text64(next.collection),
      partners: text64(next.partners),
    });
    const file = this.#file(baseId);
    const own = existsSync(file) ? statSync(file).size : 0;
    if (this.#sizeNow() - own + Buffer.byteLength(text) > this.#maxBytes) return { ok: false, why: 'cap' };
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
    return { ok: true };
  }
}

// Which bases the base has a standing line with, read from its own partner log (`ownPartners`, blocks) and from the
// partner logs it holds (`held`: held-base shapes). Returns { standing, ended, pending }: the base ids with a line that
// has not been ended, the base ids whose lines have all been ended, and `joined` entries whose line sits in a log not
// held yet ({ partnersId, seq }: the partner log to fetch first). A line is ended by a `withdrawn` or a `cut` that
// cites it, in the base's own log or in a held one (ENTRY-FORMAT 16.3 to 16.6). A `joined` counts only if the
// `accepted` it cites names this base as the proposer (16.4).
export function partnerLines({ ownBaseId, ownPartnersId, ownPartners, held }) {
  const logs = new Map([[ownPartnersId, ownPartners]]);
  for (const b of held) logs.set(b.partnersId, b.partners);
  const endedCitations = new Set();
  for (const blocks of logs.values()) {
    for (const b of blocks) {
      const ends = b.body?.action === 'withdrawn' || b.body?.action === 'cut';
      if (ends && typeof b.body.line === 'string') endedCitations.add(b.body.line);
    }
  }
  const seen = new Map();
  const pending = [];
  const note = (other, citation) => {
    const entry = seen.get(other) ?? { stands: false };
    if (!endedCitations.has(citation)) entry.stands = true;
    seen.set(other, entry);
  };
  ownPartners.forEach((b, seq) => {
    const body = b.body ?? {};
    if (body.action === 'accepted' && HEX64.test(body.from_base_id) && body.from_base_id !== ownBaseId) {
      note(body.from_base_id, `${ownPartnersId}:${seq}:${blockHash(b.bytes)}`);
    } else if (body.action === 'joined') {
      const m = CITATION.exec(body.line ?? '');
      if (!m) return;
      const theirs = logs.get(m[1]);
      if (!theirs) {
        pending.push({ partnersId: m[1], seq: Number(m[2]) });
        return;
      }
      const accepted = theirs[Number(m[2])];
      const names = accepted && blockHash(accepted.bytes) === m[3] && accepted.body.action === 'accepted'
        && accepted.body.from_base_id === ownBaseId && HEX64.test(accepted.body.base_id);
      if (names) note(accepted.body.base_id, body.line);
    }
  });
  const standing = new Set();
  const ended = new Set();
  for (const [other, { stands }] of seen) (stands ? standing : ended).add(other);
  return { standing, ended, pending };
}
