import type { Database, SqlValue } from '../core/db/driver';
import type { DocNode } from '../core/doc';
import { publicText, redactDoc, redactPlainText } from '../core/privacy';
import { DatabaseRepo, displayValue } from '../core/repos/databases';
import { toFtsQuery } from '../core/repos/search-index';
import type { CellValue, DbProperty, SearchKind } from '../core/types';
import { parseJson } from '../lib/util';
import { cosine, localHashEmbed, LOCAL_EMBED_MODEL, rrf } from './vectors';

export type SearchMode = 'keyword' | 'fulltext' | 'semantic' | 'hybrid';

export interface SearchHit {
  kind: SearchKind;
  refId: string;
  parentId: string | null;
  title: string;
  snippet: string;
  score: number;
  /** For chunk hits: page number inside the source. */
  pageNumber?: number | null;
}

export interface SearchOptions {
  /** Full text: only entries with every word, no fallback to partial matches (command palette, where they would push commands down). */
  everyWord?: boolean;
  workspaceId: string;
  mode?: SearchMode;
  kinds?: SearchKind[];
  limit?: number;
  /** Query embedding from a provider model; local vectors are used otherwise. */
  embedQuery?: (text: string) => Promise<{ vector: number[]; model: string } | null>;
}

const MARK_OPEN = '\u0002';
const MARK_CLOSE = '\u0003';

interface FtsRow {
  kind: SearchKind;
  ref_id: string;
  parent_id: string;
  title: string;
  snip: string;
  rank: number;
}

function splitKinds(kinds?: SearchKind[]): { indexKinds: SearchKind[] | null; wantIndex: boolean; wantChunks: boolean } {
  if (!kinds?.length) return { indexKinds: null, wantIndex: true, wantChunks: true };
  const indexKinds = kinds.filter((k) => k !== 'chunk');
  return {
    indexKinds,
    wantIndex: indexKinds.length > 0,
    wantChunks: kinds.includes('chunk'),
  };
}

/** Keyword search on titles only (fast, prefix). */
async function keywordSearch(db: Database, q: string, o: SearchOptions): Promise<SearchHit[]> {
  const fts = toFtsQuery(q);
  if (!fts) return [];
  const { indexKinds, wantIndex } = splitKinds(o.kinds);
  if (!wantIndex) return [];
  const kindClause = indexKinds ? ` AND kind IN (${indexKinds.map(() => '?').join(',')})` : '';
  const params: SqlValue[] = [`title : (${fts})`, o.workspaceId, ...(indexKinds ?? []), o.limit ?? 30];
  const rows = await db.all<FtsRow>(
    `SELECT kind, ref_id, parent_id, title, snippet(search_index, 5, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 12) AS snip,
       bm25(search_index, 0, 0, 0, 0, 10.0, 0.0001) AS rank
     FROM search_index WHERE search_index MATCH ? AND workspace_id = ?${kindClause} ORDER BY rank LIMIT ?`,
    params,
  );
  return rows.map(toHit);
}

/** Finds entries with every word; when there are none, those with any of the words, best match first. */
async function fullTextSearch(db: Database, q: string, o: SearchOptions): Promise<SearchHit[]> {
  const all = toFtsQuery(q);
  if (!all) return [];
  const hits = await matchFullText(db, all, o);
  const any = toFtsQuery(q, 'any');
  return hits.length || o.everyWord || any === all ? hits : matchFullText(db, any, o);
}

