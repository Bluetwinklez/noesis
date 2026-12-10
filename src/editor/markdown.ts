import { marked } from 'marked';
import TurndownService from 'turndown';
// @ts-expect-error -- package ships without types
import { gfm } from 'turndown-plugin-gfm';
import DOMPurify from 'dompurify';
import { PAGE_LINK_PREFIX } from '../core/doc';

/**
 * Heuristic used on paste: true when plain text carries block-level markdown
 * (headings, lists, quotes, fences, tables) that should become real blocks.
 * Inline-only syntax such as a lone *word* is left as typed text.
 */
export function looksLikeMarkdown(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2 && !/^#{1,6}\s/.test(text)) return false;
  const block = /^(#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|>\s?|```|\|.*\|\s*$|\s*[-*+]\s\[[ xX]\]\s)/;
  return lines.filter((l) => block.test(l)).length >= 1 && lines.some((l) => l.trim().length > 0);
}

const PURIFY = {
  ADD_ATTR: ['data-type', 'data-checked'],
  FORBID_TAGS: ['style', 'script', 'iframe', 'form'],
  // DOMPurify's default list plus the app's own internal schemes (page links, stored images).
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|noesis|attachment):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
};

/** Sanitizes untrusted HTML (e.g. a clipped web page) before it is turned into a document. */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, { ...PURIFY, FORBID_TAGS: [...PURIFY.FORBID_TAGS, 'nav', 'button', 'input', 'select', 'textarea', 'svg', 'video', 'audio', 'object', 'embed'] });
}

/** Markdown → sanitized HTML that the editor can load. Task lists become Tiptap task lists. */
export function markdownToHtml(md: string): string {
  const raw = marked.parse(md, { async: false, gfm: true, breaks: false }) as string;
  const clean = DOMPurify.sanitize(raw, PURIFY);
  if (typeof DOMParser === 'undefined') return clean;
  const doc = new DOMParser().parseFromString(`<body>${clean}</body>`, 'text/html');
  doc.querySelectorAll('ul').forEach((ul) => {
    const items = Array.from(ul.children).filter((c) => c.tagName === 'LI');
    if (!items.length || !items.every((li) => li.querySelector(':scope > input[type=checkbox], :scope > p > input[type=checkbox]'))) return;
    ul.setAttribute('data-type', 'taskList');
    for (const li of items) {
      const box = li.querySelector('input[type=checkbox]') as HTMLInputElement;
      li.setAttribute('data-type', 'taskItem');
      li.setAttribute('data-checked', box.hasAttribute('checked') ? 'true' : 'false');
      box.remove();
    }
  });
  // Math: $$...$$ blocks and $...$ inline
  return doc.body.innerHTML
    .replace(/<p>\$\$([\s\S]+?)\$\$<\/p>/g, (_m, l) => `<div data-type="block-math" data-latex="${escapeAttr(l.trim())}"></div>`)
    .replace(/(^|[^\\$])\$([^$\n]{1,200}?)\$/g, (_m, pre, l) => `${pre}<span data-type="inline-math" data-latex="${escapeAttr(l)}"></span>`);
}

/** Keep private Markdown opaque during HTML parsing, then restore it as literal editor text. */
export function privateMarkdownToHtml(md: string): string {
  if (!/<\/?private>/i.test(md)) return markdownToHtml(md);
  const spans: string[] = [];
  const parts: string[] = [];
  const prefix = `noesisprivatemarker${globalThis.crypto.randomUUID().replace(/-/g, '')}x`;
  let cursor = 0;
  let start = 0;
  let depth = 0;
  const protect = (end: number) => {
    parts.push(md.slice(cursor, start), `${prefix}${spans.length}x`);
    spans.push(md.slice(start, end));
    cursor = end;
  };
  for (const marker of md.matchAll(/<\/?private>/gi)) {
    if (depth === 0) start = marker.index;
    if (marker[0][1] !== '/') depth++;
    else if ((depth = Math.max(0, depth - 1)) === 0) protect(marker.index + marker[0].length);
  }
  if (depth) protect(md.length);
  if (!spans.length) return markdownToHtml(md);
  parts.push(md.slice(cursor));

  const html = markdownToHtml(parts.join(''));
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const re = new RegExp(`${prefix}(\\d+)x`, 'g');
  const restored = new Set<number>();
  while (walker.nextNode()) {
    const node = walker.currentNode;
    node.textContent = node.textContent!.replace(re, (_marker, rawIndex: string) => {
      const index = Number(rawIndex);
      restored.add(index);
      return spans[index];
    });
  }
  // HTML, link destinations and math can consume a placeholder without creating
  // a text node. Keep the proposal as plain text in that case.
  if (restored.size !== spans.length || doc.body.innerHTML.includes(prefix)) {
    const plain = doc.createDocumentFragment();
    for (const line of md.split(/\r?\n/)) {
      const p = doc.createElement('p');
      p.textContent = line;
      plain.appendChild(p);
    }
    doc.body.replaceChildren(plain);
  }
  return doc.body.innerHTML;
}

