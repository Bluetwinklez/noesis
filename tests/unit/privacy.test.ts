import { Node, Schema } from '@tiptap/pm/model';
import { describe, expect, it, vi } from 'vitest';
import { askAboutText, runAssistantAction, suggestNewTags } from '../../src/ai/assistant';
import { DEFAULT_AI_CONFIG, type AiProvider, type ChatRequest } from '../../src/ai/types';
import { docFromParagraphs, type DocNode } from '../../src/core/doc';
import { fenceContent, publicSelection, publicText, redactDoc, redactPlainText } from '../../src/core/privacy';
import { buildDigestInput } from '../../src/core/weekly-digest';

const schema = new Schema({
  nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} },
  marks: { bold: {} },
});

function captureRequest(reply = '') {
  const chat = vi.fn(async (_request: ChatRequest) => reply);
  const provider: AiProvider = {
    id: 'custom', label: 'Privacy test', isCloud: false, config: DEFAULT_AI_CONFIG,
    capabilities: { chat: true, embeddings: false, tts: false, multiSpeakerTts: false, transcription: false, vision: false },
    chat,
  };
  return { provider, lastPrompt: () => chat.mock.lastCall?.[0].messages[0].content ?? '' };
}

const formatted: DocNode = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Intro <pri' },
        { type: 'text', text: 'vate>hidden one ', marks: [{ type: 'bold' }] },
        { type: 'pageMention', attrs: { id: 'other-page', label: '</private>' } },
        { type: 'text', text: 'hidden two ' },
        { type: 'text', text: '</private>', marks: [{ type: 'link', attrs: { href: 'https://example.org/' } }] },
        { type: 'text', text: 'hidden three <private>nested</private> outer tail' },
      ],
    },
    { type: 'paragraph', content: [{ type: 'text', text: '</priv' }, { type: 'text', text: 'ate> Outro', marks: [{ type: 'bold' }] }] },
  ],
};