async function matchFullText(db: Database, fts: string, o: SearchOptions): Promise<SearchHit[]> {
  const limit = o.limit ?? 30;
  const { indexKinds, wantIndex, wantChunks } = splitKinds(o.kinds);
  const hits: SearchHit[] = [];
  if (wantIndex) {
    const kindClause = indexKinds ? ` AND kind IN (${indexKinds.map(() => '?').join(',')})` : '';
    const params: SqlValue[] = [fts, o.workspaceId, ...(indexKinds ?? []), limit];
    const rows = await db.all<FtsRow>(
      `SELECT kind, ref_id, parent_id, title, snippet(search_index, 5, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 16) AS snip,
         bm25(search_index, 0, 0, 0, 0, 5.0, 1.0) AS rank
       FROM search_index WHERE search_index MATCH ? AND workspace_id = ?${kindClause} ORDER BY rank LIMIT ?`,
      params,
    );
    hits.push(...rows.map(toHit));
  }
  if (wantChunks) {
    // Document passages: point straight at the matching location in a source.
    const chunkRows = await db.all<{ id: number; source_id: string; title: string; snip: string; rank: number; page_number: number | null }>(
      `SELECT c.id, c.source_id, s.title, c.page_number, snippet(chunks_fts, 0, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 16) AS snip,
         bm25(chunks_fts) AS rank
       FROM chunks_fts JOIN source_chunks c ON c.id = chunks_fts.rowid JOIN sources s ON s.id = c.source_id
       WHERE chunks_fts MATCH ? AND s.workspace_id = ? ORDER BY rank LIMIT ?`,
      [fts, o.workspaceId, limit],
    );
    for (const c of chunkRows) {
      hits.push({
        kind: 'chunk',
        refId: String(c.id),
        parentId: c.source_id,
        title: c.title,
        snippet: c.snip,
        score: -c.rank,
        pageNumber: c.page_number,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score);
}

/**
 * Local vectors for notes/rows/tasks are computed on demand; cache them by entity and
 * a content hash so repeated queries only re-embed what changed since the last search.
 */
const localVectorCache = new Map<string, { hash: number; vec: number[] }>();
const LOCAL_VECTOR_CACHE_MAX = 20_000;

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function cachedLocalVector(key: string, text: string): number[] {
  const hash = fnv1a(text);
  const hit = localVectorCache.get(key);
  if (hit && hit.hash === hash) return hit.vec;
  const vec = localHashEmbed(text);
  if (localVectorCache.size >= LOCAL_VECTOR_CACHE_MAX) localVectorCache.delete(localVectorCache.keys().next().value!);
  localVectorCache.set(key, { hash, vec });
  return vec;
}

async function semanticSearch(db: Database, q: string, o: SearchOptions): Promise<SearchHit[]> {
  const limit = o.limit ?? 30;
  const { indexKinds, wantIndex, wantChunks } = splitKinds(o.kinds);
  const provider = o.embedQuery ? await o.embedQuery(q).catch(() => null) : null;
  const localQ = localHashEmbed(q);
  const hits: SearchHit[] = [];

  if (wantChunks) {
    const chunks = await db.all<{ id: number; source_id: string; title: string; text: string; embedding: string | null; embedding_model: string | null; page_number: number | null }>(
      `SELECT c.id, c.source_id, s.title, c.text, c.embedding, s.embedding_model, c.page_number FROM source_chunks c
       JOIN sources s ON s.id = c.source_id WHERE s.workspace_id = ? AND s.status = 'ready'`,
      [o.workspaceId],
    );
    for (const c of chunks) {
      let score: number;
      if (provider && c.embedding && c.embedding_model === provider.model) score = cosine(provider.vector, JSON.parse(c.embedding));
      else if (c.embedding && c.embedding_model === LOCAL_EMBED_MODEL) score = cosine(localQ, JSON.parse(c.embedding));
      else score = cosine(localQ, cachedLocalVector(`chunk:${c.id}`, c.text));
      hits.push({ kind: 'chunk', refId: String(c.id), parentId: c.source_id, title: c.title, snippet: c.text.slice(0, 220), score, pageNumber: c.page_number });
    }
  }

  if (wantIndex) {
    // Notes and other entities are embedded on the fly with local vectors.
    const kindClause = indexKinds ? ` AND kind IN (${indexKinds.map(() => '?').join(',')})` : " AND kind != 'source'";
    const params: SqlValue[] = [o.workspaceId, ...(indexKinds ?? [])];
    const docs = await db.all<{ kind: SearchKind; ref_id: string; parent_id: string; title: string; body: string }>(
      `SELECT kind, ref_id, parent_id, title, body FROM search_index WHERE workspace_id = ?${kindClause}`,
      params,
    );
    for (const d of docs) {
      const score = cosine(localQ, cachedLocalVector(`${d.kind}:${d.ref_id}`, `${d.title}\n${d.title}\n${d.body.slice(0, 4000)}`));
      hits.push({ kind: d.kind, refId: d.ref_id, parentId: d.parent_id || null, title: d.title, snippet: d.body.slice(0, 220), score });
    }
  }
  return hits.filter((h) => h.score > 0.08).sort((a, b) => b.score - a.score).slice(0, limit);
}

function toHit(r: FtsRow): SearchHit {
  return { kind: r.kind, refId: r.ref_id, parentId: r.parent_id || null, title: r.title, snippet: r.snip, score: -r.rank };
}

export async function search(db: Database, query: string, options: SearchOptions): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const mode = options.mode ?? 'hybrid';
  let hits: SearchHit[];
  if (mode === 'keyword') hits = await keywordSearch(db, q, options);
  else if (mode === 'fulltext') hits = await fullTextSearch(db, q, options);
  else if (mode === 'semantic') hits = await semanticSearch(db, q, options);
  else {
    const [ft, sem] = await Promise.all([fullTextSearch(db, q, options), semanticSearch(db, q, options)]);
    const key = (h: SearchHit) => `${h.kind}:${h.refId}`;
    const all = new Map<string, SearchHit>();
    for (const h of [...sem, ...ft]) all.set(key(h), h);
    const fused = rrf([ft.map(key), sem.map(key)]);
    hits = [...fused.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, score]) => ({ ...all.get(k)!, score }));
  }
  if (options.kinds?.length) hits = hits.filter((h) => options.kinds!.includes(h.kind));
  return hits.slice(0, options.limit ?? 30);
}

