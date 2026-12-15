/**
 * The Android back button (or back gesture) on phones. Noesis keeps its own screen history, not the
 * web view's, so without this the first press would close the app from any screen.
 *
 * While there is something to go back from (the QR scanner, a dialog or menu, or any screen other
 * than the notes list), Noesis takes the button over and steps back itself. On the notes list with
 * nothing open it lets go, so the system does what it does everywhere else and leaves the app.
 */
import { useApp } from './state';
import { cancelQrScan } from '../lib/qrScanner';
import { backAction, type BackState } from '../lib/backAction';

/** Dialogs and menus all close on Escape, as on the PC. */
const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [data-popover]';

export function currentState(isRoot: () => boolean): BackState {
  return {
    scanning: document.documentElement.classList.contains('qr-scanning'),
    overlayOpen: !!document.querySelector(OVERLAY_SELECTOR),
    atRoot: isRoot(),
  };
}

/** Back from a screen of the phone layout: the previous screen, or the notes list. */
export function phoneBack() {
  const app = useApp.getState();
  if (app.back.length) app.goBack();
  else app.navigate({ name: 'notes' });
}

function pressBack(isRoot: () => boolean) {
  switch (backAction(currentState(isRoot))) {
    case 'cancelScan':
      void cancelQrScan();
      break;
    case 'closeOverlay':
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      break;
    case 'previousScreen':
      phoneBack();
      break;
    case 'system':
      break;
  }
}

/**
 * Starts watching on Android; returns a stop function. `isRoot` says whether the notes list is showing.
 * Registering and unregistering are queued so a quick open and close cannot leave the wrong state.
 */
export function watchAndroidBack(isRoot: () => boolean): () => void {
  let listener: { unregister(): Promise<void> } | null = null;
  let queue = Promise.resolve();
  let stopped = false;

  const sync = () => {
    queue = queue
      .then(async () => {
        const want = !stopped && backAction(currentState(isRoot)) !== 'system';
        if (want && !listener) {
          const { onBackButtonPress } = await import('@tauri-apps/api/app');
          listener = await onBackButtonPress(() => pressBack(isRoot));
        } else if (!want && listener) {
          const l = listener;
          listener = null;
          await l.unregister();
        }
      })
      .catch((e) => console.warn('back button', e));
  };

  // Typing changes the page constantly; one check per frame is enough.
  let frame = 0;
  const soon = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  };
  const observer = new MutationObserver(soon);
  observer.observe(document.body, { childList: true, subtree: true });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  const unsubscribe = useApp.subscribe((s, prev) => {
    if (s.route !== prev.route) sync();
  });
  sync();
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    unsubscribe();
    sync();
  };
}
