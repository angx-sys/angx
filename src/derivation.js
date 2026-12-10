import sodium from 'sodium-universal';
import Hypercore from 'hypercore';

// Reproduce Corestore's NS constant: blake2b(blake2b('corestore') + 0x00)
const nsBase = Buffer.alloc(32);
sodium.crypto_generichash(nsBase, Buffer.from('corestore'));
const ns33 = Buffer.alloc(33);
nsBase.copy(ns33);
ns33[32] = 0;
const NS = Buffer.alloc(32);
sodium.crypto_generichash(NS, ns33);

const DEFAULT_NAMESPACE = Buffer.alloc(32); // 32 zero bytes

// Names are "identity", "op/<n>" or "cm/<n>"; n is a plain whole number with no leading zeros (ENTRY-FORMAT section 9).
const KEY_NAME = /^(identity|op\/(0|[1-9][0-9]*)|cm\/(0|[1-9][0-9]*))$/;

// The one sentence for a log name that is not valid (D97). It repeats nothing that was typed.
export const NOT_A_LOG_NAME = 'not a valid log name: use identity, op/<number> or cm/<number>, such as op/0';

// True when `name` is a valid log name (D97): identity, or op/ or cm/ and a whole number without leading zeros.
export function isLogName(name) {
  return typeof name === 'string' && KEY_NAME.test(name);
}

// The signer for any name. Corestore does: crypto_generichash_batch(out, [NS, namespace, name], primaryKey)
function deriveNamedSigner(seedBuffer, name) {
  const seed = Buffer.alloc(32);
  sodium.crypto_generichash_batch(seed, [NS, DEFAULT_NAMESPACE, Buffer.from(name)], seedBuffer);

  const pub = Buffer.alloc(32);
  const sec = Buffer.alloc(64);
  sodium.crypto_sign_seed_keypair(pub, sec, seed);
  return { pub: pub.toString('hex'), sec: sec.toString('hex') };
}

export function deriveSigner(seedBuffer, name) {
  if (!isLogName(name)) {
    throw new Error(NOT_A_LOG_NAME);
  }
  return deriveNamedSigner(seedBuffer, name);
}

// The one sentence for a node id that is not 64 lowercase hex characters (the strict form of ENTRY-FORMAT section 6).
export const NOT_A_NODE_ID = 'not a valid node id: it must be exactly 64 lowercase hex characters';

// The Hypercore key of a core whose only signer is `nodeIdHex` (D108 (a)): the hash of the manifest, version 1.
// Hypercore.key is Hypercore's own public function (hypercore 11.39.0, index.js 133); Corestore uses it for the same
// manifest (corestore 7.15.0, index.js 709-720). Pure calculation: no store and no network.
export function logKeyFromNodeId(nodeIdHex) {
  if (typeof nodeIdHex !== 'string' || !/^[0-9a-f]{64}$/.test(nodeIdHex)) {
    throw new Error(NOT_A_NODE_ID);
  }
  return Hypercore.key(Buffer.from(nodeIdHex, 'hex'), { version: 1 }).toString('hex');
}

// The library's own signer and Hypercore key (D111). "library" is not a log name (isLogName stays as it is), so it
// has its own function. `sec` is the secret half: keep it inside the process and never print it.
export function deriveLibrary(seedBuffer) {
  const signer = deriveNamedSigner(seedBuffer, 'library');
  return { pub: signer.pub, sec: signer.sec, key: logKeyFromNodeId(signer.pub) };
}

// A design's log (D144, ENTRY-FORMAT sections 9 and 15.3): ds/<n>, n a whole number with no leading zeros. Not a
// steward log name either: `isLogName` and `deriveSigner` never accept it (their sentence is unchanged), and
// `deriveDesignSigner` accepts nothing else, so a design key can never be mistaken for a node key.
const DESIGN_NAME = /^ds\/(0|[1-9][0-9]*)$/;

export const NOT_A_DESIGN_NAME = 'not a valid design log name: use ds/<number>, such as ds/0';

export function isDesignLogName(name) {
  return typeof name === 'string' && DESIGN_NAME.test(name);
}

export function deriveDesignSigner(seedBuffer, name) {
  if (!isDesignLogName(name)) throw new Error(NOT_A_DESIGN_NAME);
  return deriveNamedSigner(seedBuffer, name);
}

// The three logs of a base (D140, ENTRY-FORMAT section 14.1). They are not a steward's log names: `isLogName` and
// `deriveSigner` never accept them, and `deriveBaseSigner` accepts nothing else, so the client never derives both kinds
// of names from one seed.
export const BASE_LOG_NAMES = Object.freeze(['base/identity', 'base/collection', 'base/partners']);

export const NOT_A_BASE_LOG_NAME = 'not a valid base log name: use base/identity, base/collection or base/partners';

export function isBaseLogName(name) {
  return typeof name === 'string' && BASE_LOG_NAMES.includes(name);
}

export function deriveBaseSigner(seedBuffer, name) {
  if (!isBaseLogName(name)) {
    throw new Error(NOT_A_BASE_LOG_NAME);
  }
  return deriveNamedSigner(seedBuffer, name);
}

export function deriveKeys(seedBuffer) {
  const identity = deriveSigner(seedBuffer, 'identity');
  const op0 = deriveSigner(seedBuffer, 'op/0');
  const cm0 = deriveSigner(seedBuffer, 'cm/0');

  return {
    identitySigner: identity.pub,
    identitySecret: identity.sec,
    op0Signer: op0.pub,
    op0Secret: op0.sec,
    cm0Signer: cm0.pub,
    cm0Secret: cm0.sec,
  };
}
