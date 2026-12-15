import { describe, expect, it } from 'vitest';
import { BIP39_ENGLISH } from '../../src/core/sync/bip39-english';
import {
  bytesToSyncCode,
  canonicalSyncCode,
  generateSyncCode,
  InvalidSyncCodeError,
  isValidSyncCode,
  splitSyncCode,
  syncCodeToBytes,
} from '../../src/core/sync/syncCode';

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

// 256-bit vectors from the reference BIP39 test set (trezor/python-mnemonic vectors.json).
const VECTORS: [string, string][] = [
  ['00'.repeat(32), `${'abandon '.repeat(23)}art`],
  ['7f'.repeat(32), 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title'],
  ['80'.repeat(32), 'letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless'],
  ['ff'.repeat(32), `${'zoo '.repeat(23)}vote`],
  ['68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c', 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length'],
  ['9f6a2878b2520799a44ef18bc7df394e7061a224d2c33cd015b157d746869863', 'panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside'],
];

async function reason(input: string) {
  try {
    await syncCodeToBytes(input);
    return 'valid';
  } catch (e) {
    return (e as InvalidSyncCodeError).reason;
  }
}

describe('sync code', () => {
  it('uses the standard BIP39 English list', () => {
    expect(BIP39_ENGLISH.length).toBe(2048);
    expect(new Set(BIP39_ENGLISH).size).toBe(2048);
    expect(new Set(BIP39_ENGLISH.map((w) => w.slice(0, 4))).size).toBe(2048);
    expect([BIP39_ENGLISH[0], BIP39_ENGLISH[2047]]).toEqual(['abandon', 'zoo']);
  });

  it('matches the BIP39 test vectors in both directions', async () => {
    for (const [entropy, words] of VECTORS) {
      expect(await bytesToSyncCode(hex(entropy))).toBe(words);
      expect(toHex(await syncCodeToBytes(words))).toBe(entropy);
    }
  });

  it('makes a new random 24-word code each time', async () => {
    const a = await generateSyncCode();
    const b = await generateSyncCode();
    expect(a.split(' ').length).toBe(24);
    expect(a).not.toBe(b);
    expect(await isValidSyncCode(a)).toBe(true);
  });

  it('accepts the code typed loosely: capitals, numbering, line breaks and four-letter words', async () => {
    const [, words] = VECTORS[4];
    const typed = words
      .split(' ')
      .map((w, i) => `${i + 1}) ${i % 2 ? w.toUpperCase() : w.slice(0, 4)}`)
      .join(',\n');
    expect(splitSyncCode(typed).length).toBe(24);
    expect(await canonicalSyncCode(typed)).toBe(words);
  });

  it('tells a missing word, an unknown word and a wrong word apart', async () => {
    const words = VECTORS[4][1].split(' ');
    expect(await reason(words.slice(1).join(' '))).toBe('count');
    expect(await reason([...words.slice(0, 23), 'lengthh'].join(' '))).toBe('word');
    expect(await reason([...words.slice(0, 23), 'qqqq'].join(' '))).toBe('word');
    // Two words swapped: every word exists, but the checksum no longer matches.
    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    expect(await reason(swapped.join(' '))).toBe('checksum');
    expect(await canonicalSyncCode(swapped.join(' '))).toBeNull();
  });
});
