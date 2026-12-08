// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AI_CONFIG } from '../../src/ai/types';
import type { AiProvider } from '../../src/ai/types';
import { chunkSourcePages } from '../../src/ingestion/chunker';
import { IngestionPipeline, MEDIA_KEPT_LOCAL, mediaConsentKey, sourceExtractionInfo, type PipelineDeps } from '../../src/ingestion/pipeline';
import { search } from '../../src/search/search';
import { fixture, memoryBlobs, memoryStore } from '../helpers';

let store: Awaited<ReturnType<typeof memoryStore>>;
let workspaceId: string;
let blobs: ReturnType<typeof memoryBlobs>;

beforeEach(async () => {
  store = await memoryStore();
  workspaceId = (await store.workspaces.create('Research')).id;
  blobs = memoryBlobs();
});

function fakeProvider(isCloud = true) {
  return {
    id: 'openai',
    label: 'Fake provider',
    config: { ...DEFAULT_AI_CONFIG, embeddingModel: 'fake-embed' },
    capabilities: { chat: true, embeddings: true, vision: true, transcription: true, tts: false, multiSpeakerTts: false },
    isCloud,
    chat: vi.fn(async () => 'Recognised phrase'),
    transcribe: vi.fn(async () => 'Recognised phrase'),
    embed: vi.fn(async (texts: string[]) => texts.map(() => [1])),
  } satisfies AiProvider;
}

function pipelineFor(provider: AiProvider, overrides: Partial<PipelineDeps> = {}) {
  return new IngestionPipeline({
    sources: store.sources,
    attachments: store.attachments,
    blobs,
    getProvider: async () => provider,
    fetchUrl: async () => { throw new Error('Unexpected fetch'); },
    ...overrides,
  });
}

const searchText = (text: string) => search(store.db, text, { workspaceId, mode: 'fulltext' });

it('redacts long and unclosed private spans before embedding while preserving local search and offsets', async () => {
  const provider = fakeProvider();
  const pipeline = pipelineFor(provider);
  const text = `Public beginning <PRIVATE>${' confidentialtoken'.repeat(300)} <private>nested</private></PRIVATE> public ending <private>unclosed`;
  const pasted = await pipeline.importText(workspaceId, 'Privacy example', text);
  const source = await pipeline.process(pasted.id);

  expect(source.status).toBe('ready');
  expect(source.text_content).toBe(text);
  expect(provider.embed).toHaveBeenCalledExactlyOnceWith(['Public beginning', 'public ending'], expect.any(AbortSignal));
  expect(await searchText('confidentialtoken')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'chunk', parentId: source.id })]));
  for (const chunk of await store.sources.chunks(source.id)) {
    expect(source.text_content.slice(chunk.char_start, chunk.char_end)).toBe(chunk.text);
    if (chunk.text.includes('confidentialtoken')) expect(chunk.embedding).toBeNull();
  }

  const privateOnly = await pipeline.importText(workspaceId, 'Private example', '<private>only private text</private>');
  expect((await pipeline.process(privateOnly.id)).status).toBe('ready');
  expect(provider.embed).toHaveBeenCalledTimes(1);
});

it('protects boundaries across extracted pages and preserves private markers in HTML', async () => {
  const { chunks } = chunkSourcePages([
    { pageNumber: 1, text: 'Page one <private>private start' },
    { pageNumber: 2, text: 'private end</private> page two' },
  ]);
  expect(chunks.filter((c) => c.public).map((c) => [c.pageNumber, c.text])).toEqual([[1, 'Page one'], [2, 'page two']]);

  const provider = fakeProvider();
  const pipeline = pipelineFor(provider);
  const html = '<p>Visible <private>hidden</private> and visible again</p>';
  const source = await pipeline.importFile(workspaceId, { name: 'private.html', bytes: new TextEncoder().encode(html) });
  expect((await pipeline.process(source.id)).text_content).toContain('<private>hidden</private>');
  expect(provider.embed.mock.calls).toEqual([[['Visible', 'and visible again'], expect.any(AbortSignal)]]);
});

