import sodium from 'sodium-universal';

// The hash of an attached file (D122 (d), ENTRY-FORMAT section 12): BLAKE2b with a 32-byte output and no key (libsodium
// crypto_generichash), the same hash as the log chain (section 4), of the file's exact bytes, as 64 lowercase hex.
// It is given bytes only: text would have to be turned into bytes first, and which way is not this function's choice.
export function attachmentHash(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('the hash of an attachment is made from bytes');
  const out = Buffer.alloc(32);
  sodium.crypto_generichash(out, bytes);
  return out.toString('hex');
}
