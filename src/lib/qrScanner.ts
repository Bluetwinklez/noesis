/**
 * Scans a QR code with the phone camera (Tauri barcode-scanner plugin). The camera picture is
 * drawn behind the web view, so while scanning the page turns transparent (the `qr-scanning`
 * class in styles/index.css) and only the scan overlay with its Cancel button stays visible.
 */
import { APP_NAME } from './brand';
import { isMobileApp } from './platform';

export class CameraDeniedError extends Error {
  constructor() {
    super(`${APP_NAME} may not use the camera. Allow it in the phone settings, or type the words instead.`);
    this.name = 'CameraDeniedError';
  }
}

export const canScanQr = (): boolean => isMobileApp();

/** The text in the first QR code the camera sees, or null when the user cancelled. */
export async function scanQrCode(): Promise<string | null> {
  if (!canScanQr()) throw new Error('Scanning a QR code needs the phone app.');
  const scanner = await import('@tauri-apps/plugin-barcode-scanner');
  let permission = await scanner.checkPermissions();
  if (permission !== 'granted') permission = await scanner.requestPermissions();
  if (permission !== 'granted') throw new CameraDeniedError();
  const root = document.documentElement;
  root.classList.add('qr-scanning');
  try {
    const result = await scanner.scan({ windowed: true, formats: [scanner.Format.QRCode] });
    return result.content;
  } catch (e) {
    if (/cancel/i.test(String(e))) return null;
    throw e;
  } finally {
    root.classList.remove('qr-scanning');
  }
}

export async function cancelQrScan(): Promise<void> {
  if (!canScanQr()) return;
  const scanner = await import('@tauri-apps/plugin-barcode-scanner');
  await scanner.cancel();
}
