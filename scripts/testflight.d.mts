export interface Credentials {
  keyId: string;
  issuerId: string;
  privateKey: string;
}
type Env = Record<string, string | undefined>;
type Plist = Record<string, unknown>;

export const BUNDLE_ID: string;
export const TEAM_ID: string;
export class TestflightError extends Error {}
export function normalizePrivateKey(raw: string | undefined): string;
export function readCredentials(env: Env): Credentials;
export function createJwt(credentials: Credentials, now?: number): string;
export function redact(text: string, credentials?: Credentials): string;
export function findApp(credentials: Credentials, fetchImpl?: typeof fetch): Promise<string>;
export function mayBeAdmin(credentials: Credentials, fetchImpl?: typeof fetch): Promise<boolean>;
export function versionConfig(env: Env): { version?: string; bundle: { iOS: { bundleVersion: string } } };
export function infoProblems(info: Plist, build: string): string[];
export function entitlements(): Plist;
export function entitlementProblems(actual: Plist): string[];
export function undeclaredApis(nmOutput: string, manifest: Plist): string[];
export function signingHint(output: string): string;
export function uploadResult(code: number, output: string): 'failed' | 'done' | 'unclear';
export function uploadHint(output: string): string;
