import { describe, expect, it } from 'vitest';
import { scrollKey } from '../../src/lib/scrollMemory';

describe('phone scroll memory', () => {
  it('shares one position for the notes list, whichever route shows it', () => {
    expect(scrollKey({ name: 'home' })).toBe('list');
    expect(scrollKey({ name: 'notes' })).toBe('list');
    expect(scrollKey({ name: 'workspace' })).toBe('list');
  });

  it('keeps one position per note and per screen', () => {
    expect(scrollKey({ name: 'page', id: 'a' })).toBe('page:a');
    expect(scrollKey({ name: 'page', id: 'b' })).toBe('page:b');
    expect(scrollKey({ name: 'settings', section: 'sync' })).toBe('settings');
  });

  it('leaves a note opened at a block to the editor', () => {
    expect(scrollKey({ name: 'page', id: 'a', blockId: 'x' })).toBeNull();
    expect(scrollKey({ name: 'page', id: 'a', blockPos: 0 })).toBeNull();
  });
});
