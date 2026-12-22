/**
 * Sync codes: 24 words that stand for 32 random bytes, like Brave Sync's sync code.
 *
 * Noesis makes the code; the user never picks it, so it cannot be a weak password. The words
 * are the standard BIP39 encoding (English list): 256 bits of randomness plus an 8-bit
 * checksum, so a mistyped or missing word is noticed before any key is derived. Only the
 * first four letters of each word matter (BIP39 words are unique by them), so "abandon" can
 * also be typed "aban". Numbers, commas and line breaks copied along with the words are ignored.
 *
 * See docs/architecture/sync-design.md, "Sync code".
 */
import { BIP39_ENGLISH } from './bip39-english';

export const SYNC_CODE_WORDS = 24;
const SEED_BYTES = 32;

export class InvalidSyncCodeError extends Error {
  readonly reason: 'count' | 'word' | 'checksum';
  readonly detail?: string;
  constructor(reason: 'count' | 'word' | 'checksum', detail?: string) {
    super(
      reason === 'count'
        ? `A sync code has ${SYNC_CODE_WORDS} words.`
        : reason === 'word'
          ? `“${detail}” is not a sync code word. Check the spelling.`
          : 'One of the words is wrong or in the wrong place. Check the sync code word by word.',
    );
    this.reason = reason;
    this.detail = detail;
  }
}

const own = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', own(b)));

let index: Map<string, number> | null = null;
function wordIndex(): Map<string, number> {
  if (!index) {
    index = new Map();
    for (const [i, w] of BIP39_ENGLISH.entries()) {
      index.set(w, i);
      index.set(w.slice(0, 4), i);
    }
  }
  return index;
}

/** The words of a typed or pasted code: lower case, with numbering and punctuation removed. */
export function splitSyncCode(input: string): string[] {
  return input
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** BIP39 words for `bytes` (32 bytes give 24 words). */
export async function bytesToSyncCode(bytes: Uint8Array): Promise<string> {
  if (bytes.length !== SEED_BYTES) throw new Error('A sync code holds 32 bytes.');
  const checksum = (await sha256(bytes))[0];
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  bits += checksum.toString(2).padStart(8, '0');
  const words: string[] = [];
  for (let i = 0; i < bits.length; i += 11) words.push(BIP39_ENGLISH[parseInt(bits.slice(i, i + 11), 2)]);
  return words.join(' ');
}

/** A new random sync code. */
export function generateSyncCode(): Promise<string> {
  return bytesToSyncCode(crypto.getRandomValues(new Uint8Array(SEED_BYTES)));
}

/** The 32 bytes behind a code; throws InvalidSyncCodeError for a wrong count, an unknown word or a bad checksum. */
export async function syncCodeToBytes(input: string): Promise<Uint8Array> {
  const words = splitSyncCode(input);
  if (words.length !== SYNC_CODE_WORDS) throw new InvalidSyncCodeError('count');
  const idx = wordIndex();
  let bits = '';
  for (const w of words) {
    // A whole word, or exactly its first four letters; a misspelled longer word is not guessed.
    const i = w.length <= 4 ? idx.get(w) : idx.get(w.slice(0, 4));
    if (i !== undefined && w.length > 4 && BIP39_ENGLISH[i] !== w) throw new InvalidSyncCodeError('word', w);
    if (i === undefined) throw new InvalidSyncCodeError('word', w);
    bits += i.toString(2).padStart(11, '0');
  }
  const bytes = new Uint8Array(SEED_BYTES);
  for (let i = 0; i < SEED_BYTES; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const checksum = parseInt(bits.slice(SEED_BYTES * 8), 2);
  if ((await sha256(bytes))[0] !== checksum) throw new InvalidSyncCodeError('checksum');
  return bytes;
}

/** The code written the same way every time (full words, single spaces), or null when it is not valid. */
export async function canonicalSyncCode(input: string): Promise<string | null> {
  try {
    return await bytesToSyncCode(await syncCodeToBytes(input));
  } catch (e) {
    if (e instanceof InvalidSyncCodeError) return null;
    throw e;
  }
}

/** Quick check while typing: true when the input is a complete, valid code. */
export async function isValidSyncCode(input: string): Promise<boolean> {
  return (await canonicalSyncCode(input)) !== null;
}

/** What a sync code QR holds: a tag, then the first four letters of each word (enough for BIP39). */
export const SYNC_QR_PREFIX = 'NOESIS SYNC ';
/**
 * The tag for a chain on the sync server. It differs from the older one so that a phone knows where
 * to look, and an older Noesis says "not a sync code" instead of searching for a folder.
 */
export const RELAY_QR_PREFIX = 'NOESIS RELAY ';

/** Where the devices of a code meet: a folder (also the one in OneDrive), or the sync server. */
export type SyncCodePlace = 'folder' | 'relay';

/**
 * The text for a QR code of `code`. Upper case letters and spaces fit the QR alphanumeric mode,
 * so the 24 words make a small symbol that a phone reads quickly.
 */
export async function syncCodeQrText(code: string, place: SyncCodePlace = 'folder'): Promise<string> {
  const canonical = await canonicalSyncCode(code);
  if (!canonical) throw new InvalidSyncCodeError('checksum');
  return (
    (place === 'relay' ? RELAY_QR_PREFIX : SYNC_QR_PREFIX) +
    canonical
      .split(' ')
      .map((w) => w.slice(0, 4).toUpperCase())
      .join(' ')
  );
}

/** The sync code in a scanned QR and where it is for, or null when the QR is not a Noesis sync code. */
export async function syncCodeFromQr(text: string): Promise<{ code: string; place: SyncCodePlace } | null> {
  const t = text.trim();
  for (const [prefix, place] of [[SYNC_QR_PREFIX, 'folder'], [RELAY_QR_PREFIX, 'relay']] as const) {
    if (!t.toUpperCase().startsWith(prefix.trim())) continue;
    const code = await canonicalSyncCode(t.slice(prefix.trim().length));
    return code ? { code, place } : null;
  }
  return null;
}