export interface PublicSearchHit extends Omit<SearchHit, 'snippet'> {
  text: string;
}

interface SourcePassage {
  source_id: string;
  id: number;
  title: string;
  text_content: string;
  text: string;
  page_number: number | null;
  char_start: number;
  char_end: number;
}

/** Redact the full source before projecting public text back to its citation offsets. */
function publicPassages(rows: SourcePassage[]): PublicSearchHit[] {
  const passages: PublicSearchHit[] = [];
  const bySource = new Map<string, SourcePassage[]>();
  for (const row of rows) {
    const source = bySource.get(row.source_id);
    if (source) source.push(row);
    else bySource.set(row.source_id, [row]);
  }
  for (const chunks of bySource.values()) {
    const first = chunks[0];
    let full = first.text_content;
    if (!full) {
      // Older records can have chunks but no extracted text. Use only a
      // contiguous prefix with verified offsets so no missing opener is skipped.
      for (const chunk of chunks) {
        const { char_start: start, char_end: end, text } = chunk;
        if (start < 0 || start > full.length || end - start !== text.length) break;
        const overlap = Math.min(full.length, end) - start;
        if (full.slice(start, start + overlap) !== text.slice(0, overlap)) break;
        full += text.slice(overlap);
      }
    }
    const valid = chunks.filter((c) => c.char_start >= 0 && c.char_end <= full.length && c.char_start < c.char_end);
    const offsets = [...new Set([0, ...valid.flatMap((c) => [c.char_start, c.char_end])])].sort((a, b) => a - b);
    const segments: DocNode[] = offsets.slice(0, -1).map((offset, i) => ({
      type: 'text', text: full.slice(offset, offsets[i + 1]), attrs: { offset },
    }));
    // Contiguous text nodes are scanned as one run, even if a marker straddles
    // two offsets. The synthetic offset attributes identify surviving segments.
    const clean = redactDoc({ type: 'doc', content: [{ type: 'paragraph', content: segments }] });
    const kept = new Map(clean.content?.[0]?.content?.map((node) => [Number(node.attrs?.offset), node.text ?? '']));
    let body = '';
    const publicOffsets = new Map<number, number>();
    for (const offset of offsets) {
      publicOffsets.set(offset, body.length);
      body += kept.get(offset) ?? '';
    }
    const title = redactPlainText(first.title);
    for (const c of valid) {
      const text = body.slice(publicOffsets.get(c.char_start)!, publicOffsets.get(c.char_end)!).trim();
      if (text) passages.push({
        kind: 'chunk', refId: String(c.id), parentId: c.source_id, title, text, score: 0, pageNumber: c.page_number,
      });
    }
  }
  return passages;
}

function publicSearchWords(text: string): string[] {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/ı/g, 'i').match(/[\p{L}\p{N}_]+/gu) ?? [];
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Same title weight as the app's full-text search. */
const TITLE_WEIGHT = 5;

/** A longer word that starts with the term counts a little less than the word itself. */
function wordMatch(term: string, word: string): number {
  if (!word.startsWith(term)) return 0;
  return word.length === term.length ? 1 : 0.8;
}

/**
 * BM25 over already redacted text: rare words count more than common ones, repeated
 * words saturate and long pages are not favoured. Sets `score`; 0 means no match.
 */
function scorePublicHits(hits: PublicSearchHit[], terms: string[]) {
  // One pass keeps only the counts, so the words of a large workspace are never all in memory.
  const matched: { hit: PublicSearchHit; frequency: number; length: number }[][] = terms.map(() => []);
  let totalLength = 0;
  for (const hit of hits) {
    const title = publicSearchWords(hit.title);
    const body = publicSearchWords(hit.text);
    totalLength += body.length;
    terms.forEach((term, i) => {
      let frequency = 0;
      for (const word of title) frequency += TITLE_WEIGHT * wordMatch(term, word);
      for (const word of body) frequency += wordMatch(term, word);
      if (frequency) matched[i].push({ hit, frequency, length: body.length });
    });
  }
  const averageLength = totalLength / hits.length || 1;
  for (const found of matched) {
    const rarity = Math.log(1 + (hits.length - found.length + 0.5) / (found.length + 0.5));
    for (const { hit, frequency, length } of found) {
      const norm = BM25_K1 * (1 - BM25_B + (BM25_B * length) / averageLength);
      hit.score += (rarity * frequency * (BM25_K1 + 1)) / (frequency + norm);
    }
  }
}

