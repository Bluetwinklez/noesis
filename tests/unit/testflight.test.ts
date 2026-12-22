// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  BUNDLE_ID, createJwt, entitlementProblems, entitlements, findApp, infoProblems, mayBeAdmin,
  normalizePrivateKey, readCredentials, redact, signingHint, undeclaredApis, uploadHint, uploadResult, versionConfig,
} from '../../scripts/testflight.mjs';

// Keys made for this run only.
const newKey = (namedCurve: string) => generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pem = newKey('prime256v1');
const body = pem.split('\n').slice(1, -2).join('');
const keyId = 'ABCDE12345';
const issuerId = '12345678-abcd-abcd-abcd-1234567890ab';
const env = { ASC_API_KEY_ID: keyId, ASC_API_ISSUER_ID: issuerId, ASC_API_PRIVATE_KEY: pem };
const credentials = readCredentials(env);

describe('normalizePrivateKey', () => {
  it.each([
    ['as downloaded', pem],
    ['CRLF', pem.replace(/\n/g, '\r\n')],
    ['no final newline', pem.trimEnd()],
    ['stray spaces', `  \n ${pem.replace(/\n/g, '  \n  ')} `],
    ['one line with spaces', pem.replace(/\n/g, ' ')],
    ['one line without spaces', pem.replace(/\n/g, '')],
    ['literal \\n', pem.replace(/\n/g, '\\n')],
    ['long dashes', pem.replace(/-----/g, '\u2014\u2014-')],
    ['body only', body],
  ])('repairs a pasted key: %s', (_name, raw) => expect(normalizePrivateKey(raw)).toBe(pem));

  it.each([
    ['missing', '', /is missing/],
    ['cut off', pem.slice(0, 120), /cut off/],
    ['damaged', body.slice(0, 60), /not a valid/],
    ['a file name', 'AuthKey_ABCDE12345.p8', /not a valid/],
    ['another curve', newKey('secp384r1'), /not a valid/],
  ])('explains a bad key without quoting it: %s', (_name, raw, message) => {
    let error = '';
    try {
      normalizePrivateKey(raw);
    } catch (e) {
      error = String(e);
    }
    expect(error).toMatch(message);
    expect(error).not.toContain(body.slice(0, 20));
  });
});

describe('readCredentials', () => {
  it('trims the IDs', () => {
    expect(readCredentials({ ...env, ASC_API_KEY_ID: ` ${keyId}\r\n`, ASC_API_ISSUER_ID: `${issuerId}\n` })).toEqual(credentials);
  });
  it('names every missing secret at once', () => {
    expect(() => readCredentials({})).toThrow(/ASC_API_KEY_ID[^]*ASC_API_ISSUER_ID[^]*ASC_API_PRIVATE_KEY/);
  });
  it('notices swapped IDs', () => {
    expect(() => readCredentials({ ...env, ASC_API_KEY_ID: issuerId, ASC_API_ISSUER_ID: keyId })).toThrow(/holds an Issuer ID/);
  });
});

it('signs an ES256 token that the public key verifies', () => {
  const [header, payload, signature] = createJwt(credentials, 1_800_000_000_000).split('.');
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
  expect(decode(header!)).toEqual({ alg: 'ES256', kid: keyId, typ: 'JWT' });
  expect(decode(payload!)).toEqual({ iss: issuerId, iat: 1_800_000_000, exp: 1_800_000_600, aud: 'appstoreconnect-v1' });
  const raw = Buffer.from(signature!, 'base64url');
  expect(raw).toHaveLength(64);
  expect(verify('sha256', Buffer.from(`${header}.${payload}`), { key: createPublicKey(pem), dsaEncoding: 'ieee-p1363' }, raw)).toBe(true);
});

