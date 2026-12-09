import type { DocNode } from './doc';

/**
 * Template variables, filled in when a page is created from a template (and for
 * daily-note templates): {{date}}, {{date:FORMAT}}, {{time}}, {{weekday}},
 * {{title}}, {{year}}, {{month}}, {{day}}, {{week}}. Unknown names are left as written.
 */

export interface TemplateContext {
  /** The moment to use for date variables (the daily note's day, or now). */
  date: Date;
  /** Title of the new page. */
  title: string;
  /** Interface language for weekday and month names. */
  lang: string;
}

export const TEMPLATE_VARIABLES = ['date', 'date:YYYY-MM-DD', 'time', 'weekday', 'title', 'year', 'month', 'day', 'week'] as const;

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO 8601 week number. */
export function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/** Formats with tokens YYYY, YY, MMMM, MMM, MM, M, DD, D, dddd, ddd, HH, mm, ww. */
export function formatDate(d: Date, format: string, lang: string): string {
  const locale = lang === 'tr' ? 'tr-TR' : 'en-US';
  const tokens: Record<string, () => string> = {
    YYYY: () => String(d.getFullYear()),
    YY: () => String(d.getFullYear()).slice(-2),
    MMMM: () => d.toLocaleDateString(locale, { month: 'long' }),
    MMM: () => d.toLocaleDateString(locale, { month: 'short' }),
    MM: () => pad(d.getMonth() + 1),
    M: () => String(d.getMonth() + 1),
    dddd: () => d.toLocaleDateString(locale, { weekday: 'long' }),
    ddd: () => d.toLocaleDateString(locale, { weekday: 'short' }),
    DD: () => pad(d.getDate()),
    D: () => String(d.getDate()),
    HH: () => pad(d.getHours()),
    mm: () => pad(d.getMinutes()),
    ww: () => pad(isoWeek(d)),
  };
  return format.replace(/YYYY|YY|MMMM|MMM|MM|M|dddd|ddd|DD|D|HH|mm|ww/g, (tok) => tokens[tok]());
}

export function fillTemplateText(text: string, ctx: TemplateContext): string {
  return text.replace(/\{\{\s*([a-z]+)(?::([^}]*))?\s*\}\}/gi, (whole, rawName: string, arg?: string) => {
    const name = rawName.toLowerCase();
    const d = ctx.date;
    switch (name) {
      case 'date':
        return arg?.trim() ? formatDate(d, arg.trim(), ctx.lang) : formatDate(d, 'YYYY-MM-DD', ctx.lang);
      case 'time':
        return formatDate(d, 'HH:mm', ctx.lang);
      case 'weekday':
        return formatDate(d, 'dddd', ctx.lang);
      case 'title':
        return ctx.title;
      case 'year':
        return String(d.getFullYear());
      case 'month':
        return formatDate(d, 'MMMM', ctx.lang);
      case 'day':
        return String(d.getDate());
      case 'week':
        return String(isoWeek(d));
      default:
        return whole;
    }
  });
}

/** Returns a copy of `doc` with variables filled in text nodes and in node attributes that hold text. */
export function fillTemplate(doc: DocNode, ctx: TemplateContext): DocNode {
  const walk = (node: DocNode): DocNode => {
    const out: DocNode = { ...node };
    if (typeof node.text === 'string' && node.text.includes('{{')) out.text = fillTemplateText(node.text, ctx);
    if (node.attrs && (node.type === 'bookmark' || node.type === 'diagram')) {
      out.attrs = Object.fromEntries(Object.entries(node.attrs).map(([k, v]) => [k, typeof v === 'string' && v.includes('{{') ? fillTemplateText(v, ctx) : v]));
    }
    if (node.content) out.content = node.content.map(walk);
    return out;
  };
  return walk(doc);
}

/** Title for a page made from a template: variables filled, the word "template" dropped. */
export function titleFromTemplate(templateTitle: string, ctx: Omit<TemplateContext, 'title'>): string {
  return fillTemplateText(templateTitle.replace(/template|şablon\p{L}*/iu, '').replace(/\s{2,}/g, ' ').trim(), { ...ctx, title: '' }).trim();
}
