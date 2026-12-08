// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdown, sanitizeAiHtml } from '../../src/features/ai/AiPreview';
import { answerHtml } from '../../src/features/notebooks/EvidenceAnswer';
import type { Citation } from '../../src/core/types';

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('AI Markdown resource sanitization', () => {
  it('removes remote http(s) and protocol-relative images while keeping text and clickable links', () => {
    const md = [
      'Hello [Noesis](https://example.com/docs).',
      '![tracker](https://evil.example/pixel.png)',
      '![http-img](http://evil.example/a.gif)',
      '![proto-rel](//evil.example/b.png)',
    ].join('\n\n');

    const html = renderMarkdown(md);
    const doc = new DOMParser().parseFromString(html, 'text/html');

    expect(doc.querySelectorAll('img')).toHaveLength(0);
    expect(html).not.toContain('evil.example');

    const link = doc.querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://example.com/docs');
    expect(link?.textContent).toBe('Noesis');
  });

  it('removes raw HTML remote images, srcset, and auto-loading media/embed elements', () => {
    const raw = [
      '<p>Before</p>',
      '<img src="  HTTPS://evil.example/upper.png" alt="x">',
      '<img srcset="https://evil.example/1x.png 1x">',
      '<video src="https://evil.example/v.mp4" poster="https://evil.example/p.jpg"><source src="https://evil.example/s.mp4"></video>',
      '<audio src="https://evil.example/a.mp3"></audio>',
      '<iframe src="https://evil.example/frame"></iframe>',
      '<link rel="stylesheet" href="https://evil.example/style.css">',
      '<a href="https://example.com" ping="https://evil.example/ping">Click</a>',
      '<p style="background:url(https://evil.example/bg.png)">Styled</p>',
    ].join('');

    const html = sanitizeAiHtml(raw);
    const doc = new DOMParser().parseFromString(html, 'text/html');

    expect(doc.querySelectorAll('img, source, video, audio, iframe, link')).toHaveLength(0);
    expect(html).not.toContain('evil.example');

    const link = doc.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.hasAttribute('ping')).toBe(false);
    expect(doc.body.textContent).toContain('Before');
    expect(doc.body.textContent).toContain('Styled');
  });

  it('keeps local data: images', () => {
    const html = sanitizeAiHtml(`<p>Diagram:</p><img src="${TINY_PNG}" alt="local">`);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const img = doc.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe(TINY_PNG);
  });

  it('strips remote auto-loading elements in EvidenceAnswer while preserving citations and links', () => {
    const citations: Citation[] = [
      {
        n: 1,
        sourceId: 'src-1',
        sourceTitle: 'Paper',
        chunkId: 10,
        pageNumber: 2,
        charStart: 0,
        charEnd: 20,
        excerpt: 'Supported claim.',
      },
    ];
    const md = 'Claim supported [1]. See [site](https://example.com). ![track](https://evil.example/px.png) <iframe src="https://evil.example/f"></iframe>';
    const html = answerHtml(md, citations, 'en', 'Uncited', (c) => c.sourceTitle);
    const doc = new DOMParser().parseFromString(html, 'text/html');

    expect(doc.querySelectorAll('img, iframe')).toHaveLength(0);
    expect(html).not.toContain('evil.example');
    expect(doc.querySelector('button[data-citation="1"]')).not.toBeNull();
    expect(doc.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
  });
});
