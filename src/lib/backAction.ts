/** What the Android back button does, from what is on the screen. Kept apart from the app so it can be tested. */
export type BackAction = 'cancelScan' | 'closeOverlay' | 'previousScreen' | 'system';

export interface BackState {
  scanning: boolean;
  overlayOpen: boolean;
  atRoot: boolean;
}

/** The innermost thing goes first: the camera, then a dialog or menu, then the screen. */
export function backAction(s: BackState): BackAction {
  if (s.scanning) return 'cancelScan';
  if (s.overlayOpen) return 'closeOverlay';
  if (!s.atRoot) return 'previousScreen';
  return 'system';
}