describe.each([
  ['sample.png', 'image/png', fixture('sample.png'), 'chat'],
  ['interview.wav', 'audio/wav', new Uint8Array([1, 2, 3]), 'transcribe'],
] as const)('%s cloud extraction', (name, mime, bytes, method) => {
  it('requires explicit media consent before sending the original', async () => {
    const provider = fakeProvider();
    const authorizeMedia = vi.fn(async () => false);
    const pipeline = pipelineFor(provider, { authorizeMedia });
    const source = await pipeline.importFile(workspaceId, { name, mime, bytes });
    expect(await pipeline.process(source.id)).toMatchObject({ status: 'error', error: MEDIA_KEPT_LOCAL });
    expect(authorizeMedia).toHaveBeenCalledWith(expect.objectContaining({ id: source.id, origin: name }), provider, expect.any(AbortSignal));
    expect(provider[method]).not.toHaveBeenCalled();
    expect(provider.embed).not.toHaveBeenCalled();
    const attachment = await store.attachments.get(source.attachment_id!);
    expect(await blobs.get(attachment!.storage_key)).toEqual(bytes);
  });

  it('stores cloud-extracted text locally and indexes it only after approval', async () => {
    const provider = fakeProvider();
    const pipeline = pipelineFor(provider, { authorizeMedia: async () => true });
    const source = await pipeline.importFile(workspaceId, { name, mime, bytes });
    const pending = await pipeline.process(source.id);
    expect(pending).toMatchObject({ status: 'pending', text_content: 'Recognised phrase' });
    expect(sourceExtractionInfo(pending)).toEqual({ provider: provider.label, reviewPending: true });
    expect(await searchText('recognised')).toEqual([]);
    expect(await store.sources.chunkCount(source.id)).toBe(0);
    expect(await pipeline.process(source.id)).toEqual(pending);

    const ready = await pipeline.process(source.id, { approveExtractedText: true });
    expect(ready.status).toBe('ready');
    expect(sourceExtractionInfo(ready)).toEqual({ provider: provider.label, reviewPending: false });
    expect(await searchText('recognised')).not.toEqual([]);
    expect(provider[method]).toHaveBeenCalledTimes(1);
    expect(provider.embed).not.toHaveBeenCalled();
  });
});

it('keeps local extraction automatic and uses local embeddings', async () => {
  const provider = fakeProvider(false);
  const authorizeMedia = vi.fn(async () => false);
  const pipeline = pipelineFor(provider, { authorizeMedia });
  const source = await pipeline.importFile(workspaceId, { name: 'sample.png', mime: 'image/png', bytes: fixture('sample.png') });
  const ready = await pipeline.process(source.id);
  expect(ready.status).toBe('ready');
  expect(sourceExtractionInfo(ready)).toEqual({ provider: provider.label, reviewPending: false });
  expect(authorizeMedia).not.toHaveBeenCalled();
  expect(provider.chat).toHaveBeenCalledTimes(1);
  expect(provider.embed).not.toHaveBeenCalled();
});

it('fails closed when no media consent callback is configured', async () => {
  const provider = fakeProvider();
  const pipeline = pipelineFor(provider);
  const source = await pipeline.importFile(workspaceId, { name: 'sample.png', mime: 'image/png', bytes: fixture('sample.png') });
  expect((await pipeline.process(source.id)).error).toBe(MEDIA_KEPT_LOCAL);
  expect(provider.chat).not.toHaveBeenCalled();
});

it('keeps offline image OCR automatic and retains partial local text when cloud OCR is declined', async () => {
  const provider = fakeProvider();
  const authorizeMedia = vi.fn(async () => false);
  const ocr = {
    image: vi.fn(async () => 'Offline OCR text'),
    pdf: vi.fn(async () => []),
  };
  const pipeline = pipelineFor(provider, { authorizeMedia, ocr });
  const first = await pipeline.importFile(workspaceId, { name: 'scan.png', mime: 'image/png', bytes: fixture('sample.png') });
  const ready = await pipeline.process(first.id);
  expect(ready).toMatchObject({ status: 'ready', text_content: 'Offline OCR text' });
  expect(sourceExtractionInfo(ready)).toEqual({ provider: 'Tesseract (offline)', reviewPending: false });
  expect(authorizeMedia).not.toHaveBeenCalled();
  expect(provider.chat).not.toHaveBeenCalled();
  expect(provider.embed).not.toHaveBeenCalled();

  ocr.image.mockResolvedValueOnce('OK');
  const second = await pipeline.importFile(workspaceId, { name: 'short.png', mime: 'image/png', bytes: fixture('sample.png') });
  const fallback = await pipeline.process(second.id);
  expect(fallback).toMatchObject({ status: 'ready', text_content: 'OK' });
  expect(sourceExtractionInfo(fallback)).toEqual({ provider: 'Tesseract (offline)', reviewPending: false });
  expect(authorizeMedia).toHaveBeenCalledTimes(1);
  expect(provider.chat).not.toHaveBeenCalled();
});

it('builds standing media consent keys only for configured cloud providers', () => {
  expect(mediaConsentKey({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe('openai:https://api.openai.com');
  expect(mediaConsentKey({ provider: 'custom', baseUrl: 'https://speech.example.test/v1' })).toBe('custom:https://speech.example.test');
  expect(mediaConsentKey({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' })).toBe('gemini:https://generativelanguage.googleapis.com');
  expect(mediaConsentKey({ provider: 'ollama', baseUrl: 'http://localhost:11434/v1' })).toBeNull();
  expect(mediaConsentKey({ provider: 'custom', baseUrl: 'http://127.0.0.1:11435/v1' })).toBeNull();
  expect(mediaConsentKey({ provider: 'none', baseUrl: 'https://api.openai.com/v1' })).toBeNull();
  expect(mediaConsentKey({ provider: 'custom', baseUrl: 'not-a-url' })).toBeNull();
});