describe('App Store Connect check', () => {
  const answer = (status: number, json: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(json), { status })) as unknown as typeof fetch;
  it('finds the app by its exact bundle ID', async () => {
    const data = [{ id: '1', attributes: { bundleId: `${BUNDLE_ID}.other` } }, { id: '2', attributes: { bundleId: BUNDLE_ID } }];
    expect(await findApp(credentials, answer(200, { data }))).toBe('2');
  });
  it('says what is wrong', async () => {
    await expect(findApp(credentials, answer(401))).rejects.toThrow(/does not accept the key/);
    await expect(findApp(credentials, answer(403, { errors: [{ code: 'FORBIDDEN_ERROR' }] }))).rejects.toThrow(/Admin/);
    await expect(findApp(credentials, answer(403, { errors: [{ code: 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED' }] }))).rejects.toThrow(/agreement/);
    await expect(findApp(credentials, answer(200, { data: [] }))).rejects.toThrow(/Create the app record/);
    expect(await mayBeAdmin(credentials, answer(403))).toBe(false);
    expect(await mayBeAdmin(credentials, answer(200))).toBe(true);
  });
});

it('makes build numbers from the run and the attempt, and leaves the version alone unless asked', () => {
  const run = { GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '2' };
  expect(versionConfig({ ...run, APP_VERSION: '' })).toEqual({ bundle: { iOS: { bundleVersion: '12.2' } } });
  expect(versionConfig({ ...run, APP_VERSION: '1.0.0' }).version).toBe('1.0.0');
  expect(() => versionConfig({ ...run, APP_VERSION: '1.0' })).toThrow(/three numbers/);
});

describe('app checks', () => {
  const ipad = ['Portrait', 'PortraitUpsideDown', 'LandscapeLeft', 'LandscapeRight'].map((o) => `UIInterfaceOrientation${o}`);
  const info = {
    CFBundleIdentifier: BUNDLE_ID, CFBundleShortVersionString: '0.1.0', CFBundleVersion: '12.1',
    CFBundleSupportedPlatforms: ['iPhoneOS'], DTSDKName: 'iphoneos26.1', CFBundleIconName: 'AppIcon',
    UILaunchStoryboardName: 'LaunchScreen', UIDeviceFamily: [1, 2], 'UISupportedInterfaceOrientations~ipad': ipad,
    NSCameraUsageDescription: 'x', NSMicrophoneUsageDescription: 'x', NSPhotoLibraryUsageDescription: 'x',
  };
  it('accepts a complete Info.plist and names what is missing', () => {
    expect(infoProblems(info, '12.1')).toEqual([]);
    const bad = { ...info, CFBundleVersion: '0.1.0', DTSDKName: 'iphoneos18.5', 'UISupportedInterfaceOrientations~ipad': ipad.slice(1), NSCameraUsageDescription: '' };
    expect(infoProblems(bad, '12.1')).toHaveLength(4);
  });
  it('wants App Store entitlements with the app’s own Keychain group', () => {
    expect(entitlementProblems({ ...entitlements(), 'beta-reports-active': true })).toEqual([]);
    expect(entitlementProblems({ 'get-task-allow': true, 'keychain-access-groups': ['other'] })).toHaveLength(5);
  });
  it('finds system functions the privacy manifest does not explain', () => {
    const category = 'NSPrivacyAccessedAPICategoryFileTimestamp';
    expect(undeclaredApis('_malloc\n_fstat\n_statistics\n', {})).toEqual([category]);
    expect(undeclaredApis('_fstat\n', { NSPrivacyAccessedAPITypes: [{ NSPrivacyAccessedAPIType: category }] })).toEqual([]);
  });
  it('the iOS Info.plist has the texts the check asks for and leaves the encryption answer to the owner', () => {
    const plist = readFileSync('src-tauri/Info.ios.plist', 'utf8');
    for (const key of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription']) expect(plist).toContain(`<key>${key}</key>`);
    expect(plist).not.toContain('ITSAppUsesNonExemptEncryption');
  });
});

describe('tool output', () => {
  it('does not trust exit code 0 after a failed upload', () => {
    expect(uploadResult(0, 'UPLOAD SUCCEEDED with no errors')).toBe('done');
    expect(uploadResult(0, 'No errors uploading app.ipa')).toBe('done');
    expect(uploadResult(0, 'UPLOAD FAILED with 1 error')).toBe('failed');
    expect(uploadResult(0, '2026 ERROR: [altool] refused')).toBe('failed');
    expect(uploadResult(1, '')).toBe('failed');
    expect(uploadResult(0, '')).toBe('unclear');
  });
  it('explains common failures', () => {
    expect(uploadHint('ERROR ITMS-90189: Redundant Binary Upload')).toMatch(/number is taken/);
    expect(signingHint('error: exportArchive Cloud signing permission error')).toMatch(/Admin/);
  });
  it('hides the IDs and the certificate owner', () => {
    expect(redact(`-authenticationKeyID ${keyId} ${issuerId} "Apple Distribution: Jane Doe (TEAM)"`, credentials)).toBe('-authenticationKeyID *** *** "Apple Distribution: *** (TEAM)"');
  });
});

it('the command fails with a readable error and no secret in its output', () => {
  const r = spawnSync(process.execPath, ['scripts/testflight.mjs', 'check'], {
    encoding: 'utf8',
    env: { ...process.env, ...env, ASC_API_PRIVATE_KEY: pem.slice(0, 120), GITHUB_ACTIONS: 'true' },
  });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('::error::ASC_API_PRIVATE_KEY is cut off');
  for (const secret of [body.slice(0, 20), keyId, issuerId]) expect(r.stdout + r.stderr).not.toContain(secret);
});
