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
// Path separators and control characters (C0 and DEL) never belong in a shown file name.
// eslint-disable-next-line no-control-regex
const NAME_FORBIDDEN = /[/\\\u0000-\u001f\u007f]/;

/** The name shown for an attached file: 1–255 trimmed code points, no slashes or control characters. */
export function normalizeAttachmentName(name: unknown): string | RuleError {
  if (typeof name !== 'string' || NAME_FORBIDDEN.test(name)) return { error: NAME_ERROR };
  return normalizeOptionalText(name, 255, NAME_ERROR);
}

const HEAD_BYTES = 16;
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
 * only the first 16 bytes, the last 1,024 and a PNG chunk walker, never the whole file. Structure
 * only: a PDF's scripts or embedded files are not looked for (the in-app viewer never runs them).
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
      walkPng(chunk, total);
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
        let end = tail.length;
        while (end > 0 && tail[end - 1] === 0) end--;
        const whole = end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9;
        return whole ? { ok: true, mimeType: 'image/jpeg' } : { ok: false, reason: 'DAMAGED' };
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
