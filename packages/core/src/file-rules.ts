import type { RuleError } from './errors.js';
import { normalizeOptionalText } from './pet-rules.js';

/** MR-02: the largest file an owner can attach (10 MB), matching `file_assets.size_bytes`. */
export const MAX_ATTACHMENT_BYTES = 10_485_760;
/** MR-02: files a record can hold, counting every file not removed (Rejected included). */
export const MAX_ATTACHMENTS_PER_RECORD = 5;

export type AttachmentMimeType = 'image/jpeg' | 'image/png' | 'application/pdf';
export type FileRejectReason = 'TYPE' | 'SIZE' | 'DAMAGED';
export type FileCheckResult =
  { ok: true; mimeType: AttachmentMimeType } | { ok: false; reason: 'TYPE' | 'DAMAGED' };

const NAME_ERROR = 'Enter a file name of 1 to 255 characters, without slashes.';
// Path separators, control characters (C0, DEL, C1) and bidirectional overrides and isolates
// never belong in a shown file name: an override can make "Lab\u202Efdp.exe" read as "Labexe.pdf".
// eslint-disable-next-line no-control-regex
const NAME_FORBIDDEN = /[/\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

/** The name shown for an attached file: 1–255 trimmed code points, no slashes or control characters. */
export function normalizeAttachmentName(name: unknown): string | RuleError {
  if (typeof name !== 'string' || NAME_FORBIDDEN.test(name)) return { error: NAME_ERROR };
  return normalizeOptionalText(name, 255, NAME_ERROR);
}

const HEAD_BYTES = 16;
/** A JPEG's header segments (EXIF, thumbnails, tables) must reach the image data within this. */
const JPEG_HEADER_LIMIT = 2 * 1024 * 1024;
const TAIL_BYTES = 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF_EOF = [0x25, 0x25, 0x45, 0x4f, 0x46]; // %%EOF

function startsWith(data: Uint8Array, prefix: readonly number[]): boolean {
  return data.length >= prefix.length && prefix.every((b, i) => data[i] === b);
}

function contains(data: Uint8Array, needle: readonly number[]): boolean {
  outer: for (let i = 0; i + needle.length <= data.length; i++) {
    for (let j = 0; j < needle.length; j++) if (data[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * MR-02's stand-in for a malware scan in release 1 (decision 11 Dec 2026): the file's own bytes
 * decide whether it is a JPEG, PNG or PDF, and whether it is whole. Fed chunk by chunk, it keeps
 * only the first 16 bytes, the last 1,024, a JPEG's header segments and a PNG chunk walker, never
 * the whole file. Structure only: a PDF's scripts or embedded files are not looked for (the in-app
 * viewer never runs them).
 *
 * - JPEG: the header segments are walked to the start of the image data (SOS), so an EXIF
 *   thumbnail's own end marker is skipped; an end marker (EOI) must follow. Anything after it is
 *   allowed: motion photos and some cameras append data there.
 * - PNG: IHDR first, and an IEND chunk.
 * - PDF: `%PDF-1.` or `%PDF-2.` at the start and `%%EOF` within the last 1,024 bytes.
 */
export function createFileCheck(): {
  push(chunk: Uint8Array): void;
  finish(): FileCheckResult;
} {
  const head = new Uint8Array(HEAD_BYTES);
  let headLength = 0;
  let tail = new Uint8Array(0);
  let total = 0;

  // PNG chunk walk: each chunk is length (4) + type (4) + data + CRC (4), from offset 8.
  let nextHeader = PNG_SIGNATURE.length;
  const header = new Uint8Array(8);
  let headerFilled = 0;
  let firstType: string | undefined;
  let iendEnd: number | undefined;

  // JPEG walk: header segments are buffered until the image data starts, then searched for EOI.
  let jpegPrefix = new Uint8Array(0);
  let jpegScanFrom: number | undefined;
  let jpegBroken = false;
  let jpegEnded = false;
  let lastByte = -1;

  /** Walks the buffered header segments; sets `jpegScanFrom` at the image data, or `jpegBroken`. */
  function walkJpegHeader(): void {
    const buf = jpegPrefix;
    let i = 2;
    for (;;) {
      if (i + 1 >= buf.length) break;
      if (buf[i] !== 0xff) {
        jpegBroken = true;
        return;
      }
      const marker = buf[i + 1]!;
      if (marker === 0xff) {
        i += 1; // fill byte
        continue;
      }
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2; // a marker without a length
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        jpegBroken = true; // a second start, or the end, before any image data
        return;
      }
      if (i + 3 >= buf.length) break;
      const length = (buf[i + 2]! << 8) + buf[i + 3]!;
      if (length < 2) {
        jpegBroken = true;
        return;
      }
      if (marker === 0xda) {
        jpegScanFrom = i + 2 + length;
        return;
      }
      i += 2 + length;
    }
    if (buf.length > JPEG_HEADER_LIMIT) jpegBroken = true;
  }

  /** Looks for FF D9 at or after the image data in `chunk`, which starts at offset `start`. */
  function findJpegEnd(chunk: Uint8Array, start: number): void {
    const from = Math.max(0, jpegScanFrom! - start);
    if (from === 0 && lastByte === 0xff && chunk[0] === 0xd9 && start > jpegScanFrom!) {
      jpegEnded = true;
      return;
    }
    for (let at = chunk.indexOf(0xd9, from + 1); at !== -1; at = chunk.indexOf(0xd9, at + 1)) {
      if (chunk[at - 1] === 0xff) {
        jpegEnded = true;
        return;
      }
    }
  }

  function walkJpeg(chunk: Uint8Array, start: number): void {
    if (jpegBroken || jpegEnded) return;
    if (jpegScanFrom === undefined) {
      const joined = new Uint8Array(jpegPrefix.length + chunk.length);
      joined.set(jpegPrefix, 0);
      joined.set(chunk, jpegPrefix.length);
      jpegPrefix = joined;
      walkJpegHeader();
      if (jpegScanFrom === undefined || jpegBroken) return;
      findJpegEnd(jpegPrefix, 0);
      jpegPrefix = new Uint8Array(0);
      return;
    }
    findJpegEnd(chunk, start);
  }

  function walkPng(chunk: Uint8Array, start: number): void {
    const end = start + chunk.length;
    while (iendEnd === undefined && nextHeader + headerFilled < end) {
      const from = nextHeader + headerFilled - start;
      const take = Math.min(8 - headerFilled, chunk.length - from);
      header.set(chunk.subarray(from, from + take), headerFilled);
      headerFilled += take;
      if (headerFilled < 8) return;
      const length =
        ((header[0]! << 24) >>> 0) + (header[1]! << 16) + (header[2]! << 8) + header[3]!;
      const type = String.fromCharCode(header[4]!, header[5]!, header[6]!, header[7]!);
      firstType ??= type;
      if (type === 'IEND') iendEnd = nextHeader + 8 + length + 4;
      nextHeader += 8 + length + 4;
      headerFilled = 0;
    }
  }

  return {
    push(chunk) {
      if (headLength < HEAD_BYTES) {
        const take = Math.min(HEAD_BYTES - headLength, chunk.length);
        head.set(chunk.subarray(0, take), headLength);
        headLength += take;
      }
      // Until three bytes are in, a JPEG can't be ruled out, so its walk sees every byte.
      const maybeJpeg =
        (headLength < 1 || head[0] === 0xff) &&
        (headLength < 2 || head[1] === 0xd8) &&
        (headLength < 3 || head[2] === 0xff);
      if (maybeJpeg) walkJpeg(chunk, total);
      walkPng(chunk, total);
      if (chunk.length > 0) lastByte = chunk[chunk.length - 1]!;
      total += chunk.length;
      if (chunk.length >= TAIL_BYTES) {
        tail = chunk.slice(chunk.length - TAIL_BYTES);
      } else {
        const joined = new Uint8Array(Math.min(TAIL_BYTES, tail.length + chunk.length));
        const keep = joined.length - chunk.length;
        joined.set(tail.subarray(tail.length - keep), 0);
        joined.set(chunk, keep);
        tail = joined;
      }
    },
    finish() {
      const start = head.subarray(0, headLength);
      if (startsWith(start, [0xff, 0xd8, 0xff])) {
        return jpegEnded && !jpegBroken
          ? { ok: true, mimeType: 'image/jpeg' }
          : { ok: false, reason: 'DAMAGED' };
      }
      if (startsWith(start, PNG_SIGNATURE)) {
        const whole = firstType === 'IHDR' && iendEnd !== undefined && total >= iendEnd;
        return whole ? { ok: true, mimeType: 'image/png' } : { ok: false, reason: 'DAMAGED' };
      }
      if (
        startsWith(
          start,
          [...'%PDF-1.'].map((c) => c.charCodeAt(0)),
        ) ||
        startsWith(
          start,
          [...'%PDF-2.'].map((c) => c.charCodeAt(0)),
        )
      ) {
        return contains(tail, PDF_EOF)
          ? { ok: true, mimeType: 'application/pdf' }
          : { ok: false, reason: 'DAMAGED' };
      }
      return { ok: false, reason: 'TYPE' };
    },
  };
}
