/**
 * Live Markdown copy of the workspace (Settings → Markdown folder): pure planning logic.
 *
 * Noesis stays the source of truth; the folder is a one-way, readable mirror. Every live page
 * becomes `<Title>.md`, and a page with sub-pages also gets a folder `<Title>/` holding them
 * (Obsidian folder-note style). A manifest of what the app wrote (path, version, content hash)
 * makes later runs incremental and is the only list of files a run may remove, so files the
 * user put in the folder are never touched. File access lives in src/app/markdown-folder.ts and
 * the Rust core (src-tauri/src/mdfolder.rs), which checks every path again.
 */

/** A page as the planner needs it. */
export interface MirrorPage {
  id: string;
  title: string;
  parent_id: string | null;
  /** Changes whenever the file's content would change (e.g. updated_at, tags, database rows). */
  stamp: string;
  /** Ids of pages this page links to; their paths are part of the version (relative links). */
  links?: string[];
}

export interface ManifestEntry {
  path: string;
  version: string;
  hash: string;
}

export interface MirrorManifest {
  /** The folder these files were written to; a different folder starts a fresh manifest. */
  root: string | null;
  /** Page id → the file the app wrote for it. */
  files: Record<string, ManifestEntry>;
  /** Files the app wrote whose removal failed; tried again on the next run. */
  orphans: string[];
  lastRunAt: number | null;
}

export const emptyManifest = (root: string | null = null): MirrorManifest => ({ root, files: {}, orphans: [], lastRunAt: null });

/** Same limits as src-tauri/src/mdfolder.rs. */
export const MAX_DEPTH = 16;
const MAX_NAME = 100;
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A page title as a Windows-safe file or folder name (without the `.md`). */
export function safeSegment(title: string, fallback = 'Untitled'): string {
  let n = title.replace(LONE_SURROGATE, ' ').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  n = n.replace(/^[.\s]+/, '');
  n = Array.from(n).slice(0, MAX_NAME).join('');
  n = n.replace(/[.\s]+$/, '');
  if (!n) n = fallback;
  // Windows reserves CON, NUL, … also with an extension ("con.txt.md").
  if (RESERVED.test(n.split('.')[0].trimEnd())) n = `_${n}`;
  return n;
}

/**
 * Page id → relative file path. Siblings with the same name (case-insensitive, as on Windows)
 * get " (2)", " (3)", …; a page's file and its sub-page folder share one name. Pages deeper
 * than the folder limit stay in the deepest allowed folder; pages whose parent is missing (or
 * part of a cycle) go to the top level.
 */
export function layoutPaths(pages: Pick<MirrorPage, 'id' | 'title' | 'parent_id'>[]): Map<string, string> {
  const ids = new Set(pages.map((p) => p.id));
  const children = new Map<string | null, typeof pages>();
  for (const p of pages) {
    const parent = p.parent_id && ids.has(p.parent_id) && p.parent_id !== p.id ? p.parent_id : null;
    children.set(parent, [...(children.get(parent) ?? []), p]);
  }
  const out = new Map<string, string>();
  const taken = new Map<string, Set<string>>(); // folder → lower-case names in use there
  type Item = readonly [(typeof pages)[number], string[]];
  const queue: Item[] = [];
  const place = ([p, dir]: Item) => {
    const key = dir.join('/');
    const used = taken.get(key) ?? new Set<string>();
    taken.set(key, used);
    const base = safeSegment(p.title);
    // "A" owns "A.md" and the folder "A/", so a sibling called "A.md" must not take either.
    const free = (n: string) => !used.has(n.toLowerCase()) && !used.has(`${n}.md`.toLowerCase());
    let name = base;
    for (let n = 2; !free(name); n++) name = `${base} (${n})`;
    used.add(name.toLowerCase());
    used.add(`${name}.md`.toLowerCase());
    out.set(p.id, [...dir, `${name}.md`].join('/'));
    // Children nest only while their path stays within the folder depth limit.
    const childDir = dir.length + 2 <= MAX_DEPTH ? [...dir, name] : dir;
    for (const c of children.get(p.id) ?? []) queue.push([c, childDir]);
  };
  let i = 0;
  // Breadth-first, so a page's name never depends on how deep another subtree goes.
  const drain = () => {
    for (; i < queue.length; i++) if (!out.has(queue[i][0].id)) place(queue[i]);
  };
  for (const p of children.get(null) ?? []) queue.push([p, []]);
  drain();
  // Pages in a parent cycle are never reached from the top; they get top-level files.
  for (const p of pages) {
    if (out.has(p.id)) continue;
    place([p, []]);
    drain();
  }
  return out;
}