function escapeAttr(s: string) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

let td: TurndownService | null = null;
/** Footnotes met during the current conversion (turndown rules run in document order). */
let footnotes: string[] = [];
function turndown(): TurndownService {
  if (td) return td;
  td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
  td.use(gfm);
  td.addRule('tableOfContents', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'table-of-contents',
    replacement: () => '\n\n<div data-type="table-of-contents">Table of contents</div>\n\n',
  });
  td.addRule('taskItem', {
    filter: (n) => n.nodeName === 'LI' && (n as HTMLElement).getAttribute('data-type') === 'taskItem',
    replacement: (content, n) => `- [${(n as HTMLElement).getAttribute('data-checked') === 'true' ? 'x' : ' '}] ${content.trim().replace(/\n+/g, ' ')}\n`,
  });
  td.addRule('taskList', {
    filter: (n) => n.nodeName === 'UL' && (n as HTMLElement).getAttribute('data-type') === 'taskList',
    replacement: (content) => `\n${content}\n`,
  });
  td.addRule('callout', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'callout',
    replacement: (content) => `\n${content.trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`,
  });
  td.addRule('mathBlock', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'block-math',
    replacement: (_c, n) => `\n$$${(n as HTMLElement).getAttribute('data-latex')}$$\n`,
  });
  td.addRule('mathInline', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'inline-math',
    replacement: (_c, n) => `$${(n as HTMLElement).getAttribute('data-latex')}$`,
  });
  td.addRule('mention', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'page-mention',
    replacement: (content, n) => `[${content}](${PAGE_LINK_PREFIX}${(n as HTMLElement).getAttribute('data-id')})`,
  });
  td.addRule('pageEmbed', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'page-embed',
    replacement: (_content, n) => {
      const id = (n as HTMLElement).getAttribute('data-id');
      const block = (n as HTMLElement).getAttribute('data-block');
      const label = ((n as HTMLElement).textContent?.trim() || 'page') + (block ? `#^${block}` : '');
      return id ? `

![[${label}]](${PAGE_LINK_PREFIX}${id}${block ? `#${block}` : ''})

` : '';
    },
  });
  td.addRule('footnote', {
    filter: (n) => n.nodeName === 'SUP' && (n as HTMLElement).getAttribute('data-type') === 'footnote',
    replacement: (_c, n) => {
      footnotes.push(((n as HTMLElement).getAttribute('data-text') ?? '').replace(/\s+/g, ' ').trim());
      return `[^${footnotes.length}]`;
    },
  });
  td.addRule('footnoteList', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'footnotes',
    replacement: () => '',
  });
  td.addRule('bookmark', {
    filter: (n) => (n as HTMLElement).getAttribute?.('data-type') === 'bookmark',
    replacement: (content, n) => `\n[${content || (n as HTMLElement).getAttribute('data-url')}](${(n as HTMLElement).getAttribute('data-url')})\n`,
  });
  td.addRule('details', {
    filter: ['details'],
    replacement: (content) => `\n${content}\n`,
  });
  return td;
}

export function htmlToMarkdown(html: string): string {
  footnotes = [];
  let md = turndown().turndown(html).replace(/\n{3,}/g, '\n\n').trim() + '\n';
  if (footnotes.length) md += '\n' + footnotes.map((t, i) => `[^${i + 1}]: ${t}`).join('\n') + '\n';
  footnotes = [];
  return md;
}

export function standaloneHtml(title: string, bodyHtml: string): string {
  const safeTitle = title.replace(/</g, '&lt;');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
body{font-family:'Segoe UI',system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 24px;line-height:1.65;color:#23211d}
h1,h2,h3{line-height:1.25}pre{background:#f3f1ec;padding:12px;border-radius:8px;overflow:auto}code{font-family:Consolas,monospace}
blockquote{border-left:3px solid #ddd;margin:0;padding-left:14px;color:#555}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px 10px}
img{max-width:100%}[data-type=callout]{background:#eef4ff;border:1px solid #cfe0ff;border-radius:8px;padding:10px 14px}
ul[data-type=taskList]{list-style:none;padding-left:4px}li[data-checked=true]{text-decoration:line-through;color:#999}
li[data-type=taskItem]::before{content:'☐ '}li[data-checked=true]::before{content:'☑ '}
@media print{body{margin:0}}
</style></head><body><h1>${safeTitle}</h1>
${bodyHtml}
</body></html>`;
}

/** Prints HTML through the system print dialog (Save as PDF on Windows). */
export function printHtml(html: string) {
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => iframe.remove(), 2000);
  }, 300);
}
