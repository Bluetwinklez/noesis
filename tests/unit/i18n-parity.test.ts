import { describe, expect, it } from 'vitest';
import { en } from '../../src/i18n/en';
import { tr } from '../../src/i18n/tr';
import { translate } from '../../src/i18n';
import type { PipelineStage } from '../../src/core/types';

/** Extract unique placeholder variable names from `{name}` and `{n|one|many}` tokens. */
function placeholders(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\{(\w+)(?:\|[^|}]*\|[^}]*)?\}/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

describe('i18n en/tr parity', () => {
  it('en and tr define the exact same set of keys', () => {
    const enKeys = Object.keys(en).sort();
    const trKeys = Object.keys(tr).sort();
    expect(trKeys).toEqual(enKeys);
  });

  it('every key has a non-empty translation in both en and tr', () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(en[key].trim().length, `en['${key}'] should not be empty`).toBeGreaterThan(0);
      expect(tr[key].trim().length, `tr['${key}'] should not be empty`).toBeGreaterThan(0);
    }
  });

  it('every key uses the exact same placeholder names in en and tr', () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(placeholders(tr[key]), `placeholder mismatch for '${key}'`).toEqual(placeholders(en[key]));
    }
  });

  it('defines en and tr labels for every source pipeline stage', () => {
    const stages: PipelineStage[] = ['import', 'validation', 'extraction', 'normalization', 'chunking', 'embedding', 'indexing', 'done'];
    for (const stage of stages) {
      const key = `src.stage.${stage}` as keyof typeof en;
      expect(en[key]).toBe(stage);
      expect(tr[key].trim().length).toBeGreaterThan(0);
    }
    expect(translate('en', 'src.pipelineStage', { stage: translate('en', 'src.stage.extraction') })).toBe('Pipeline stage extraction');
    expect(translate('tr', 'src.pipelineStage', { stage: translate('tr', 'src.stage.extraction') })).toBe('İşlem aşaması: metin çıkarma');
  });
});
