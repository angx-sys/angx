import { validateBody, SchemaError } from './schema.js';
import { blake2b256, sign, verify } from './crypto.js';
import { checkWitnessProofs } from './witness-proof.js';
import { checkLineProofs } from './line-proof.js';

// Exported only so test/canonicalize.test.js can reach it: no valid entry reaches some of its branches.
export function canonicalize(obj) {
  if (obj === null) return 'null';
  if (typeof obj === 'boolean') return obj ? 'true' : 'false';
  if (typeof obj === 'number') {
    if (!Number.isInteger(obj)) throw new Error('Canonical JSON: no decimals');
    return obj.toString();
  }
  if (typeof obj === 'string') {
    let s = '"';
    for (let i = 0; i < obj.length; i++) {
      const c = obj.charCodeAt(i);
      if (c === 0x22) s += '\\"';
      else if (c === 0x5c) s += '\\\\';
      else if (c === 0x08) s += '\\b';
      else if (c === 0x09) s += '\\t';
      else if (c === 0x0a) s += '\\n';
      else if (c === 0x0c) s += '\\f';
      else if (c === 0x0d) s += '\\r';
      else if (c < 0x20) {
        s += '\\u' + ('0000' + c.toString(16)).slice(-4);
      } else {
        s += obj[i];
      }
    }
    s += '"';
    return s;
  }
  if (Array.isArray(obj)) throw new Error('Canonical JSON: no arrays');
  if (typeof obj === 'object') {
    const keys = Object.keys(obj).sort();
    const parts = [];
    for (const k of keys) {
      parts.push(canonicalize(k) + ':' + canonicalize(obj[k]));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error('Canonical JSON: unsupported type');
}

// Free-text fields are stored trimmed and NFC-normalized (D13, ENTRY-FORMAT section 2).
const TEXT_FIELDS = ['name', 'description', 'location', 'contact', 'built_from', 'message', 'attachment', 'source',
  'reason'];

function storedText(value) {
  return value.trim().normalize('NFC');
}

// The block for stored or imported bytes. Text that is not an entry (not JSON, or JSON that is not an object,
// such as null) gives no body and no sig, and the check then fails the log; reading never throws (D38: every
// other case fails closed).
export function blockFromBytes(bytes) {
  let parsed = null;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { /* not readable: the check fails it */ }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(parsed)) return { bytes, body: null, sig: null };
  const body = isObject(parsed.body) ? parsed.body : null;
  const sig = typeof parsed.sig === 'string' ? parsed.sig : null;
  return { bytes, body, sig };
}

export class Log {
  constructor(nodeIdHex, secretKeyHex) {
    this.nodeId = nodeIdHex;
    // The 64-byte secret key is the 32-byte seed with the public key after it; crypto.js signs from the seed.
    this.seedHex = secretKeyHex.slice(0, 64);
    this.blocks = [];
    this.prevHash = null;
  }

  hydrate(loadedBlocks) {
    this.blocks = loadedBlocks;
    if (loadedBlocks.length > 0) {
      const last = loadedBlocks[loadedBlocks.length - 1];
      this.prevHash = blake2b256(last.bytes.toString('hex'));
    }
  }

  // The body that append would sign for rawBody, after the same checks, or a throw with the same error. Nothing is
  // signed or added (10.5b, M1: lets a caller refuse a signal before it does anything else).
  check(rawBody) {
    return this.#buildBody(rawBody);
  }

  #buildBody(rawBody) {
    const seq = this.blocks.length;
    // An identity log is exactly one identity entry (ENTRY-FORMAT section 5); so is a base's one (section 14.2).
    if (seq > 0 && (this.blocks[0].body.type === 'identity' || this.blocks[0].body.type === 'base')) {
      throw new Error('Identity log holds exactly one entry');
    }
    // D165 (ENTRY-FORMAT 17.7, 18.1): nothing is added after a `retired` entry of a base's collection log, and a
    // second `retired` entry is refused too (W29, approved sentence).
    const retired = this.blocks.some((b) => b.body.type === 'collection' && b.body.action === 'retired');
    if (rawBody?.type === 'collection' && retired) {
      throw new Error('Collection log is retired: refusing to append after retirement');
    }
    let prev = null;
    if (seq > 0) prev = this.prevHash;
    
    const body = Object.assign({}, rawBody, {
      node_id: this.nodeId,
      seq: seq,
      prev: prev
    });
    
    for (const f of TEXT_FIELDS) {
      if (typeof body[f] === 'string') body[f] = storedText(body[f]);
    }

    const v = validateBody(body, { registering: true });
    if (!v.ok) throw new SchemaError(v);
    // D144: the receipt or the slip inside a witness entry must check, or the entry is never signed.
    const proof = checkWitnessProofs(body);
    if (!proof.ok) throw new SchemaError(proof);
    // D165, D167: the peers' signatures, the receipt and the slip inside a partner or collection entry must check too
    const line = checkLineProofs(body);
    if (!line.ok) throw new SchemaError(line);
    return body;
  }

  append(rawBody) {
    const body = this.#buildBody(rawBody);
    const canonBody = canonicalize(body);
    const prefix = Buffer.from('angx/entry/v1\x00');
    const bodyBytes = Buffer.from(canonBody, 'utf8');
    const msg = Buffer.concat([prefix, bodyBytes]);
    const sigHex = sign(this.seedHex, msg.toString('hex'));
    
    const blockObj = { body: body, sig: sigHex };
    const canonBlock = canonicalize(blockObj);
    const blockBytes = Buffer.from(canonBlock, 'utf8');
    this.prevHash = blake2b256(blockBytes.toString('hex'));
    
    this.blocks.push({ bytes: blockBytes, body: body, sig: sigHex });
    return { body: body, sig: sigHex };
  }

  verify(kind) {
    return Log.verifyBlocks(this.blocks, kind);
  }

  // The checks themselves. They need no secret key, so verify() and verifyEntries() share them.
  // `kind` is the kind of log being checked (ENTRY-FORMAT section 5): 'identity' (exactly one entry, of type
  // identity) or 'node' (the first entry is of type register; the seq and type rules already make every later
  // entry a signal). With no kind the entries are checked on their own, as before; any other kind fails.
  static verifyBlocks(blocks, kind) {
    if (kind !== undefined) {
      const first = blocks[0]?.body?.type;
      if (kind === 'identity') {
        if (blocks.length !== 1 || first !== 'identity') return false;
      } else if (kind === 'base') {
        if (blocks.length !== 1 || first !== 'base') return false;
      } else if (kind === 'design') {
        if (first !== 'design') return false; // D144: a design log starts with its design entry
      } else if (kind === 'collection' || kind === 'partners') {
        // D165: a base's collection log and partner log have no fixed first entry; each holds one type, checked below
      } else if (kind !== 'node' || first !== 'register') {
        return false;
      }
    }
    let expectedPrev = null;
    let expectedSeq = 0;
    let firstNodeId = null;
    let firstType = null;
    const prefix = Buffer.from('angx/entry/v1\x00');
    
    for (const b of blocks) {
      const body = b.body;
      const sigHex = b.sig;

      // A block with no readable body fails the log; it is never an error (D38).
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
      if (firstNodeId === null) { firstNodeId = body.node_id; firstType = body.type; }
      if (body.node_id !== firstNodeId) return false;
      if (body.seq !== expectedSeq) return false;
      if (expectedSeq > 0 && (firstType === 'identity' || firstType === 'base')) return false;
      if (body.prev !== expectedPrev) return false;
      if (!validateBody(body).ok) return false;
      if (!checkWitnessProofs(body).ok) return false;
      if (!checkLineProofs(body).ok) return false;
      // D144: a design log holds only a design and its versions; a node log never holds either.
      const isDesignType = body.type === 'design' || body.type === 'design-version';
      if (kind === 'design' && !isDesignType) return false;
      if (kind === 'node' && isDesignType) return false;
      // D165: a base's logs hold only their own type, and a node log never holds either
      if (kind === 'collection' && body.type !== 'collection') return false;
      if (kind === 'partners' && body.type !== 'partner') return false;
      if (kind === 'node' && (body.type === 'collection' || body.type === 'partner')) return false;
      for (const f of TEXT_FIELDS) {
        if (typeof body[f] === 'string' && body[f] !== storedText(body[f])) return false;
      }
      
      const canonBody = canonicalize(body);
      const bodyBytes = Buffer.from(canonBody, 'utf8');
      const msg = Buffer.concat([prefix, bodyBytes]);
      // crypto.js refuses a sig that is not exactly 128 lowercase hex characters (ENTRY-FORMAT sections 1, 3, 6).
      if (!verify(body.node_id, msg.toString('hex'), sigHex)) return false;
      
      // The stored bytes must be exactly the canonical encoding (ENTRY-FORMAT section 1).
      const blockObj = { body: body, sig: sigHex };
      const canonBytes = Buffer.from(canonicalize(blockObj), 'utf8');
      if (!Buffer.isBuffer(b.bytes) || !b.bytes.equals(canonBytes)) return false;

      // The chain hashes the stored bytes (ENTRY-FORMAT section 4).
      expectedPrev = blake2b256(b.bytes.toString('hex'));
      expectedSeq++;
    }
    return true;
  }

  getBlocks() {
    return this.blocks;
  }
}

// Verify-only check of stored entries for a node_id, with no secret key (step 8.11, D83). False unless the list is
// not empty, every entry belongs to nodeIdHex, and every check of Log.verify(kind) passes. Never throws.
export function verifyEntries(nodeIdHex, blocks, kind) {
  try {
    if (typeof nodeIdHex !== 'string' || !Array.isArray(blocks) || blocks.length === 0) return false;
    if (blocks[0].body.node_id !== nodeIdHex) return false;
    return Log.verifyBlocks(blocks, kind);
  } catch {
    return false;
  }
}
