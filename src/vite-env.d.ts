/// <reference types="vite/client" />

declare module 'pdfmake/build/pdfmake';
declare module 'pdfmake/build/vfs_fonts';

interface ImportMetaEnv {
  readonly VITE_APP_VERSION?: string;
  /** Set by the Tauri CLI: 'windows', 'darwin', 'linux', 'ios' or 'android'. */
  readonly TAURI_ENV_PLATFORM?: string;
  /** Client ID of the Microsoft app registration the phone apps sign in to OneDrive with. */
  readonly VITE_MS_CLIENT_ID?: string;
  /** Microsoft sign-in audience: 'common' (default), 'consumers' or a tenant id. */
  readonly VITE_MS_TENANT?: string;
  /** Address of the sync server (relay/), for example https://noesis-sync-relay.example.workers.dev. */
  readonly VITE_SYNC_RELAY_URL?: string;
}
