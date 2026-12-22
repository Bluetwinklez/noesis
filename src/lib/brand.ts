/**
 * The iPhone app is called "Anthracite" in the App Store, where the name Noesis was taken. The PC
 * and Android apps stay "Noesis", and so do names both sides share: the "Noesis Sync" folder, the
 * file formats and the web clipper.
 */
const IOS_NAME = 'Anthracite';

export const appName = (platform: string | undefined): string => (platform === 'ios' ? IOS_NAME : 'Noesis');

/** The name of the app this code was built for. */
export const APP_NAME = appName(import.meta.env.TAURI_ENV_PLATFORM);

/** Texts about the PC app, its export files or older versions of it. */
const ABOUT_NOESIS = /^(import|mcp|mdFolder|tray|upd)\.|^sync\.(notSyncQr|passphraseLegacyHint|switchOnePc)$/;

/** Turkish endings follow the sound of the name: Noesis’e, but Anthracite’a. */
const ENDINGS: Record<string, string> = { i: 'ı', e: 'a', in: 'ın', te: 'ta', ten: 'tan' };

/** Puts the app's own name into a UI text. Call it before filling in variables, which may be the user's words. */
export function brandText(key: string, text: string, lang: string, name = APP_NAME): string {
  if (name === 'Noesis' || !text.includes('Noesis') || ABOUT_NOESIS.test(key)) return text;
  return text.replace(/Noesis(?! (?:Sync|Markdown|Web Clipper)\b)(?:(['’])(\p{L}+))?/gu, (_m, mark?: string, ending?: string) =>
    mark && ending ? `${name}${mark}${lang === 'tr' ? (ENDINGS[ending] ?? ending) : ending}` : name,
  );
}
