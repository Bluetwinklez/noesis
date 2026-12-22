import { describe, expect, it } from 'vitest';
import jsQR from 'jsqr';
import { encodeQr, qrCodewords, QrTooLongError, type QrCode } from '../../src/lib/qr';
import { generateSyncCode, RELAY_QR_PREFIX, SYNC_QR_PREFIX, syncCodeFromQr, syncCodeQrText } from '../../src/core/sync/syncCode';

const CODE = 'hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length';

/** Draws the symbol (with a 4-module quiet zone) as RGBA pixels and reads it back with jsQR. */
function decode(qr: QrCode, scale = 4): string | null {
  const side = (qr.size + 8) * scale;
  const px = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < qr.size; y++)
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++)
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + 4) * scale + dy) * side + (x + 4) * scale + dx) * 4;
          px[i] = px[i + 1] = px[i + 2] = 0;
        }
    }
  return jsQR(px, side, side, { inversionAttempts: 'dontInvert' })?.data ?? null;
}

describe('QR encoder', () => {
  it('matches the published HELLO WORLD 1-M codewords', () => {
    const { version, data, codewords } = qrCodewords('HELLO WORLD');
    expect(version).toBe(1);
    expect(data).toEqual([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]);
    expect(codewords.slice(16)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it('produces symbols a QR reader decodes, in every mask', () => {
    for (let mask = 0; mask < 8; mask++) expect(decode(encodeQr('HELLO WORLD', { mask }))).toBe('HELLO WORLD');
  });

  it('decodes alphanumeric and UTF-8 text across versions, including ones with version information', () => {
    const samples = [
      'A',
      'NOESIS SYNC ' + 'ABCD '.repeat(23) + 'ABCD',
      'Çalışma notları: şöyle, böyle. ' + 'x'.repeat(120),
      'HTTPS://EXAMPLE.COM/' + 'Z'.repeat(400),
      'é'.repeat(300),
    ];
    const versions = new Set<number>();
    for (const text of samples) {
      const qr = encodeQr(text);
      versions.add(qr.version);
      expect(qr.size).toBe(qr.version * 4 + 17);
      expect(decode(qr)).toBe(text);
    }
    expect(Math.max(...versions)).toBeGreaterThanOrEqual(10);
  });

  it('refuses text that no QR version holds', () => {
    expect(() => encodeQr('x'.repeat(3000))).toThrow(QrTooLongError);
  });
});

describe('sync code QR', () => {
  it('holds the four-letter word starts in a small symbol and reads back as the full code', async () => {
    const text = await syncCodeQrText(CODE);
    expect(text.startsWith(SYNC_QR_PREFIX)).toBe(true);
    expect(text).toMatch(/^[A-Z ]+$/);
    const qr = encodeQr(text);
    expect(qr.version).toBeLessThanOrEqual(7);
    const scanned = decode(qr);
    expect(scanned).toBe(text);
    expect(await syncCodeFromQr(scanned!)).toEqual({ code: CODE, place: 'folder' });
  });

  it('tells a sync server code from a folder code, which older apps wrote and must still work', async () => {
    const old = 'NOESIS SYNC ' + CODE.split(' ').map((w) => w.slice(0, 4).toUpperCase()).join(' ');
    expect(await syncCodeQrText(CODE)).toBe(old);
    expect(await syncCodeFromQr(old)).toEqual({ code: CODE, place: 'folder' });
    const text = await syncCodeQrText(CODE, 'relay');
    expect(text.startsWith(RELAY_QR_PREFIX)).toBe(true);
    // An earlier Noesis looks for this prefix and says "not a sync code" when it is missing.
    expect(text.startsWith(SYNC_QR_PREFIX.trim())).toBe(false);
    const qr = encodeQr(text);
    expect(qr.version).toBeLessThanOrEqual(7);
    expect(await syncCodeFromQr(decode(qr)!)).toEqual({ code: CODE, place: 'relay' });
  });

  it('round-trips random codes', async () => {
    for (let i = 0; i < 5; i++) {
      const code = await generateSyncCode();
      expect((await syncCodeFromQr(decode(encodeQr(await syncCodeQrText(code)))!))?.code).toBe(code);
    }
  });

  it('turns down QR codes that are not a Noesis sync code', async () => {
    expect(await syncCodeFromQr('https://example.com')).toBeNull();
    expect(await syncCodeFromQr(SYNC_QR_PREFIX + 'HAMS DIAG')).toBeNull();
    await expect(syncCodeQrText('not a code')).rejects.toThrow();
  });
});
