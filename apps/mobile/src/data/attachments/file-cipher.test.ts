import { describe, expect, it } from 'vitest';
import {
  CHUNK_BYTES,
  FILES_KEY_NAME,
  FileCipherError,
  HEADER_BYTES,
  SEALED_CHUNK_BYTES,
  createDecryptor,
  createEncryptor,
} from './file-cipher';

const ASSET = '01900000-0000-7000-8000-0000000000a1';
const OTHER_ASSET = '01900000-0000-7000-8000-0000000000a2';
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const KEY = random(32);

function plaintext(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) % 251;
  return out;
}

/** Seals `data` the way the repository stores it: header, then sealed chunks. */
function seal(data: Uint8Array, key = KEY, assetId = ASSET) {
  const enc = createEncryptor(key, assetId, random);
  const chunks: Uint8Array[] = [];
  if (data.length === 0) chunks.push(enc.seal(new Uint8Array(), true));
  for (let at = 0; at < data.length; at += CHUNK_BYTES) {
    const end = Math.min(at + CHUNK_BYTES, data.length);
    chunks.push(enc.seal(data.subarray(at, end), end === data.length));
  }
  return { header: enc.header, chunks };
}

function open(
  sealed: { header: Uint8Array; chunks: Uint8Array[] },
  key = KEY,
  assetId = ASSET,
): Uint8Array {
  const dec = createDecryptor(key, assetId, sealed.header);
  const parts = sealed.chunks.map((c, i) => dec.open(c, i === sealed.chunks.length - 1));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('file cipher', () => {
  it('names the key and sizes', () => {
    expect(FILES_KEY_NAME).toBe('pawcare-files-key');
    expect(CHUNK_BYTES).toBe(65_536);
    expect(HEADER_BYTES).toBe(21);
    expect(SEALED_CHUNK_BYTES).toBe(CHUNK_BYTES + 16);
  });

  it.each([0, 1, 65_536, 65_537, 200_000])('round-trips %i bytes', (n) => {
    const data = plaintext(n);
    const sealed = seal(data);
    expect(sealed.header).toHaveLength(HEADER_BYTES);
    expect(open(sealed)).toEqual(data);
  });

  it('stores no run of the plaintext', () => {
    const data = plaintext(200_000);
    const { chunks } = seal(data);
    const stored = Buffer.concat(chunks);
    for (let at = 0; at + 32 <= data.length; at += 4096) {
      expect(stored.indexOf(Buffer.from(data.subarray(at, at + 32)))).toBe(-1);
    }
  });

  it('refuses a flipped byte', () => {
    const sealed = seal(plaintext(100_000));
    sealed.chunks[1]![10]! ^= 1;
    expect(() => open(sealed)).toThrow(FileCipherError);
  });

  it('refuses swapped chunks', () => {
    const sealed = seal(plaintext(3 * CHUNK_BYTES));
    [sealed.chunks[0], sealed.chunks[1]] = [sealed.chunks[1]!, sealed.chunks[0]!];
    expect(() => open(sealed)).toThrow(FileCipherError);
  });

  it('refuses a file cut short', () => {
    const sealed = seal(plaintext(3 * CHUNK_BYTES));
    sealed.chunks.pop();
    expect(() => open(sealed)).toThrow(FileCipherError);
  });

  it('refuses the wrong key or another asset', () => {
    const sealed = seal(plaintext(1000));
    expect(() => open(sealed, random(32))).toThrow(FileCipherError);
    expect(() => open(sealed, KEY, OTHER_ASSET)).toThrow(FileCipherError);
  });

  it('refuses a header that is not PCF1 version 1', () => {
    const sealed = seal(plaintext(10));
    const bad = { ...sealed, header: Uint8Array.from(sealed.header) };
    bad.header[0] = 0x58;
    expect(() => open(bad)).toThrow(FileCipherError);
    const badVersion = { ...sealed, header: Uint8Array.from(sealed.header) };
    badVersion.header[4] = 2;
    expect(() => open(badVersion)).toThrow(FileCipherError);
  });

  it('refuses a chunk after the last one', () => {
    const enc = createEncryptor(KEY, ASSET, random);
    enc.seal(plaintext(5), true);
    expect(() => enc.seal(plaintext(5), false)).toThrow(FileCipherError);
  });
});
