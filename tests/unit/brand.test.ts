import { describe, expect, it } from 'vitest';
import { appName, brandText } from '../../src/lib/brand';
import { dictionaries, type Lang } from '../../src/i18n';

const ios = (key: string, text: string, lang = 'en') => brandText(key, text, lang, appName('ios'));

describe('app name', () => {
  it('is Anthracite only on the iPhone', () => {
    expect(appName('ios')).toBe('Anthracite');
    for (const p of ['android', 'windows', undefined]) expect(appName(p)).toBe('Noesis');
    expect(brandText('app.name', 'Noesis', 'en', appName('android'))).toBe('Noesis');
  });

  it('keeps names shared with the PC', () => {
    expect(ios('sync.introPhone', 'On the phone, Noesis reads the same "Noesis Sync" folder.')).toBe('On the phone, Anthracite reads the same "Noesis Sync" folder.');
    expect(ios('sync.switchOnePc', 'Update Noesis on them first.')).toBe('Update Noesis on them first.');
    expect(ios('import.title', 'Import (Noesis export)')).toBe('Import (Noesis export)');
  });

  it('uses Turkish endings that fit the name', () => {
    expect(ios('onb.welcome', "Noesis'e hoş geldin", 'tr')).toBe("Anthracite'a hoş geldin");
    expect(ios('sync.od.notConfigured', 'OneDrive girişi Noesis’in bu sürümünde', 'tr')).toBe('OneDrive girişi Anthracite’ın bu sürümünde');
  });

  it('covers every ending used in the Turkish texts', () => {
    for (const lang of ['en', 'tr'] as Lang[])
      for (const [key, text] of Object.entries(dictionaries[lang])) {
        const out = ios(key, text, lang);
        if (lang === 'tr') expect(out, key).not.toMatch(/Anthracite['’](?!(?:ı|a|ın|ta|tan)(?!\p{L}))\p{L}/u);
      }
  });
});
