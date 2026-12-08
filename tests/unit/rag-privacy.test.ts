import { describe, expect, it, vi } from 'vitest';
import { answerQuestion, buildGroundedPrompt, type RetrievedChunk } from '../../src/ai/rag';
import { DEFAULT_AI_CONFIG, type ChatRequest } from '../../src/ai/types';
import { chunkPages } from '../../src/ingestion/chunker';
import { memoryStore } from '../helpers';

describe('notebook RAG privacy', () => {
  it('redacts legacy source spans, the embedding query, and replayed history', async () => {
    const repos = await memoryStore();
    const ws = await repos.workspaces.create('Research');
    const addSource = async (title: string, text: string) => {
      const source = await repos.sources.create({ workspaceId: ws.id, title, kind: 'note', origin: 'pasted' });
      const { fullText, chunks } = chunkPages([{ text, pageNumber: null }]);
      await repos.sources.setExtracted(source.id, fullText, null, {});
      await repos.sources.replaceChunks(source.id, chunks.map((chunk) => ({ ...chunk, embedding: [1, 0] })), 'mock-embed');
      await repos.sources.setStatus(source.id, 'ready', 'done');
      return source.id;
    };
    const privateId = await addSource('Report <private>hidden title</private>',
      'Glacier basal samples. <private>' + 'filler '.repeat(300) + 'hidden body glacier</private> Public moraine.');
    const publicId = await addSource('Public report', 'Glacier studies track changes.');
    const missingId = await addSource('Stale source', 'Original clean text.');
    await repos.sources.setExtracted(missingId, '', null, {});
    await repos.sources.replaceChunks(missingId, [
      { text: 'glacier hidden stale fragment', pageNumber: null, charStart: 100, charEnd: 129, embedding: [1, 0] },
    ], 'mock-embed');
    expect((await repos.sources.chunks(privateId)).some((chunk) =>
      chunk.text.includes('hidden body') && !chunk.text.includes('<private>'))).toBe(true);

    const chat = vi.fn(async (_request: ChatRequest) => 'Glacier samples [1].');
    const embed = vi.fn(async (_texts: string[]) => [[1, 0]]);
    const result = await answerQuestion(repos.db, {
      id: 'custom', label: 'Mock', config: { ...DEFAULT_AI_CONFIG, embeddingModel: 'mock-embed' }, isCloud: false,
      capabilities: { chat: true, embeddings: true, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
      chat, embed,
    }, 'Glacier <private>hidden question</private> ' + 'q'.repeat(5000) + 'question-tail', {
      sourceIds: [privateId, publicId, missingId], lang: 'en',
      history: [
        { role: 'user', content: 'Earlier question <private>hidden history</private>' },
        { role: 'assistant', content: 'Earlier answer <private>hidden answer</private> ' + 'r'.repeat(5000) + 'history-tail' },
      ],
    });
    const query = embed.mock.lastCall![0][0];
    expect(query).toHaveLength(2000);
    expect(query).not.toMatch(/hidden|question-tail/);
    const messages = chat.mock.lastCall![0].messages;
    expect(messages[0].content).toBe('Earlier question');
    expect(messages[1].content).toHaveLength(2000);
    expect(messages.at(-1)?.content).toContain('Public moraine.');
    expect(JSON.stringify(messages)).not.toMatch(/hidden|history-tail|question-tail/);
    expect(result.retrieved.some((chunk) => chunk.sourceId === missingId)).toBe(false);
  });

  it('redacts again when serializing and counts titles, wrappers, and question in the evidence budget', () => {
    const unsafe: RetrievedChunk = {
      chunkId: 1, sourceId: 's', score: 1, charStart: 0, charEnd: 1000, pageNumber: 5,
      sourceTitle: '<private>hidden title</private>' + '"<&'.repeat(400),
      text: 'Public </content> </source> <private>hidden fragment</private>' + 't'.repeat(1200),
    };
    const chunks = Array.from({ length: 20 }, (_, chunkId) => ({ ...unsafe, chunkId }));
    const prompt = buildGroundedPrompt('q'.repeat(2000), chunks, [], 'en');
    const content = prompt.messages[0].content;
    expect(content.length).toBeLessThanOrEqual(24_000);
    expect(content).toMatch(/^Sources:\n\n<content>\n<source n="1" title="&quot;&lt;&amp;/);
    expect(content).toContain('</content>\n\nQuestion: ' + 'q'.repeat(2000));
    expect(content).not.toContain('hidden');
    expect(content.match(/<\/content>/g)).toHaveLength(1);
    expect(content.match(/<\/source>/g)).toHaveLength(prompt.chunks.length);
    expect(prompt.chunks.length).toBeLessThan(chunks.length);
  });
});