/** MCP search ranks public records without consulting private FTS matches or vectors. */
export async function searchPublic(
  db: Database,
  query: string,
  { workspaceId, kinds, limit = 30 }: Pick<SearchOptions, 'workspaceId' | 'kinds' | 'limit'>,
  sourceIds?: string[],
): Promise<PublicSearchHit[]> {
  const terms = [...new Set(publicSearchWords(query).slice(0, 16))];
  if (!terms.length) return [];
  const { indexKinds, wantIndex, wantChunks } = splitKinds(kinds);
  const hits: PublicSearchHit[] = [];
  if (wantIndex) {
    const kindClause = indexKinds ? ` AND i.kind IN (${indexKinds.map(() => '?').join(',')})` : '';
    const rows = await db.all<{
      kind: SearchKind; ref_id: string; parent_id: string; title: string; body: string;
      content_json: string | null; values_json: string | null;
    }>(
      `SELECT i.kind, i.ref_id, i.parent_id, p.content_json, r.values_json,
         COALESCE(p.title, t.title, n.title, nn.title, s.title, '') AS title,
         COALESCE(p.content_text, t.notes, n.description, nn.content_md, s.text_content, '') AS body
       FROM search_index i
       LEFT JOIN pages p ON i.kind = 'page' AND p.id = i.ref_id AND p.workspace_id = i.workspace_id
       LEFT JOIN tasks t ON i.kind = 'task' AND t.id = i.ref_id AND t.workspace_id = i.workspace_id
       LEFT JOIN notebooks n ON i.kind = 'notebook' AND n.id = i.ref_id AND n.workspace_id = i.workspace_id
       LEFT JOIN notebook_notes nn ON i.kind = 'note' AND nn.id = i.ref_id AND nn.notebook_id = i.parent_id
       LEFT JOIN sources s ON i.kind = 'source' AND s.id = i.ref_id AND s.workspace_id = i.workspace_id
       LEFT JOIN db_rows r ON i.kind = 'row' AND r.id = i.ref_id AND r.database_id = i.parent_id
       WHERE i.workspace_id = ?
         AND (i.kind != 'page' OR (p.id IS NOT NULL AND p.deleted_at IS NULL AND p.archived_at IS NULL))
         AND (i.kind != 'row' OR r.id IS NOT NULL)${kindClause}`,
      [workspaceId, ...(indexKinds ?? [])],
    );
    const databases = new DatabaseRepo(db);
    const propsByDb = new Map<string, DbProperty[]>();
    for (const row of rows) {
      let { title, body } = row;
      if (row.kind === 'row') {
        let props = propsByDb.get(row.parent_id);
        if (!props) {
          props = await databases.properties(row.parent_id);
          propsByDb.set(row.parent_id, props);
        }
        const values = parseJson<Record<string, CellValue>>(row.values_json, {});
        const titleProp = props.find((p) => p.type === 'title');
        title = titleProp ? String(values[titleProp.id] ?? '') : '';
        body = props.filter((p) => p.type !== 'title').map((p) => `${p.name}: ${displayValue(p, values[p.id])}`).join('\n');
      }
      const doc = parseJson<DocNode | null>(row.content_json, null);
      hits.push({
        kind: row.kind, refId: row.ref_id, parentId: row.parent_id || null, score: 0,
        title: redactPlainText(title), text: doc ? publicText(doc) : redactPlainText(body),
      });
    }
  }
  if (wantChunks) {
    const rows = await db.all<SourcePassage>(
      `SELECT c.id, c.source_id, c.page_number, c.char_start, c.char_end, s.title,
         CASE WHEN s.text_content = '' THEN c.text ELSE '' END AS text,
         CASE WHEN c.ordinal = (SELECT MIN(first.ordinal) FROM source_chunks first WHERE first.source_id = s.id)
           THEN s.text_content ELSE '' END AS text_content
       FROM source_chunks c JOIN sources s ON s.id = c.source_id
       WHERE s.workspace_id = ? AND s.status = 'ready'
         ${sourceIds ? 'AND s.id IN (SELECT value FROM json_each(?))' : ''}
       ORDER BY c.source_id, c.ordinal`,
      sourceIds ? [workspaceId, JSON.stringify(sourceIds)] : [workspaceId],
    );
    hits.push(...publicPassages(rows));
  }
  scorePublicHits(hits, terms);
  return hits.filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Splits a snippet with FTS markers into renderable segments. */
export function snippetSegments(snippet: string): { text: string; match: boolean }[] {
  const out: { text: string; match: boolean }[] = [];
  const re = new RegExp(`${MARK_OPEN}(.*?)${MARK_CLOSE}`, 'gs');
  let last = 0;
  for (const m of snippet.matchAll(re)) {
    if (m.index! > last) out.push({ text: snippet.slice(last, m.index), match: false });
    out.push({ text: m[1], match: true });
    last = m.index! + m[0].length;
  }
  if (last < snippet.length) out.push({ text: snippet.slice(last), match: false });
  return out;
}
