// The real AttachmentFiles (MR-02): Expo modules only. Not unit-tested; the repository's tests use
// `testing/memory-files.ts`. Stored files live in the app's private document folder; view copies
// and the pickers' copies live in its cache. Never logs a path, URI or name.
import * as Crypto from 'expo-crypto';
import { Directory, File, FileMode, Paths, type FileHandle } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import type { AttachmentFiles, ByteReader, ByteWriter } from './attachments/files';

const KEY_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
const ATTACHMENTS_DIR = 'attachments';
const VIEW_DIR = 'pawcare-view';
const PART = '.part';

function reader(handle: FileHandle): ByteReader {
  return {
    read: (n) => handle.readBytes(n),
    close: async () => handle.close(),
  };
}

function writer(handle: FileHandle): ByteWriter {
  return {
    write: (bytes) => handle.writeBytes(bytes),
    close: async () => handle.close(),
  };
}

function stored(key: string): File {
  return new File(Paths.document, key);
}

function deleteIfExists(file: File): void {
  if (file.exists) file.delete();
}

function randomName(): string {
  return Array.from(Crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export function expoAttachmentFiles(): AttachmentFiles {
  const attachmentsDir = new Directory(Paths.document, ATTACHMENTS_DIR);
  const viewDir = new Directory(Paths.cache, VIEW_DIR);

  return {
    async sourceSize(uri) {
      const file = new File(uri);
      if (!file.exists) throw new Error('No such source');
      return file.size;
    },
    async openSource(uri) {
      return reader(new File(uri).open(FileMode.ReadOnly));
    },
    async discardSource(uri) {
      try {
        // Only a picker's copy in the app's own cache, never a file the owner keeps elsewhere.
        if (uri.startsWith(Paths.cache.uri) && !uri.includes('..')) deleteIfExists(new File(uri));
      } catch {
        // Best effort: the sweep's cache clean-up is not needed for correctness.
      }
    },
    async createPart(key) {
      attachmentsDir.create({ intermediates: true, idempotent: true });
      const part = stored(key + PART);
      part.create({ overwrite: true });
      return writer(part.open(FileMode.Truncate));
    },
    async commitPart(key) {
      // Overwrites only a finished file of the same asset left by an interrupted earlier attempt.
      await stored(key + PART).move(stored(key), { overwrite: true });
    },
    async deletePart(key) {
      deleteIfExists(stored(key + PART));
    },
    async listParts() {
      if (!attachmentsDir.exists) return [];
      return attachmentsDir
        .list()
        .filter((entry): entry is File => entry instanceof File && entry.name.endsWith(PART))
        .map((file) => `${ATTACHMENTS_DIR}/${file.name.slice(0, -PART.length)}`);
    },
    async openStored(key) {
      const file = stored(key);
      return file.exists ? reader(file.open(FileMode.ReadOnly)) : null;
    },
    async writeViewCopy(extension, chunks) {
      viewDir.create({ intermediates: true, idempotent: true });
      const copy = new File(viewDir, `${randomName()}.${extension}`);
      copy.create();
      const handle = copy.open(FileMode.Truncate);
      let complete = false;
      try {
        for await (const chunk of chunks) await handle.writeBytes(chunk);
        complete = true;
      } finally {
        try {
          handle.close();
        } catch {
          complete = false;
        } finally {
          // Never leave a partly decrypted copy behind, even if closing failed.
          if (!complete) deleteIfExists(copy);
        }
      }
      if (!complete) throw new Error('View copy not closed');
      return copy.uri;
    },
    async deleteViewCopy(uri) {
      if (uri.startsWith(viewDir.uri) && !uri.includes('..')) deleteIfExists(new File(uri));
    },
    async clearViewCopies() {
      if (viewDir.exists) viewDir.delete();
    },
    keys: {
      get: (name) => SecureStore.getItemAsync(name, KEY_OPTIONS),
      set: (name, value) => SecureStore.setItemAsync(name, value, KEY_OPTIONS),
    },
    // getRandomValues always uses the native CSPRNG (see expo-env.ts).
    randomBytes: (n) => Crypto.getRandomValues(new Uint8Array(n)),
  };
}
