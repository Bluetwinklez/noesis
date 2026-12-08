import { describe, expect, it, vi } from 'vitest';
import { generateFlashcards } from '../../src/ai/assistant';
import { DEFAULT_AI_CONFIG, type AiProvider, type ChatRequest } from '../../src/ai/types';
import { docFromParagraphs, type DocNode } from '../../src/core/doc';
import { buildPageFlashcardsSource } from '../../src/features/pages/page-flashcards';

describe('buildPageFlashcardsSource', () => {
  it('wraps public page content as a SourceDoc and removes private spans from body and title', () => {
    const doc: DocNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Mitochondria produce ATP. <private>Secret lab password</private> ' },
            { type: 'text', text: 'Cristae increase surface area.' },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '<private>Whole private paragraph', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' still hidden</private>' },
          ],
        },
      ],
    };

    const source = buildPageFlashcardsSource(
      { id: 'page-1', title: 'Cell biology <private>draft notes</private>' },
      doc,
    );

    expect(source).toEqual({
      id: 'page-1',
      title: 'Cell biology',
      text: 'Mitochondria produce ATP. Cristae increase surface area.',
    });
    expect(source?.text).not.toMatch(/Secret|password|private|hidden/i);
    expect(source?.title).not.toMatch(/draft|private/i);
  });

  it('returns null when the page has no public text', () => {
    expect(buildPageFlashcardsSource({ id: 'p1', title: 'Empty' }, null)).toBeNull();
    expect(buildPageFlashcardsSource({ id: 'p2', title: 'Blank' }, { type: 'doc', content: [{ type: 'paragraph' }] })).toBeNull();
    expect(
      buildPageFlashcardsSource(
        { id: 'p3', title: 'Private only' },
        docFromParagraphs(['<private>Only secret content</private>']),
      ),
    ).toBeNull();
  });

  it('falls back to Untitled when the title is blank or entirely private', () => {
    const source = buildPageFlashcardsSource(
      { id: 'p4', title: '<private>secret title</private>' },
      docFromParagraphs(['Public fact about photosynthesis.']),
    );
    expect(source).toEqual({
      id: 'p4',
      title: 'Untitled',
      text: 'Public fact about photosynthesis.',
    });
  });

  it('sends only public page content when passed to generateFlashcards', async () => {
    const chat = vi.fn(async (_req: ChatRequest) => '{"cards":[{"front":"What makes ATP?","back":"Mitochondria [1]"}]}');
    const provider: AiProvider = {
      id: 'custom',
      label: 'Test',
      isCloud: false,
      config: DEFAULT_AI_CONFIG,
      capabilities: { chat: true, embeddings: false, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
      chat,
    };

    const source = buildPageFlashcardsSource(
      { id: 'p5', title: 'Bio <private>hidden title</private>' },
      docFromParagraphs(['ATP is cellular energy.', '<private>Do not send this token</private>']),
    );
    expect(source).not.toBeNull();

    const cards = await generateFlashcards(provider, [source!], 'en', 2);
    expect(cards).toEqual([{ front: 'What makes ATP?', back: 'Mitochondria [1]' }]);
    const prompt = chat.mock.lastCall?.[0].messages[0].content ?? '';
    expect(prompt).toContain('ATP is cellular energy.');
    expect(prompt).not.toMatch(/Do not send|hidden title/);
  });
});
