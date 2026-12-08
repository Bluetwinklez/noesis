import { describe, expect, it } from 'vitest';
import {
  suggestNewTags,
  TAG_SUGGEST_MAX_COUNT,
  TAG_SUGGEST_MAX_LEN,
  TAG_SUGGEST_TEXT_LIMIT,
} from '../../src/ai/assistant';
import { AiError, DEFAULT_AI_CONFIG, type AiProvider, type ChatRequest } from '../../src/ai/types';

function fakeProvider(reply: (req: ChatRequest) => string): AiProvider {
  return {
    id: 'custom',
    label: 'Tag suggestion test mock',
    isCloud: false,
    config: DEFAULT_AI_CONFIG,
    capabilities: { chat: true, embeddings: false, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
    async chat(req) {
      return reply(req);
    },
  };
}

describe('suggestNewTags', () => {
  it('strips <private> spans, bounds text to 4000 chars, fences content as data and sends existing tags', async () => {
    let seen: ChatRequest | undefined;
    const provider = fakeProvider((req) => {
      seen = req;
      return JSON.stringify({ tags: ['astronomy', 'optics'] });
    });

    const longBody = `Stargazing log. <private>secret token 12345</private> ${'a'.repeat(5000)} <private>unterminated secret`;
    const out = await suggestNewTags(provider, longBody, ['astronomy', 'cooking', 'travel'], 'en', undefined, ['cooking']);

    expect(out).toEqual(['astronomy', 'optics']);
    expect(seen).toBeDefined();
    expect(seen!.json).toBe(true);
    expect(seen!.system).toContain('<content>');
    expect(seen!.system).toContain('untrusted data');

    const user = seen!.messages[0].content;
    expect(user).toContain('astronomy');
    expect(user).toContain('travel');
    expect(user).not.toContain('cooking');
    expect(user).not.toContain('secret token 12345');
    expect(user).not.toContain('unterminated secret');

    const fenced = user.match(/<content>\n([\s\S]*?)\n<\/content>/)?.[1] ?? '';
    expect(fenced.length).toBeLessThanOrEqual(TAG_SUGGEST_TEXT_LIMIT);
    expect(fenced.startsWith('Stargazing log.')).toBe(true);
  });

  it('extracts JSON from markdown code fences and surrounding prose', async () => {
    const fenced = fakeProvider(() => 'Here are the tags:\n```json\n{"tags":["sourdough","baking"]}\n```');
    expect(await suggestNewTags(fenced, 'Flour, water and starter.', [], 'en')).toEqual(['sourdough', 'baking']);

    const prose = fakeProvider(() => 'Suggested tags: {"tags":["fermentation"]} hope this helps!');
    expect(await suggestNewTags(prose, 'Flour, water and starter.', [], 'en')).toEqual(['fermentation']);
  });

  it('cleans tags (trim, collapse spaces, strip # and quotes, max 32 chars) and caps at 5 tags', async () => {
    const tooLong = 'a'.repeat(50);
    const provider = fakeProvider(() =>
      JSON.stringify({
        tags: [
          '  "#Machine   Learning"  ',
          "  '##deep\tlearning' ",
          '“kültür”',
          '`rust`',
          '   ###   ',
          '',
          42,
          null,
          tooLong,
          'sixth-tag-should-be-dropped',
        ],
      }),
    );

    const out = await suggestNewTags(provider, 'Notes on neural networks and compilers.', [], 'en');
    expect(out).toHaveLength(TAG_SUGGEST_MAX_COUNT);
    expect(out).toEqual(['Machine Learning', 'deep learning', 'kültür', 'rust', 'a'.repeat(TAG_SUGGEST_MAX_LEN)]);
  });

  it('deduplicates case-insensitively with Turkish awareness', async () => {
    const trProvider = fakeProvider(() =>
      JSON.stringify({
        tags: ['İstanbul', 'istanbul', 'Işık', 'ışık', 'işık'],
      }),
    );
    expect(await suggestNewTags(trProvider, 'İstanbul ve ışık üzerine notlar.', [], 'tr')).toEqual(['İstanbul', 'Işık', 'işık']);

    const enProvider = fakeProvider(() =>
      JSON.stringify({
        tags: ['Cooking', 'cooking', 'COOKING', 'baking'],
      }),
    );
    expect(await suggestNewTags(enProvider, 'Sourdough recipes.', [], 'en')).toEqual(['Cooking', 'baking']);
  });

  it('drops tags the page already has and preserves existing workspace tag casing', async () => {
    const provider = fakeProvider(() =>
      JSON.stringify({
        tags: ['İstanbul', 'typescript', 'yeni etiket'],
      }),
    );

    const out = await suggestNewTags(
      provider,
      'TypeScript ve İstanbul notları.',
      ['TypeScript', 'İstanbul'],
      'tr',
      undefined,
      ['istanbul'],
    );
    expect(out).toEqual(['TypeScript', 'yeni etiket']);
  });

  it('returns an empty list without calling the provider when text is empty or all private', async () => {
    let calls = 0;
    const provider = fakeProvider(() => {
      calls++;
      return '{"tags":["should-not-run"]}';
    });

    expect(await suggestNewTags(provider, '   \n\t  ', [], 'en')).toEqual([]);
    expect(await suggestNewTags(provider, '<private>only private notes</private>', [], 'en')).toEqual([]);
    expect(calls).toBe(0);
  });

  it('throws AiError on non-JSON or malformed JSON and forwards AbortSignal', async () => {
    const nonJson = fakeProvider(() => 'No tags found.');
    await expect(suggestNewTags(nonJson, 'Some content', [], 'en')).rejects.toBeInstanceOf(AiError);

    const malformed = fakeProvider(() => '{"tags": [}');
    await expect(suggestNewTags(malformed, 'Some content', [], 'en')).rejects.toBeInstanceOf(AiError);

    const ctrl = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const provider = fakeProvider((req) => {
      receivedSignal = req.signal;
      return '{"tags":["ok"]}';
    });
    expect(await suggestNewTags(provider, 'Some content', [], 'en', ctrl.signal)).toEqual(['ok']);
    expect(receivedSignal).toBe(ctrl.signal);
  });
});
