import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';

/**
 * MR-02's encrypted file format (design: "Encrypted file format"). A stored file is a header
 * (`PCF1`, format version 1, a 16-byte random nonce prefix) followed by chunks of at most
 * `CHUNK_BYTES`, each sealed with XChaCha20-Poly1305 in the STREAM construction:
 * nonce = prefix ‖ 7-byte big-endian chunk counter ‖ last-chunk flag, and the file asset's ID as
 * associated data. Reordered, truncated, swapped or edited chunks, another key or another asset's
 * ID all fail to open.
 */

/** The files key in `expo-secure-store`: 32 random bytes as hex, separate from the database key. */
export const FILES_KEY_NAME = 'pawcare-files-key';
export const CHUNK_BYTES = 65_536;
const TAG_BYTES = 16;
export const SEALED_CHUNK_BYTES = CHUNK_BYTES + TAG_BYTES;
const MAGIC = [0x50, 0x43, 0x46, 0x31]; // PCF1
const VERSION = 1;
const PREFIX_BYTES = 16;
export const HEADER_BYTES = MAGIC.length + 1 + PREFIX_BYTES;
const MAX_COUNTER = 2 ** 53 - 1;

/** Any failure to seal or open: the message never carries a value. */
export class FileCipherError extends Error {
  constructor(message = 'File cipher failed') {
    super(message);
    this.name = 'FileCipherError';
  }
}

function nonceFor(prefix: Uint8Array, counter: number, last: boolean): Uint8Array {
  if (counter > MAX_COUNTER) throw new FileCipherError();
  const nonce = new Uint8Array(24);
  nonce.set(prefix, 0);
  let n = counter;
  for (let i = 22; i >= 16; i--) {
    nonce[i] = n % 256;
    n = Math.floor(n / 256);
  }
  nonce[23] = last ? 1 : 0;
  return nonce;
}

export function createEncryptor(
  key: Uint8Array,
  assetId: string,
  randomBytes: (n: number) => Uint8Array,
): { header: Uint8Array; seal(chunk: Uint8Array, last: boolean): Uint8Array } {
  const prefix = randomBytes(PREFIX_BYTES);
  if (prefix.length !== PREFIX_BYTES) throw new FileCipherError();
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC, 0);
  header[MAGIC.length] = VERSION;
  header.set(prefix, MAGIC.length + 1);
  const aad = new TextEncoder().encode(assetId);
  let counter = 0;
  let done = false;
  return {
    header,
    seal(chunk, last) {
      if (done || chunk.length > CHUNK_BYTES) throw new FileCipherError();
      const sealed = xchacha20poly1305(key, nonceFor(prefix, counter, last), aad).encrypt(chunk);
      counter += 1;
      done = last;
      return sealed;
    },
  };
}

export function createDecryptor(
  key: Uint8Array,
  assetId: string,
  header: Uint8Array,
): { open(sealed: Uint8Array, last: boolean): Uint8Array } {
  if (
    header.length !== HEADER_BYTES ||
    !MAGIC.every((b, i) => header[i] === b) ||
    header[MAGIC.length] !== VERSION
  ) {
    throw new FileCipherError();
  }
  const prefix = header.slice(MAGIC.length + 1);
  const aad = new TextEncoder().encode(assetId);
  let counter = 0;
  let done = false;
  return {
    open(sealed, last) {
      if (done) throw new FileCipherError();
      let plain: Uint8Array;
      try {
        plain = xchacha20poly1305(key, nonceFor(prefix, counter, last), aad).decrypt(sealed);
      } catch {
        throw new FileCipherError();
      }
      counter += 1;
      done = last;
      return plain;
    },
  };
}