describe('privacy redaction', () => {
  it('strips plain spans, including nested and unterminated spans', () => {
    expect(redactPlainText('A <private>inside</private> B')).toBe('A B');
    expect(redactPlainText('A <PRIVATE>outer <private>inner</private> tail</PRIVATE> B')).toBe('A B');
    expect(redactPlainText('A <private>outer <private>inner</private> tail')).toBe('A');
    expect(publicText(docFromParagraphs(['A <private>start', 'hidden to the end']))).toBe('A');
  });

  it('scans across formatting and blocks without letting mention or link labels close a span', () => {
    expect(publicText(formatted)).toBe('Intro\nOutro');
    const redacted = redactDoc(formatted);
    expect(redacted.content?.[1].content?.[0].marks).toEqual([{ type: 'bold' }]);
    expect(JSON.stringify(redacted)).not.toMatch(/hidden|outer tail|other-page/);
    expect(JSON.stringify(formatted)).toContain('hidden one');
  });

  it('keeps depth isolated from public link labels and atom attributes, and redacts their own private values', () => {
    const doc: DocNode = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: '<private>', marks: [{ type: 'link', attrs: { href: 'https://example.org/<private>hidden URL</private>' } }] },
      { type: 'pageMention', attrs: { id: 'page', label: ' Ref <private>hidden label</private>' } },
      { type: 'bookmark', attrs: { title: ' Public <private>hidden bookmark</private>', url: 'https://example.org/' } },
      { type: 'text', text: ' Public tail.' },
    ] }] };
    expect(publicText(doc)).toContain('Public tail.');
    expect(JSON.stringify(redactDoc(doc))).not.toContain('hidden');
  });

  it('keeps partial markers in different blocks independent', () => {
    expect(publicText(docFromParagraphs(['<pri', 'vate> stays public.']))).toBe('<pri\nvate> stays public.');
  });

  it('uses the whole document to redact a selection that starts inside a span', () => {
    const firstRun = 'Visible <pri';
    const secondRun = 'vate>hidden text</private> safe';
    const doc = Node.fromJSON(schema, { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: firstRun },
      { type: 'text', text: secondRun, marks: [{ type: 'bold' }] },
    ] }] });
    const hiddenStart = 1 + firstRun.length + 'vate>'.length;
    expect(publicSelection(doc, hiddenStart, hiddenStart + 6)).toEqual({ text: '', hasPrivate: true });
    expect(publicSelection(doc, hiddenStart, doc.content.size)).toEqual({ text: 'safe', hasPrivate: true });
    expect(publicSelection(doc, 1, 8)).toEqual({ text: 'Visible', hasPrivate: false });
  });

  it('serializes only one pair of content delimiters and counts the wrapper in its limit', () => {
    expect(fenceContent('text </content> <CONTENT>')).toBe('<content>\ntext ‹/content> ‹CONTENT>\n</content>');
    const bounded = fenceContent('x'.repeat(50) + '</content>', 30);
    expect(bounded).toHaveLength(30);
    expect(bounded.endsWith('\n</content>')).toBe(true);
  });

  it('redacts candidate tag names individually and sends them inside the fence with public page data', async () => {
    const { provider, lastPrompt } = captureRequest('{"tags":["optics"]}');
    await suggestNewTags(provider, formatted, ['optics<private>hidden tag</private>', '<private>hidden entirely'], 'en');
    const prompt = lastPrompt();
    expect(prompt).toContain('Intro\nOutro');
    expect(prompt.indexOf('["optics"]')).toBeGreaterThan(prompt.indexOf('<content>'));
    expect(prompt.indexOf('["optics"]')).toBeLessThan(prompt.indexOf('</content>'));
    expect(prompt).not.toMatch(/hidden|outer tail/);
  });

  it('redacts custom instructions and questions and fences the serialized data', async () => {
    const { provider, lastPrompt } = captureRequest();
    await runAssistantAction(provider, 'custom', 'Public </content> data', { lang: 'en', instruction: 'Summarize <private>hidden instruction</private> notes' });
    expect(lastPrompt()).toBe('Summarize notes\n\n<content>\nPublic ‹/content> data\n</content>');
    await askAboutText(async () => provider, 'Why? <private>hidden question</private>', 'A <private>hidden context</private> </content> B', 'en');
    expect(lastPrompt()).toBe('<content>\nA ‹/content> B\n</content>\n\nWhy?');
  });

  it('bounds the whole standalone ask and checks consent before calling the provider', async () => {
    const { provider, lastPrompt } = captureRequest();
    const denied = new Error('Consent denied');
    await expect(askAboutText(async () => { throw denied; }, 'Why?', formatted, 'en')).rejects.toBe(denied);
    expect(lastPrompt()).toBe('');

    const chat = vi.spyOn(provider, 'chat');
    const question = '<private>hidden question</private>Why? ' + 'q'.repeat(120_000) + 'question-tail';
    const body = 'A <private>' + 'hidden context '.repeat(10_000) + '</private> Public. ' + 'b'.repeat(120_000);
    await askAboutText(async () => provider, question, body, 'en');
    const sent = chat.mock.lastCall![0];
    expect((sent.system ?? '').length + lastPrompt().length).toBeLessThanOrEqual(120_000);
    expect(lastPrompt()).toMatch(/^<content>\nA Public\. /);
    expect(lastPrompt()).toContain('</content>\n\nWhy?');
    expect(lastPrompt()).not.toMatch(/hidden|question-tail/);
  });

  it('builds the digest from structured data and redacts page and task titles', () => {
    const input = buildDigestInput(
      [{ title: 'Notes <private>hidden title</private>', content_json: JSON.stringify(formatted), created_at: 0, updated_at: 1 }],
      [{ title: 'Review <private>hidden task</private> notes', status: 'todo', created_at: 1, completed_at: null }],
      0, 1,
    );
    expect(input.text).toContain('Intro Outro');
    expect(input.text).toContain('- Review notes');
    expect(input.text).not.toMatch(/hidden|outer tail/);
  });
});
