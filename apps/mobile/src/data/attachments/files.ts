/** Reads a file in order; an empty result means the end. */
export interface ByteReader {
  read(n: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface ByteWriter {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/**
 * Everything the attachments repository needs from the platform (MR-02). `expo-files.ts` wires the
 * real one over `expo-file-system` and `expo-secure-store`; tests use `testing/memory-files.ts`.
 * Stored keys are paths relative to the app's document folder, like `attachments/<id>.pcf`; a
 * file being written is `<key>.part` until `commitPart`. Nothing here ever deletes a finished
 * stored file: removal keeps the encrypted bytes until account deletion (FN-02).
 */
export interface AttachmentFiles {
  /** The source's size in bytes; throws when it can't be read. */
  sourceSize(uri: string): Promise<number>;
  openSource(uri: string): Promise<ByteReader>;
  /** Deletes the source only when it is inside the app's cache (a picker's copy); never throws. */
  discardSource(uri: string): Promise<void>;
  /** Creates (or replaces) `<key>.part`. */
  createPart(key: string): Promise<ByteWriter>;
  /** Renames `<key>.part` to `<key>`. */
  commitPart(key: string): Promise<void>;
  /** Deletes `<key>.part`; a missing one is fine. */
  deletePart(key: string): Promise<void>;
  /** The keys (without `.part`) of every `.part` file. */
  listParts(): Promise<string[]>;
  /** The finished stored file, or `null` when it is missing. */
  openStored(key: string): Promise<ByteReader | null>;
  /** Writes a decrypted copy for the in-app viewer and returns its `file://` URI. */
  writeViewCopy(
    extension: 'jpg' | 'png' | 'pdf',
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<string>;
  deleteViewCopy(uri: string): Promise<void>;
  clearViewCopies(): Promise<void>;
  keys: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
  };
  randomBytes(n: number): Uint8Array;
}
