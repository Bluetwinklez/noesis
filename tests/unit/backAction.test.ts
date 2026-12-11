import { describe, expect, it } from 'vitest';
import { backAction } from '../../src/lib/backAction';

describe('Android back button', () => {
  it('closes the camera first, then a dialog or menu, then goes to the previous screen', () => {
    expect(backAction({ scanning: true, overlayOpen: true, atRoot: false })).toBe('cancelScan');
    expect(backAction({ scanning: false, overlayOpen: true, atRoot: true })).toBe('closeOverlay');
    expect(backAction({ scanning: false, overlayOpen: false, atRoot: false })).toBe('previousScreen');
  });

  it('leaves the notes list with nothing open to the system', () => {
    expect(backAction({ scanning: false, overlayOpen: false, atRoot: true })).toBe('system');
  });
});
