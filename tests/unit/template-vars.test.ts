import { describe, expect, it } from 'vitest';
import { fillTemplate, fillTemplateText, formatDate, isoWeek, titleFromTemplate } from '../../src/core/template-vars';
import { docFromParagraphs, type DocNode } from '../../src/core/doc';
import { ensureDailyNote } from '../../src/features/daily-notes/daily';
import { memoryStore } from '../helpers';

const date = new Date(2026, 11, 10, 9, 5); // Thursday 10 December 2026, 09:05

describe('template variables', () => {
  it('fills dates, times, titles and custom date formats', () => {
    const ctx = { date, title: 'Weekly review', lang: 'en' };
    expect(fillTemplateText('{{date}} {{time}} {{weekday}}', ctx)).toBe('2026-12-10 09:05 Thursday');
    expect(fillTemplateText('# {{ title }} ({{year}}, week {{week}})', ctx)).toBe('# Weekly review (2026, week 50)');
    expect(fillTemplateText('{{date:DD.MM.YYYY}} · {{date:dddd D MMMM}}', ctx)).toBe('10.12.2026 · Thursday 10 December');
    expect(fillTemplateText('{{month}} {{day}}', ctx)).toBe('December 10');
  });

  it('uses Turkish names and leaves unknown variables alone', () => {
    const ctx = { date, title: 'x', lang: 'tr' };
    expect(fillTemplateText('{{weekday}}, {{date:D MMMM YYYY}}', ctx)).toBe('Perşembe, 10 Aralık 2026');
    expect(fillTemplateText('{{unknown}} {{ notavar:1 }} {single}', ctx)).toBe('{{unknown}} {{ notavar:1 }} {single}');
  });

  it('computes ISO weeks across year boundaries', () => {
    expect(isoWeek(new Date(2026, 0, 1))).toBe(1);
    expect(isoWeek(new Date(2027, 0, 1))).toBe(53);
    expect(formatDate(new Date(2026, 0, 5), 'ww', 'en')).toBe('02');
  });

  it('fills every text node without changing the template document', () => {
    const tpl: DocNode = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Notes for {{date}}' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Page: ' }, { type: 'text', marks: [{ type: 'bold' }], text: '{{title}}' }] },
      ],
    };
    const out = fillTemplate(tpl, { date, title: 'Standup', lang: 'en' });
    expect(out.content?.[0].content?.[0].text).toBe('Notes for 2026-12-10');
    expect(out.content?.[1].content?.[1]).toEqual({ type: 'text', marks: [{ type: 'bold' }], text: 'Standup' });
    expect(tpl.content?.[0].content?.[0].text).toBe('Notes for {{date}}');
  });

  it('builds titles from template names', () => {
    expect(titleFromTemplate('Meeting template', { date, lang: 'en' })).toBe('Meeting');
    expect(titleFromTemplate('Toplantı şablonu {{date}}', { date, lang: 'tr' })).toBe('Toplantı 2026-12-10');
  });

  it('fills daily-note templates with the day of the note, not today', async () => {
    const repos = await memoryStore();
    const ws = (await repos.workspaces.create('Main')).id;
    const tpl = await repos.pages.create({ workspaceId: ws, title: 'Daily template', content: docFromParagraphs(['Plan for {{weekday}} {{date}}']), isTemplate: true });
    const page = await ensureDailyNote(repos, ws, new Date(2026, 4, 1), { format: 'iso', lang: 'en', templateId: tpl.id });
    expect(page.content_text).toContain('Plan for Friday 2026-05-01');
  });
});
