import type { DocNode } from '../core/doc';
import { redactDoc } from '../core/privacy';

export { hasPrivateMarkers, redactPlainText as stripPrivateText } from '../core/privacy';

export function stripPrivate(doc: DocNode): DocNode;
export function stripPrivate(doc: DocNode | null | undefined): DocNode | null;
export function stripPrivate(doc: DocNode | null | undefined): DocNode | null {
  return doc ? redactDoc(doc) : null;
}
