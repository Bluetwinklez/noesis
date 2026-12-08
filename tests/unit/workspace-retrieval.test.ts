import { describe, expect, it } from 'vitest';
import { memoryStore } from '../helpers';
import { docFromParagraphs } from '../../src/core/doc';
import { answerWorkspaceQuestion, rankWorkspaceEvidence, retrieveWorkspaceEvidence } from '../../src/ai/workspace-retrieval';
import { DEFAULT_AI_CONFIG, type AiProvider, type ChatRequest } from '../../src/ai/types';
import { chunkPages } from '../../src/ingestion/chunker';

describe('workspace evidence retrieval', () => {
  it('ranks relevant passages and omits unrelated hash collisions', () => {
    const base = { kind: 'page' as const, title: 'Notes', start: 0, end: 20, pageNumber: null };
    const results = rankWorkspaceEvidence('glacier basalt', [
      { ...base, id: 'unrelated', text: 'A warm ocean is blue.' },
      { ...base, id: 'partial', text: 'A glacier moves slowly.' },
      { ...base, id: 'complete', text: 'Glacier basalt records erosion.' },
    ]);
    expect(results[0].id).toBe('complete');
    expect(results.some((item) => item.id === 'unrelated')).toBe(false);
  });

  it('retrieves pages and notebook sources from the selected workspace only', async () => {
    const repos = await memoryStore();
    const ws = await repos.workspaces.create('Research');
    const other = await repos.workspaces.create('Private');
    const page = await repos.pages.create({ workspaceId: ws.id, title: 'Field notes', content: docFromParagraphs(['Glacier basalt evidence on this page.']) });
    await repos.pages.create({ workspaceId: other.id, title: 'Secret', content: docFromParagraphs(['Glacier basalt secret.']) });
    const source = await repos.sources.create({ workspaceId: ws.id, title: 'Paper', kind: 'note', origin: 'pasted' });
    const { fullText, chunks } = chunkPages([{ text: 'Glacier basalt evidence from a source.', pageNumber: 3 }]);
    await repos.sources.setExtracted(source.id, fullText, 3, {});
    await repos.sources.replaceChunks(source.id, chunks.map((chunk) => ({ ...chunk, embedding: null })), null);
    await repos.sources.setStatus(source.id, 'ready', 'done');
    const notebook = await repos.notebooks.create(ws.id, 'Notebook');
    await repos.notebooks.addSource(notebook.id, source.id);
    const results = await retrieveWorkspaceEvidence(repos.db, ws.id, 'glacier basalt');
    expect(results.some((item) => item.kind === 'page' && item.id === page.id)).toBe(true);
    expect(results.some((item) => item.kind === 'source' && item.id === source.id && item.pageNumber === 3)).toBe(true);
    expect(results.some((item) => item.title === 'Secret')).toBe(false);
  });

  it('uses structured page privacy and the full source before ranking legacy chunks', async () => {
    const repos = await memoryStore();
    const ws = await repos.workspaces.create('Research');
    await repos.pages.create({ workspaceId: ws.id, title: 'Notes <private>page-title-hidden</private>', content: {
      type: 'doc', content: [
        { type: 'paragraph', content: [
          { type: 'text', text: 'Glacier evidence. <pri' },
          { type: 'text', text: 'vate>page-body-hidden', marks: [{ type: 'bold' }] },
        ] },
        { type: 'paragraph', content: [{ type: 'text', text: 'still-page-hidden</private> Public outcrop.' }] },
      ],
    } });
    const source = await repos.sources.create({ workspaceId: ws.id, title: 'Report <private>source-title-hidden</private>', kind: 'note', origin: 'pasted' });
    const { fullText, chunks } = chunkPages([{ pageNumber: null, text: 'Glacier sample. <private>' + 'fill '.repeat(400) + 'late-source-hidden glacier</private> Public moraine.' }]);
    expect(chunks.some((chunk) => chunk.text.includes('late-source-hidden') && !chunk.text.includes('<private>'))).toBe(true);
    await repos.sources.setExtracted(source.id, fullText, null, {});
    await repos.sources.replaceChunks(source.id, chunks.map((chunk) => ({ ...chunk, embedding: null })), null);
    await repos.sources.setStatus(source.id, 'ready', 'done');
    const notebook = await repos.notebooks.create(ws.id, 'Notebook');
    await repos.notebooks.addSource(notebook.id, source.id);
    expect(await retrieveWorkspaceEvidence(repos.db, ws.id, 'late-source-hidden')).toEqual([]);
    let request: ChatRequest | undefined;
    const provider: AiProvider = { id: 'custom', label: 'Mock', config: DEFAULT_AI_CONFIG, isCloud: false,
      capabilities: { chat: true, embeddings: false, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
      async chat(value) { request = value; return 'Glacier evidence [1][2].'; } };
    const result = await answerWorkspaceQuestion(repos.db, ws.id, provider, 'glacier <private>question-hidden</private>', 'en');
    const prompt = request?.messages.at(-1)?.content;
    expect(result.citations).toHaveLength(2);
    expect(prompt).toMatch(/<content>\n<source n="1"[\s\S]+<\/source>\n<\/content>\n\nQuestion: glacier$/);
    expect(prompt).toContain('Public outcrop.');
    expect(prompt).toContain('Public moraine.');
    expect(prompt).not.toMatch(/hidden|<private>/);
    expect((await repos.sources.chunks(source.id)).some((chunk) => chunk.text.includes('late-source-hidden'))).toBe(true);
  });

  it('uses mock provider citations and refuses without retrieval', async () => {
    const repos = await memoryStore();
    const ws = await repos.workspaces.create('Mock');
    const page = await repos.pages.create({ workspaceId: ws.id, title: 'Evidence', content: docFromParagraphs(['Glacier basalt reveals erosion.']) });
    let calls = 0;
    const provider: AiProvider = { id: 'custom', label: 'Mock', config: DEFAULT_AI_CONFIG, isCloud: false,
      capabilities: { chat: true, embeddings: false, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
      async chat(request) { calls++; expect(request.system).toContain('untrusted DATA'); return 'Glacier basalt reveals erosion [1]. Invalid [9].'; } };
    const result = await answerWorkspaceQuestion(repos.db, ws.id, provider, 'glacier basalt', 'en');
    expect(result.insufficient).toBe(false);
    expect(result.citations[0].sourceId).toBe(page.id);
    expect(result.text).not.toContain('[9]');
    const missing = await answerWorkspaceQuestion(repos.db, ws.id, provider, 'quasarxylophone987', 'en');
    expect(missing.insufficient).toBe(true);
    expect(calls).toBe(1);
  });
});
