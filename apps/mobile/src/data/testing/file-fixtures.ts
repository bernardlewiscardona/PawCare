// Tests only: tiny but well-formed files, and helpers to read what the repository stored.
import {
  CHUNK_BYTES,
  HEADER_BYTES,
  SEALED_CHUNK_BYTES,
  createDecryptor,
} from '../attachments/file-cipher';

const enc = new TextEncoder();
export const bytes = (...parts: (number[] | string)[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) out.push(...(typeof p === 'string' ? enc.encode(p) : p));
  return Uint8Array.from(out);
};

// SOI, APP0 (JFIF), SOS with its header, entropy data with a stuffed FF 00, then EOI.
export const JPEG = bytes(
  [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10],
  'JFIF',
  [0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
  [0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0],
  [0x12, 0x34, 0xff, 0x00, 0x56],
  [0xff, 0xd9],
);
export const PNG = bytes(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  [0, 0, 0, 13],
  'IHDR',
  [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89],
  [0, 0, 0, 0],
  'IEND',
  [0xae, 0x42, 0x60, 0x82],
);
export const PDF = bytes('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

/** A valid PDF of exactly `size` bytes: the padding sits in a comment before the end marker. */
export function pdfOfSize(size: number): Uint8Array {
  const head = enc.encode('%PDF-1.7\n%');
  const end = enc.encode('\n%%EOF\n');
  const out = new Uint8Array(size).fill(0x78);
  out.set(head, 0);
  out.set(end, size - end.length);
  return out;
}

/** Decrypts a stored `.pcf` file (header, then sealed chunks) with the hex files key. */
export function decryptStored(stored: Uint8Array, keyHex: string, assetId: string): Uint8Array {
  const key = Uint8Array.from(keyHex.match(/../g)!, (h) => parseInt(h, 16));
  const dec = createDecryptor(key, assetId, stored.subarray(0, HEADER_BYTES));
  const parts: Uint8Array[] = [];
  for (let at = HEADER_BYTES; at < stored.length; at += SEALED_CHUNK_BYTES) {
    const end = Math.min(at + SEALED_CHUNK_BYTES, stored.length);
    parts.push(dec.open(stored.subarray(at, end), end === stored.length));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export { CHUNK_BYTES };
