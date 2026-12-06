/**
 * Minimal DOM for the Node MCP sidecar.
 *
 * The page serializers (Markdown ⇄ HTML ⇄ TipTap JSON) and DOMPurify need a DOM. The desktop app
 * has one (WebView2); plain Node does not, which makes `DOMPurify.sanitize` undefined. jsdom
 * provides one. This module must be imported BEFORE any module that loads DOMPurify or TipTap,
 * because those look for `window` when they are evaluated.
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const g = globalThis as Record<string, unknown>;
const w = dom.window as unknown as Record<string, unknown>;

for (const key of [
  'window',
  'document',
  'DOMParser',
  'XMLSerializer',
  'Node',
  'NodeFilter',
  'Element',
  'HTMLElement',
  'HTMLAnchorElement',
  'HTMLImageElement',
  'Text',
  'Comment',
  'DocumentFragment',
  'Range',
  'Selection',
  'MutationObserver',
  'getComputedStyle',
]) {
  if (g[key] === undefined) g[key] = key === 'window' ? dom.window : w[key];
}
