import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_RECORD,
  createFileCheck,
  normalizeAttachmentName,
} from './file-rules.js';

const enc = new TextEncoder();
const bytes = (...parts: (number[] | string)[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) out.push(...(typeof p === 'string' ? enc.encode(p) : p));
  return Uint8Array.from(out);
};

// SOI, APP0 (JFIF), SOS with its header, entropy data with a stuffed FF 00, then EOI.
const JPEG_HEAD = bytes(
  [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10],
  'JFIF',
  [0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
  [0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0],
  [0x12, 0x34, 0xff, 0x00, 0x56],
);
const JPEG = bytes([...JPEG_HEAD], [0xff, 0xd9]);
// An EXIF block (APP1) holding a whole thumbnail JPEG, with its own end marker.
const WITH_THUMBNAIL = (rest: number[]) =>
  bytes(
    [0xff, 0xd8, 0xff, 0xe1, 0x00, 0x0a],
    [0xff, 0xd8, 0x01, 0x02, 0x03, 0x04, 0xff, 0xd9],
    [0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34],
    rest,
  );
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = bytes(
  [0, 0, 0, 13],
  'IHDR',
  [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0],
  [0x1f, 0x15, 0xc4, 0x89],
);
const IDAT = bytes([0, 0, 0, 2], 'IDAT', [0x78, 0x9c], [1, 2, 3, 4]);
const IEND = bytes([0, 0, 0, 0], 'IEND', [0xae, 0x42, 0x60, 0x82]);
const PNG = bytes(PNG_SIG, [...IHDR], [...IDAT], [...IEND]);
const PDF = bytes('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

function check(...chunks: Uint8Array[]) {
  const c = createFileCheck();
  for (const chunk of chunks) c.push(chunk);
  return c.finish();
}

function byteByByte(file: Uint8Array) {
  return check(...Array.from(file, (b) => Uint8Array.of(b)));
}

const splitAt = (file: Uint8Array, at: number) => [file.slice(0, at), file.slice(at)] as const;

describe('limits', () => {
  it('are 10 MB and 5 files', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(10_485_760);
    expect(MAX_ATTACHMENTS_PER_RECORD).toBe(5);
  });
});

describe('createFileCheck', () => {
  it.each([
    ['JPEG', JPEG, 'image/jpeg'],
    ['PNG', PNG, 'image/png'],
    ['PDF', PDF, 'application/pdf'],
  ] as const)('accepts a whole %s', (_, file, mimeType) => {
    expect(check(file)).toEqual({ ok: true, mimeType });
    expect(byteByByte(file)).toEqual({ ok: true, mimeType });
  });

  it('accepts a JPEG followed by zero padding or a camera trailer', () => {
    expect(check(JPEG, Uint8Array.of(0, 0, 0))).toEqual({ ok: true, mimeType: 'image/jpeg' });
    // A motion photo's video and a Samsung trailer both follow the end marker.
    const motion = bytes([...JPEG], [0, 0, 0, 0x18], 'ftypmp42', [0, 0, 0, 0]);
    expect(check(motion)).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(byteByByte(motion)).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(check(bytes([...JPEG], 'SEFH', [1, 2, 3, 4]))).toEqual({
      ok: true,
      mimeType: 'image/jpeg',
    });
  });

  it("doesn't take a thumbnail's end marker for the photo's", () => {
    expect(check(WITH_THUMBNAIL([0xff, 0xd9]))).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(byteByByte(WITH_THUMBNAIL([0xff, 0xd9]))).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(check(WITH_THUMBNAIL([0x56, 0x78]))).toEqual({ ok: false, reason: 'DAMAGED' });
  });

  it('rejects a JPEG whose segments are broken', () => {
    const DAMAGED = { ok: false, reason: 'DAMAGED' };
    expect(check(bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JF'))).toEqual(DAMAGED);
    expect(check(bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]))).toEqual(DAMAGED);
    expect(check(bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0x12, 0xff, 0xd9]))).toEqual(
      DAMAGED,
    );
  });

  it('finds markers split across chunks', () => {
    expect(check(...splitAt(PDF, PDF.length - 4))).toEqual({
      ok: true,
      mimeType: 'application/pdf',
    });
    expect(check(...splitAt(JPEG, JPEG.length - 1))).toEqual({ ok: true, mimeType: 'image/jpeg' });
    expect(check(...splitAt(JPEG, 5))).toEqual({ ok: true, mimeType: 'image/jpeg' });
    const iendType = PNG.length - IEND.length + 4 + 2; // between "IE" and "ND"
    expect(check(...splitAt(PNG, iendType))).toEqual({ ok: true, mimeType: 'image/png' });
  });

  it('accepts a PDF 2.0', () => {
    expect(check(bytes('%PDF-2.0\n%%EOF'))).toEqual({ ok: true, mimeType: 'application/pdf' });
  });

  it('rejects a damaged JPEG, PNG or PDF', () => {
    const DAMAGED = { ok: false, reason: 'DAMAGED' };
    expect(check(JPEG.slice(0, -2))).toEqual(DAMAGED);
    expect(check(bytes(PNG_SIG, [...IHDR], [...IDAT]))).toEqual(DAMAGED);
    expect(check(bytes(PNG_SIG, [...IDAT], [...IHDR], [...IEND]))).toEqual(DAMAGED);
    expect(check(bytes('%PDF-1.4\n1 0 obj\n'))).toEqual(DAMAGED);
    expect(check(bytes('%PDF-1.4\n%%EOF\n', 'x'.repeat(1025)))).toEqual(DAMAGED);
  });

  it.each([
    ['an executable', bytes('MZ', [0x90, 0, 3, 0])],
    ['an ELF binary', bytes([0x7f], 'ELF', [2, 1, 1])],
    ['HTML', bytes('<html><body>hi</body></html>')],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['a ZIP', bytes('PK', [3, 4, 20, 0])],
    ['HEIC', bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0])],
    ['an empty file', new Uint8Array()],
  ])('rejects %s as the wrong type', (_, file) => {
    expect(check(file)).toEqual({ ok: false, reason: 'TYPE' });
  });
});

describe('normalizeAttachmentName', () => {
  const NAME_ERROR = { error: 'Enter a file name of 1 to 255 characters, without slashes.' };

  it('trims', () => expect(normalizeAttachmentName(' Lab.pdf ')).toBe('Lab.pdf'));
  it('keeps names in any script', () => {
    expect(normalizeAttachmentName('تحليل الدم.pdf')).toBe('تحليل الدم.pdf');
    expect(normalizeAttachmentName('Bloodwork – Mochi.pdf')).toBe('Bloodwork – Mochi.pdf');
  });
  it('allows 255 characters', () => {
    expect(normalizeAttachmentName('a'.repeat(255))).toBe('a'.repeat(255));
    expect(normalizeAttachmentName('🐾'.repeat(255))).toBe('🐾'.repeat(255));
  });
  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'a'.repeat(256)],
    ['a slash', 'a/b.pdf'],
    ['a backslash', 'a\\b.pdf'],
    ['a control character', 'a\u0007.pdf'],
    ['a delete character', 'a\u007f.pdf'],
    ['a C1 control character', 'a\u0085.pdf'],
    ['a right-to-left override', 'Lab\u202efdp.exe'],
    ['a directional isolate', 'Lab\u2067x.pdf'],
    ['not a string', 42],
  ])('refuses %s', (_, name) => {
    expect(normalizeAttachmentName(name)).toEqual(NAME_ERROR);
  });
});
