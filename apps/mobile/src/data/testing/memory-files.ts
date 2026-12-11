// Tests only: an in-memory AttachmentFiles. Sources under `file:///cache/` count as the app's cache.
import type { AttachmentFiles, ByteReader } from '../attachments/files';

export const CACHE_PREFIX = 'file:///cache/';

export interface MemoryFiles extends AttachmentFiles {
  putSource(uri: string, bytes: Uint8Array): void;
  /** The source's next reads throw once `bytes` have been read. */
  failSourceAfter(uri: string, bytes: number): void;
  /** Writes to `.part` files throw once `bytes` have been written in all; `null` stops it. */
  failWritesAfter(bytes: number | null): void;
  sourceExists(uri: string): boolean;
  /** How many times the source was opened. */
  sourceOpens(uri: string): number;
  /** Finished stored files by key. */
  stored(): Map<string, Uint8Array>;
  parts(): string[];
  viewCopies(): Map<string, Uint8Array>;
  keyStore(): Map<string, string>;
  /** Makes each key-store call take `ms`, like the real secure store. */
  slowKeys(ms: number): void;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function reader(bytes: Uint8Array, failAt = Infinity): ByteReader {
  let at = 0;
  return {
    async read(n) {
      if (at >= failAt) throw new Error('Source read failed');
      const end = Math.min(at + n, bytes.length, failAt === Infinity ? Infinity : failAt);
      const chunk = bytes.slice(at, end);
      at = end;
      return chunk;
    },
    async close() {},
  };
}

export function createMemoryFiles(): MemoryFiles {
  const sources = new Map<string, Uint8Array>();
  const failAt = new Map<string, number>();
  const opens = new Map<string, number>();
  const stored = new Map<string, Uint8Array>();
  const parts = new Map<string, Uint8Array[]>();
  const views = new Map<string, Uint8Array>();
  const keys = new Map<string, string>();
  let writeBudget: number | null = null;
  let keyDelay = 0;
  const pause = () => new Promise((r) => setTimeout(r, keyDelay));
  let viewCount = 0;

  return {
    putSource: (uri, bytes) => void sources.set(uri, bytes),
    failSourceAfter: (uri, bytes) => void failAt.set(uri, bytes),
    failWritesAfter: (bytes) => {
      writeBudget = bytes;
    },
    sourceExists: (uri) => sources.has(uri),
    sourceOpens: (uri) => opens.get(uri) ?? 0,
    stored: () => stored,
    parts: () => [...parts.keys()],
    viewCopies: () => views,
    keyStore: () => keys,
    slowKeys: (ms) => {
      keyDelay = ms;
    },

    async sourceSize(uri) {
      const bytes = sources.get(uri);
      if (!bytes) throw new Error('No such source');
      return bytes.length;
    },
    async openSource(uri) {
      const bytes = sources.get(uri);
      if (!bytes) throw new Error('No such source');
      opens.set(uri, (opens.get(uri) ?? 0) + 1);
      return reader(bytes, failAt.get(uri));
    },
    async discardSource(uri) {
      if (uri.startsWith(CACHE_PREFIX)) sources.delete(uri);
    },
    async createPart(key) {
      const chunks: Uint8Array[] = [];
      parts.set(key, chunks);
      return {
        async write(bytes) {
          if (writeBudget !== null) {
            if (bytes.length > writeBudget) throw new Error('No space left');
            writeBudget -= bytes.length;
          }
          chunks.push(Uint8Array.from(bytes));
        },
        async close() {},
      };
    },
    async commitPart(key) {
      const chunks = parts.get(key);
      if (!chunks) throw new Error('No such part');
      parts.delete(key);
      stored.set(key, concat(chunks));
    },
    async deletePart(key) {
      parts.delete(key);
    },
    async listParts() {
      return [...parts.keys()];
    },
    async openStored(key) {
      const bytes = stored.get(key);
      return bytes ? reader(bytes) : null;
    },
    async writeViewCopy(extension, chunks) {
      const collected: Uint8Array[] = [];
      for await (const chunk of chunks) collected.push(chunk);
      const uri = `${CACHE_PREFIX}pawcare-view/${++viewCount}.${extension}`;
      views.set(uri, concat(collected));
      return uri;
    },
    async deleteViewCopy(uri) {
      views.delete(uri);
    },
    async clearViewCopies() {
      views.clear();
    },
    keys: {
      get: async (name) => {
        await pause();
        return keys.get(name) ?? null;
      },
      set: async (name, value) => {
        await pause();
        keys.set(name, value);
      },
    },
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  };
}
