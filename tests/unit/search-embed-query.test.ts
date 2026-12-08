import { describe, expect, it } from 'vitest';
import { sanitizeEmbeddingQuery } from '../../src/features/search/SearchPage';

describe('sanitizeEmbeddingQuery', () => {
  it('leaves normal queries intact', () => {
    expect(sanitizeEmbeddingQuery('quarterly budget notes')).toBe('quarterly budget notes');
  });

  it('strips inline and case-insensitive private spans', () => {
    expect(sanitizeEmbeddingQuery('project <private>api-key-123</private> roadmap')).toBe('project roadmap');
    expect(sanitizeEmbeddingQuery('<PRIVATE>secret</PRIVATE> summary')).toBe('summary');
  });

  it('handles nested private spans with a depth counter', () => {
    const query = 'before <private>outer <private>inner</private> still secret</private> after';
    expect(sanitizeEmbeddingQuery(query)).toBe('before after');
  });

  it('hides the remainder when a private span is unclosed', () => {
    expect(sanitizeEmbeddingQuery('visible <private>unclosed secret')).toBe('visible');
    expect(sanitizeEmbeddingQuery('visible <private>outer <private>inner</private> still unclosed')).toBe('visible');
  });

  it('returns an empty string when nothing remains so callers fall back to local search', () => {
    expect(sanitizeEmbeddingQuery('<private>only secret</private>')).toBe('');
    expect(sanitizeEmbeddingQuery('   <private>unclosed secret')).toBe('');
    expect(sanitizeEmbeddingQuery('   ')).toBe('');
  });

  it('caps the sanitized query at 500 characters after removing private spans', () => {
    const long = 'a'.repeat(400) + ' <private>' + 's'.repeat(300) + '</private> ' + 'b'.repeat(200);
    const result = sanitizeEmbeddingQuery(long);
    expect(result.length).toBe(500);
    expect(result).not.toContain('s');
    expect(result.startsWith('a'.repeat(400) + ' b')).toBe(true);
  });
});