/** Directory part of a relative path ("" at the top level). */
export const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** The version a file is written for: its own stamp plus where the pages it links to live. */
export function versionOf(page: MirrorPage, paths: Map<string, string>): string {
  const targets = [...new Set(page.links ?? [])].map((id) => `${id}=${paths.get(id) ?? ''}`).sort();
  return targets.length ? `${page.stamp}|${targets.join('|')}` : page.stamp;
}

export interface MirrorPlan {
  paths: Map<string, string>;
  /** Pages to render: missing from the manifest, moved/renamed, or with a new version. */
  render: { id: string; path: string; version: string }[];
  /** Pages whose file is up to date. */
  unchanged: string[];
  /** Files the app wrote earlier that no page owns any more. Only ever paths from the manifest. */
  remove: string[];
}

/** Decides what one run writes and removes. */
export function planRun(pages: MirrorPage[], manifest: MirrorManifest): MirrorPlan {
  const paths = layoutPaths(pages);
  const render: MirrorPlan['render'] = [];
  const unchanged: string[] = [];
  for (const p of pages) {
    const path = paths.get(p.id)!;
    const version = versionOf(p, paths);
    const prev = manifest.files[p.id];
    if (prev && prev.path === path && prev.version === version) unchanged.push(p.id);
    else render.push({ id: p.id, path, version });
  }
  // A path that a page still (or now) uses is overwritten, never removed; compared without case
  // because Windows file names are case-insensitive ("a.md" renamed to "A.md").
  const live = new Set([...paths.values()].map((x) => x.toLowerCase()));
  const remove = new Set<string>();
  for (const [id, entry] of Object.entries(manifest.files)) {
    if (paths.get(id) === entry.path) continue;
    if (!live.has(entry.path.toLowerCase())) remove.add(entry.path);
  }
  for (const o of manifest.orphans) if (!live.has(o.toLowerCase())) remove.add(o);
  return { paths, render, unchanged, remove: [...remove] };
}

/** Short, stable content hash (two 32-bit FNV-style halves) to skip identical writes. */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

const yamlString = (s: string) => JSON.stringify(s);

/** YAML front matter that identifies the file's page; `noesis-id` comes first. */
export function frontMatter(page: { id: string; title: string; updated_at: number }, tags: string[] = []): string {
  const lines = [`noesis-id: ${page.id}`, `title: ${yamlString(page.title || 'Untitled')}`, `updated: ${new Date(page.updated_at).toISOString()}`];
  if (tags.length) lines.push(`tags: [${tags.map(yamlString).join(', ')}]`);
  return `---\n${lines.join('\n')}\n---\n`;
}

/** The whole file: front matter, the title as a heading, then the body. */
export function mirrorFile(page: { id: string; title: string; updated_at: number }, body: string, tags: string[] = []): string {
  const text = body.trim();
  return `${frontMatter(page, tags)}# ${(page.title || 'Untitled').replace(/\s+/g, ' ')}\n${text ? `\n${text}\n` : ''}`;
}

/** A GFM table (header row first); pipes and line breaks inside cells are escaped. */
export function markdownTable(rows: string[][]): string {
  if (!rows.length || !rows[0].length) return '';
  const cell = (s: string) => s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const line = (r: string[]) => `| ${rows[0].map((_, i) => cell(r[i] ?? '')).join(' | ')} |`;
  return [line(rows[0]), `| ${rows[0].map(() => '---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n');
}
