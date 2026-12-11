/** How many characters of a note the phone's list keeps; the row cuts the rest to fit. */
export const SNIPPET_LENGTH = 120;

/**
 * The preview line under a note's title: its text on one line, stopping before any `<private>`
 * section so that a private part never shows in the list.
 */
export function snippetOf(text: string): string {
  const cut = text.search(/<private>/i);
  const visible = cut === -1 ? text : text.slice(0, cut);
  return visible.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_LENGTH);
}
