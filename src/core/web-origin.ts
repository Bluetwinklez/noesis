/**
 * Web provenance of a page (`pages.web_origin`): null = not known to contain text from the web,
 * otherwise the address of the web page, or '' when it is unknown or there is more than one.
 * Text that is copied or merged takes the mark with it; only the user can remove it, in the app.
 */
export function combineWebOrigins(origins: readonly (string | null | undefined)[]): string | null {
  const known = [...new Set(origins.filter((o): o is string => typeof o === 'string'))];
  return known.length === 0 ? null : known.length === 1 ? known[0] : '';
}
