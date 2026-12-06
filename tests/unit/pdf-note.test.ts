import { describe, expect, it, vi } from 'vitest';
import { extractDoc } from '../../src/core/doc';
import { extractPdf, getPdfJsLoader, setPdfJsLoader, type PdfJs } from '../../src/ingestion/extractors';
import { pdfPagesToNote, selectPdfPages } from '../../src/import/pdf-note';

describe('PDF notes', () => {
  it('accepts source-order, deduplicated page selections', () => {
    expect(selectPdfPages('6, 1, 3-5, 4', 8)).toEqual([1, 3, 4, 5, 6]);
    expect(selectPdfPages('', 3)).toEqual([1, 2, 3]);
  });

  it.each(['0', '4-2', '1,', '1.5', '999999999999999999', '6', '1-200'])('rejects invalid range %s', (range) => {
    expect(() => selectPdfPages(range, range === '1-200' ? 200 : 5)).toThrow(RangeError);
  });

  it('preserves original page numbers and stores text without interpreting markup', () => {
    const note = pdfPagesToNote([{ pageNumber: 2, text: '<b>literal</b>\nİstanbul' }, { pageNumber: 4, text: '' }], (n) => `PDF page ${n}`, 'No text');
    expect(extractDoc(note).text).toBe('PDF page 2\n<b>literal</b>\nİstanbul\nPDF page 4\nNo text');
    expect(note.content?.[0]).toMatchObject({ type: 'heading', attrs: { level: 2 } });
  });

  it('only reads selected pages and releases resources even when selection is rejected', async () => {
    const before = getPdfJsLoader();
    const cleanup = vi.fn();
    const destroy = vi.fn();
    const getPage = vi.fn(async () => ({ cleanup, getTextContent: async () => ({ items: [{ str: 'Hello world' }] }) }));
    const getPermissions = vi.fn<() => Promise<number[] | null>>(async () => null);
    const getDocument: PdfJs['getDocument'] = () => ({
      promise: Promise.resolve({ numPages: 5, getPage, getPermissions, destroy, getMetadata: async () => ({ info: {} }) }),
    });
    setPdfJsLoader(async () => ({ getDocument }));
    try {
      const result = await extractPdf(new Uint8Array([1]), undefined, { pages: (n) => selectPdfPages('3', n), maxCharacters: 100 });
      expect(result.pages).toEqual([{ pageNumber: 3, text: 'Hello world' }]);
      expect(result.pageCount).toBe(5);
      expect(getPage.mock.calls).toEqual([[3]]);
      expect(cleanup).toHaveBeenCalledTimes(1);
      await expect(extractPdf(new Uint8Array([1]), undefined, { pages: (n) => selectPdfPages('6', n), maxCharacters: 100 })).rejects.toThrow(RangeError);
      getPermissions.mockResolvedValueOnce([4]);
      await expect(extractPdf(new Uint8Array([1]), undefined, { pages: () => [1], maxCharacters: 100 })).rejects.toMatchObject({ code: 'blocked' });
      await expect(extractPdf(new Uint8Array([1]), undefined, { pages: () => [3], maxCharacters: 4 })).rejects.toMatchObject({ code: 'too_large' });
      expect(getPage.mock.calls).toEqual([[3], [3]]);
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(destroy).toHaveBeenCalledTimes(4);
    } finally {
      if (before) setPdfJsLoader(before);
    }
  });
});
