import sodium from 'sodium-universal';

// `seedHex` is the 32-byte Ed25519 seed (64 hex characters), which is what RFC 8032 calls the secret key.
// It is the first half of the 64-byte secret key that libsodium and derivation.js hand out.
export function sign(seedHex, messageHex) {
  const seed = Buffer.from(seedHex, 'hex');
  const pub = Buffer.alloc(32);
  const sec = Buffer.alloc(64);
  sodium.crypto_sign_seed_keypair(pub, sec, seed);
  
  const msg = Buffer.from(messageHex, 'hex');
  const sig = Buffer.alloc(64);
  sodium.crypto_sign_detached(sig, msg, sec);
  return sig.toString('hex');
}

export function verify(publicKeyHex, messageHex, signatureHex) {
  // Strict form (ENTRY-FORMAT sections 1, 3 and 6): the signature is exactly 128 and the key exactly 64 lowercase
  // hex characters, and both are text. Without this, capitals or text after the 128 characters would still decode
  // to the same bytes and give a second valid form of the same entry (malleability).
  if (typeof signatureHex !== 'string' || !/^[0-9a-f]{128}$/.test(signatureHex)) return false; // 64 bytes
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-f]{64}$/.test(publicKeyHex)) return false; // 32 bytes
  
  const pub = Buffer.from(publicKeyHex, 'hex');
  const msg = Buffer.from(messageHex, 'hex');
  const sig = Buffer.from(signatureHex, 'hex');
  try {
    return sodium.crypto_sign_verify_detached(sig, msg, pub);
  } catch (err) {
    return false;
  }
}

export function blake2b(dataHex) {
  const data = Buffer.from(dataHex, 'hex');
  const hash = Buffer.alloc(64);
  sodium.crypto_generichash(hash, data);
  return hash.toString('hex');
}

// BLAKE2b with a 32-byte output. This is the hash the log chain uses for `prev` (ENTRY-FORMAT section 4).
export function blake2b256(dataHex) {
  const data = Buffer.from(dataHex, 'hex');
  const hash = Buffer.alloc(32);
  sodium.crypto_generichash(hash, data);
  return hash.toString('hex');
}

// The check behind "type the whole seed back from the paper" (D140, E4). `typed` is what the person typed; spaces and
// line breaks (the screen shows the seed in groups of eight) and capital letters are ignored. True only when it is the
// same 64 hex characters as `seedHex`. Anything that is not text, not hex or not the right length is false and never
// throws. The comparison is libsodium's constant-time sodium_memcmp (sodium-native/index.js 104-109); it throws for
// buffers of different length, so the length is checked first.
export function seedsMatch(seedHex, typed) {
  if (typeof seedHex !== 'string' || typeof typed !== 'string') return false;
  const cleaned = typed.replace(/\s+/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned) || !/^[0-9a-f]{64}$/.test(seedHex)) return false;
  return sodium.sodium_memcmp(Buffer.from(cleaned, 'hex'), Buffer.from(seedHex, 'hex'));
}
