/** File access of the inbox folder: the interface, and an in-memory folder for the browser preview and tests. */

export interface InboxFile {
  name: string;
  size: number;
  /** Milliseconds since 1970. */
  modified: number;
}

export interface InboxListing {
  files: InboxFile[];
  skipped: { name: string; reason: 'link' | 'size' | 'name' }[];
  /** True when the folder holds more files than one listing returns. */
  more: boolean;
}

export interface InboxRead {
  bytes: Uint8Array;
  size: number;
  modified: number;
  /** A name that is free in the processed subfolder. */
  target: string;
}

/** `exists`: the target name is taken and nothing was moved. `changed`: the file is not the one listed. */
export type InboxMove = 'moved' | 'exists' | 'missing' | 'changed';

/** Same behaviour as src-tauri/src/inboxfolder.rs; errors are the same codes. */
export interface InboxFolderFiles {
  list(): Promise<InboxListing>;
  read(name: string): Promise<InboxRead>;
  move(name: string, target: string, expected: { size: number; modified: number }): Promise<InboxMove>;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export class MemoryInboxFolder implements InboxFolderFiles {
  readonly inbox = new Map<string, { bytes: Uint8Array; modified: number }>();
  readonly processed = new Map<string, Uint8Array>();
  private unique = 0;

  /** Puts a file into the inbox, as a user or another program would. */
  drop(name: string, content: string | Uint8Array, modified = Date.now()) {
    this.inbox.set(name, { bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content, modified });
  }

  async list(): Promise<InboxListing> {
    const all = [...this.inbox].filter(([name]) => /\.md$/i.test(name)).map(([name, f]) => ({ name, size: f.bytes.byteLength, modified: f.modified }));
    return {
      files: all.filter((f) => f.size <= MAX_FILE_BYTES),
      skipped: all.filter((f) => f.size > MAX_FILE_BYTES).map((f) => ({ name: f.name, reason: 'size' })),
      more: false,
    };
  }

  async read(name: string): Promise<InboxRead> {
    const f = this.inbox.get(name);
    if (!f) throw new Error('inbox-file-missing');
    const target = this.processed.has(name) ? name.replace(/(\.md)$/i, ` (20261222-101500 ${++this.unique})$1`) : name;
    return { bytes: f.bytes.slice(), size: f.bytes.byteLength, modified: f.modified, target };
  }

  async move(name: string, target: string, expected: { size: number; modified: number }): Promise<InboxMove> {
    const f = this.inbox.get(name);
    if (!f) return 'missing';
    if (f.bytes.byteLength !== expected.size || f.modified !== expected.modified) return 'changed';
    if (this.processed.has(target)) return 'exists';
    this.processed.set(target, f.bytes);
    this.inbox.delete(name);
    return 'moved';
  }
}
