// Signs the iPhone app with Apple's cloud signing and uploads it to TestFlight.
// Used by .github/workflows/testflight.yml; see "TestFlight" in docs/mobile.md. mobile.yml runs the
// steps that need no key (config, icon, prepare), so a change that breaks them shows up in CI.
//
//   check                 is the App Store Connect key usable, and does the app record exist?
//   config <file>         writes the Tauri config override with this run's build number
//   icon                  takes the alpha channel out of the generated 1024 px icon
//   prepare <archive>     checks the unsigned .xcarchive, adds the privacy manifest and entitlements
//   sign <archive> <dir>  exports a signed IPA (Apple holds the certificate)
//   verify <ipa>          checks signature, profile, entitlements and Info.plist
//   upload <ipa>          uploads it and waits until App Store Connect lists the build
//
// The repository and its logs are public: never print a secret, the API's raw answers or the
// certificate owner's name. Child processes do not get the secrets in their environment.
import { spawnSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUNDLE_ID = 'app.noesis.mobile';
export const TEAM_ID = '65S88D9LF5';
const API = 'https://api.appstoreconnect.apple.com';
const PRIVACY_MANIFEST = 'src-tauri/ios/PrivacyInfo.xcprivacy';

/** An error whose message is safe to show in the public log. */
export class TestflightError extends Error {}
const fail = (message) => {
  throw new TestflightError(message);
};

// ---------- credentials ----------

/**
 * The key as clean PEM. Accepts what a phone makes of a pasted .p8: CRLF, stray spaces, no final
 * newline, everything on one line, literal "\n", long dashes, or only the base64 body.
 */
export function normalizePrivateKey(raw) {
  const text = String(raw ?? '').replace(/\\r|\\n/g, '\n').replace(/[\uFEFF\u200B"']/g, '').trim();
  if (!text) fail('ASC_API_PRIVATE_KEY is missing. Paste the whole text of the AuthKey_….p8 file into this secret.');
  const begin = /[-\u2010-\u2015]*\s*BEGIN\s+PRIVATE\s+KEY\s*[-\u2010-\u2015]*/i;
  const end = /[-\u2010-\u2015]*\s*END\s+PRIVATE\s+KEY\s*[-\u2010-\u2015]*/i;
  if (begin.test(text) !== end.test(text)) {
    fail('ASC_API_PRIVATE_KEY is cut off: it needs both the BEGIN PRIVATE KEY and the END PRIVATE KEY line. Paste the whole file again.');
  }
  const body = text.replace(begin, '').replace(end, '').replace(/\s+/g, '');
  const malformed = 'ASC_API_PRIVATE_KEY is not a valid App Store Connect key. Paste the whole text of the AuthKey_….p8 file, not its name or a certificate.';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) fail(malformed);
  let key;
  try {
    key = createPrivateKey({ key: Buffer.from(body, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    fail(malformed); // the original error may quote the input
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') fail(malformed);
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
}

export function readCredentials(env) {
  const clean = (value) => String(value ?? '').replace(/[\s\uFEFF\u200B"']/g, '');
  const keyId = clean(env.ASC_API_KEY_ID);
  const issuerId = clean(env.ASC_API_ISSUER_ID);
  const problems = [];
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!keyId) problems.push('ASC_API_KEY_ID is missing.');
  else if (uuid.test(keyId)) problems.push('ASC_API_KEY_ID holds an Issuer ID. The Key ID is the short code next to the key.');
  else if (!/^[A-Z0-9]{8,16}$/.test(keyId)) problems.push('ASC_API_KEY_ID does not look like a Key ID (about 10 capital letters and digits).');
  if (!issuerId) problems.push('ASC_API_ISSUER_ID is missing.');
  else if (!uuid.test(issuerId)) problems.push('ASC_API_ISSUER_ID does not look like an Issuer ID (8-4-4-4-12 letters and digits, shown above the list of keys).');
  let privateKey = '';
  try {
    privateKey = normalizePrivateKey(env.ASC_API_PRIVATE_KEY);
  } catch (e) {
    problems.push(e.message);
  }
  if (problems.length) fail(problems.join('\n'));
  return { keyId, issuerId, privateKey };
}

const b64url = (data) => Buffer.from(data).toString('base64url');

export function createJwt({ keyId, issuerId, privateKey }, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  // Apple refuses tokens that live longer than 20 minutes.
  const payload = { iss: issuerId, iat, exp: iat + 600, aud: 'appstoreconnect-v1' };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(signature)}`;
}

/** Hides the key's IDs and the certificate owner's name in tool output. */
export function redact(text, credentials) {
  let out = String(text).replace(/((?:Apple|iPhone|iOS) (?:Distribution|Development): )[^(\n]*/g, '$1*** ');
  for (const value of [credentials?.keyId, credentials?.issuerId]) if (value) out = out.replaceAll(value, '***');
  return out;
}

// ---------- App Store Connect API ----------

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function api(credentials, path, fetchImpl) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(API + path, {
        headers: { Authorization: `Bearer ${createJwt(credentials)}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      if (attempt < 3) {
        await sleep(attempt * 2000);
        continue;
      }
      fail('App Store Connect could not be reached. Run the workflow again later.');
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(attempt * 5000);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }
}

export async function findApp(credentials, fetchImpl = fetch) {
  const { status, body } = await api(credentials, `/v1/apps?filter[bundleId]=${BUNDLE_ID}&fields[apps]=bundleId&limit=50`, fetchImpl);
  if (status === 401) {
    fail('App Store Connect does not accept the key (401). ASC_API_KEY_ID, ASC_API_ISSUER_ID and ASC_API_PRIVATE_KEY must belong to the same team key, and the key must not be revoked.');
  }
  if (status === 403) {
    const code = String(body.errors?.[0]?.code ?? '');
    fail(
      /AGREEMENT/.test(code)
        ? 'Apple wants an agreement accepted first (403). The account holder accepts it at developer.apple.com/account and in App Store Connect → Business.'
        : 'The key works, but it is not allowed to read the apps (403). Create a team key with the Admin role.',
    );
  }
  if (status !== 200) fail(`App Store Connect answered with an unexpected status (${status}). Run the workflow again later.`);
  const app = (body.data ?? []).find((a) => a.attributes?.bundleId === BUNDLE_ID);
  if (!app) fail(`The key works, but App Store Connect shows it no app with the bundle ID ${BUNDLE_ID}. Create the app record, or give the key access to it.`);
  return String(app.id);
}

/** False when the team's user list is refused, which should not happen to an Admin key. */
export async function mayBeAdmin(credentials, fetchImpl = fetch) {
  const { status } = await api(credentials, '/v1/users?limit=1&fields[users]=roles', fetchImpl);
  return status !== 403;
}

async function buildState(credentials, appId, build) {
  const query = `/v1/builds?filter[app]=${appId}&filter[version]=${build}&fields[builds]=version,processingState&limit=1`;
  const { status, body } = await api(credentials, query, fetch);
  return status === 200 ? (body.data?.[0]?.attributes?.processingState ?? null) : null;
}

// ---------- version ----------

/**
 * Build number `<run>.<attempt>`: always higher than the one before, also when a run is repeated.
 * The repository's own version stays as it is, so the desktop's v0.1.N numbering is not touched.
 */
export function versionConfig(env) {
  const { GITHUB_RUN_NUMBER: run, GITHUB_RUN_ATTEMPT: attempt } = env;
  if (!/^[1-9]\d*$/.test(run ?? '') || !/^[1-9]\d*$/.test(attempt ?? '')) fail('GITHUB_RUN_NUMBER and GITHUB_RUN_ATTEMPT are not set.');
  const version = (env.APP_VERSION ?? '').trim();
  if (version && !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version)) fail('The version must have three numbers, for example 1.0.0.');
  return { ...(version ? { version } : {}), bundle: { iOS: { bundleVersion: `${run}.${attempt}` } } };
}

// ---------- checks on the app ----------

const same = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...b].sort());

/** What App Store Connect would refuse in Info.plist, as readable lines. */
export function infoProblems(info, build) {
  const problems = [];
  const need = (ok, text) => ok || problems.push(text);
  need(info.CFBundleIdentifier === BUNDLE_ID, `bundle ID is ${info.CFBundleIdentifier}, not ${BUNDLE_ID}`);
  need(/^\d+\.\d+\.\d+$/.test(info.CFBundleShortVersionString ?? ''), 'CFBundleShortVersionString is not three numbers');
  need(info.CFBundleVersion === build, `CFBundleVersion is ${info.CFBundleVersion}, not ${build}`);
  need(same(info.CFBundleSupportedPlatforms, ['iPhoneOS']), 'the app is not built for iPhoneOS devices');
  need(Number(/^iphoneos(\d+)/.exec(info.DTSDKName ?? '')?.[1] ?? 0) >= 26, `built with ${info.DTSDKName}; Apple requires the iOS 26 SDK or later`);
  need(info.CFBundleIconName || info.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconName, 'CFBundleIconName is missing (no app icon set)');
  need(info.UILaunchStoryboardName || info.UILaunchScreen, 'there is no launch screen');
  const ipad = info['UISupportedInterfaceOrientations~ipad'] ?? info.UISupportedInterfaceOrientations;
  const all = ['Portrait', 'PortraitUpsideDown', 'LandscapeLeft', 'LandscapeRight'].map((o) => `UIInterfaceOrientation${o}`);
  need(!(info.UIDeviceFamily ?? []).includes(2) || info.UIRequiresFullScreen || same(ipad, all), 'the iPad version must support all four orientations');
  for (const key of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription']) need(info[key]?.trim(), `${key} is missing`);
  return problems;
}

export const entitlements = () => ({
  'application-identifier': `${TEAM_ID}.${BUNDLE_ID}`,
  'com.apple.developer.team-identifier': TEAM_ID,
  'keychain-access-groups': [`${TEAM_ID}.${BUNDLE_ID}`],
  'get-task-allow': false,
});

export function entitlementProblems(actual) {
  const want = entitlements();
  const problems = [];
  for (const key of ['application-identifier', 'com.apple.developer.team-identifier']) {
    if (actual[key] !== want[key]) problems.push(`entitlement ${key} is ${actual[key]}, not ${want[key]}`);
  }
  // The app saves its secrets in the first group. Without a list that is application-identifier.
  const groups = actual['keychain-access-groups'];
  if (groups?.length && groups[0] !== want['keychain-access-groups'][0]) problems.push('the first Keychain access group is not the app’s own');
  if (actual['get-task-allow']) problems.push('get-task-allow is on (a development signature)');
  if (actual['beta-reports-active'] !== true) problems.push('beta-reports-active is missing, so TestFlight would not take the build');
  return problems;
}

const REASON_APIS = {
  NSPrivacyAccessedAPICategoryFileTimestamp: /^_(stat|fstat|lstat|fstatat|getattrlist|getattrlistbulk|fgetattrlist|getattrlistat)$/,
  NSPrivacyAccessedAPICategoryDiskSpace: /^_(statfs|fstatfs|statvfs|fstatvfs)$/,
  NSPrivacyAccessedAPICategorySystemBootTime: /^_mach_absolute_time$/,
  NSPrivacyAccessedAPICategoryUserDefaults: /^_OBJC_CLASS_\$_NSUserDefaults$/,
};

/** Required-reason APIs that the binary imports (`nm -u`) and the privacy manifest does not explain. */
export function undeclaredApis(nmOutput, manifest) {
  const declared = new Set((manifest.NSPrivacyAccessedAPITypes ?? []).map((t) => t.NSPrivacyAccessedAPIType));
  const symbols = nmOutput.split(/\s+/);
  return Object.entries(REASON_APIS)
    .filter(([category, pattern]) => !declared.has(category) && symbols.some((s) => pattern.test(s)))
    .map(([category]) => category);
}

// ---------- tools ----------

function run(command, args, { env = {}, timeout = 5 * 60_000 } = {}) {
  const childEnv = { ...process.env, ...env };
  for (const name of Object.keys(childEnv)) if (name.startsWith('ASC_API_')) delete childEnv[name];
  const r = spawnSync(command, args, { env: childEnv, timeout, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const timedOut = r.error?.code === 'ETIMEDOUT';
  if (r.error && !timedOut) fail(`${command} could not be run (${r.error.code}).`);
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut };
}

function must(command, args, options) {
  const r = run(command, args, options);
  if (r.code !== 0) fail(`${command} ${args[0]} failed:\n${redact(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

const readPlist = (path) => JSON.parse(must('plutil', ['-convert', 'json', '-o', '-', path]));
const writePlist = (value, path) => {
  writeFileSync(path, JSON.stringify(value));
  must('plutil', ['-convert', 'xml1', path]);
};

function onlyApp(dir) {
  const apps = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.app')) : [];
  if (apps.length !== 1) fail(`Expected one .app in ${dir}, found ${apps.length}.`);
  return join(dir, apps[0]);
}

function report(problems, what) {
  if (problems.length) fail(`${what}:\n${problems.map((p) => `- ${p}`).join('\n')}`);
}

/** Info.plist and binary checks that hold before and after signing. */
function checkApp(app) {
  const info = readPlist(join(app, 'Info.plist'));
  const problems = infoProblems(info, versionConfig(process.env).bundle.iOS.bundleVersion);
  const archs = must('lipo', ['-archs', join(app, info.CFBundleExecutable)]).trim();
  if (archs !== 'arm64') problems.push(`the app holds ${archs}, not only arm64`);
  report(problems, 'App Store Connect would refuse this app');
  return info;
}

/** Runs `use(dir, file)` with the key in a private file, which is removed afterwards. */
function withKeyFile(credentials, use) {
  const dir = join(process.env.RUNNER_TEMP ?? tmpdir(), 'asc-key'); // the workflow also removes this path
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o700 });
  try {
    const file = join(dir, `AuthKey_${credentials.keyId}.p8`);
    writeFileSync(file, credentials.privateKey, { mode: 0o600, flag: 'wx' });
    return use(dir, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function unpack(ipa, use) {
  const dir = mkdtempSync(join(tmpdir(), 'ipa-'));
  try {
    must('unzip', ['-q', ipa, '-d', dir]);
    return use(onlyApp(join(dir, 'Payload')), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- commands ----------

function credentialsFromEnv() {
  const credentials = readCredentials(process.env);
  // GitHub masks a secret only as it was stored, not the cleaned-up form used here.
  if (process.env.GITHUB_ACTIONS) for (const v of [credentials.keyId, credentials.issuerId]) console.log(`::add-mask::${v}`);
  return credentials;
}

async function check() {
  const credentials = credentialsFromEnv();
  console.log('The three secrets are there and have the right form.');
  await findApp(credentials);
  console.log(`The key works, and the app record for ${BUNDLE_ID} exists.`);
  if (!(await mayBeAdmin(credentials))) {
    console.log('::warning::The key does not seem to have the Admin role. Signing without a certificate file needs an Admin key, so this run will probably fail at the signing step.');
  }
}

/**
 * `tauri icon` writes PNGs with an alpha channel, which App Store Connect does not take for the
 * 1024 px icon even when nothing is transparent. JPEG has none, so the detour drops it.
 */
function icon() {
  const png = 'src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png';
  const dir = mkdtempSync(join(tmpdir(), 'icon-'));
  const jpg = join(dir, 'icon.jpg');
  must('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100', png, '--out', jpg]);
  must('sips', ['-s', 'format', 'png', jpg, '--out', png]);
  rmSync(dir, { recursive: true, force: true });
  const properties = must('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', png]);
  report(['pixelWidth: 1024', 'pixelHeight: 1024', 'hasAlpha: no'].filter((p) => !properties.includes(p)).map((p) => `expected ${p}`), 'The App Store icon is not right');
  console.log('The App Store icon is 1024 × 1024 without an alpha channel.');
}

function prepare(archive) {
  const app = onlyApp(join(archive, 'Products/Applications'));
  copyFileSync(PRIVACY_MANIFEST, join(app, 'PrivacyInfo.xcprivacy'));
  const info = checkApp(app);
  for (const category of undeclaredApis(must('nm', ['-u', join(app, info.CFBundleExecutable)]), readPlist(PRIVACY_MANIFEST))) {
    console.log(`::warning::The app uses functions of ${category}, which ${PRIVACY_MANIFEST} does not explain. Apple may refuse the build.`);
  }
  // The archive is unsigned, so it carries no entitlements. An ad-hoc signature holds them, and the
  // export replaces it with the real one (Tauri does the same with a throwaway certificate).
  const dir = mkdtempSync(join(tmpdir(), 'entitlements-'));
  const plist = join(dir, 'app.plist');
  writePlist(entitlements(), plist);
  const frameworks = join(app, 'Frameworks');
  for (const name of existsSync(frameworks) ? readdirSync(frameworks) : []) must('codesign', ['--force', '--sign', '-', join(frameworks, name)]);
  must('codesign', ['--force', '--sign', '-', '--entitlements', plist, app]);
  rmSync(dir, { recursive: true, force: true });
  console.log(`The archive is ready to sign: version ${info.CFBundleShortVersionString}, build ${info.CFBundleVersion}.`);
}

export function signingHint(output) {
  if (/cloud signing permission/i.test(output)) return 'The key may not use cloud signing. Create a team key with the Admin role and replace the three secrets.';
  if (/PLA Update|agreement/i.test(output)) return 'Apple wants a new agreement accepted at developer.apple.com/account.';
  if (/maximum number of.*certificates/i.test(output)) return 'The team has too many distribution certificates. Revoke an unused one at developer.apple.com/account.';
  if (/authenticat|\b401\b|unauthori[sz]ed/i.test(output)) return 'Apple did not accept the key.';
  if (/no profiles|no signing certificate|provisioning profile/i.test(output)) return 'Apple did not hand out a certificate or profile. Check that the key has the Admin role and that the App ID exists.';
  return 'Xcode gives the reason in the lines above.';
}

function signArchive(archive, outDir) {
  const credentials = credentialsFromEnv();
  const options = join(mkdtempSync(join(tmpdir(), 'export-')), 'ExportOptions.plist');
  writePlist(
    { method: 'app-store-connect', destination: 'export', signingStyle: 'automatic', teamID: TEAM_ID, manageAppVersionAndBuildNumber: false, uploadSymbols: true },
    options,
  );
  const r = withKeyFile(credentials, (_dir, file) =>
    run(
      'xcodebuild',
      [
        '-exportArchive', '-archivePath', archive, '-exportPath', outDir, '-exportOptionsPlist', options,
        '-allowProvisioningUpdates', '-authenticationKeyPath', file,
        '-authenticationKeyID', credentials.keyId, '-authenticationKeyIssuerID', credentials.issuerId,
      ],
      // Xcode's export calls rsync and can break with Homebrew's.
      { env: { PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH}` }, timeout: 20 * 60_000 },
    ),
  );
  const output = redact(`${r.stdout}\n${r.stderr}`, credentials);
  console.log(output);
  if (r.timedOut) fail('Signing took longer than 20 minutes and was stopped.');
  if (r.code !== 0) fail(`Signing failed. ${signingHint(output)}`);
  const ipas = readdirSync(outDir).filter((n) => n.endsWith('.ipa'));
  if (ipas.length !== 1) fail(`Expected one signed IPA, found ${ipas.length}.`);
  console.log('The app is signed.');
}

function verify(ipa) {
  unpack(ipa, (app, dir) => {
    must('codesign', ['--verify', '--deep', '--strict', app]);
    const details = run('codesign', ['-dvv', app]).stderr; // holds the owner's name: not printed
    const problems = [];
    if (!/^Authority=(Apple|iPhone) Distribution/m.test(details)) problems.push('it is not signed with an Apple Distribution certificate');
    if (!details.includes(`TeamIdentifier=${TEAM_ID}`)) problems.push('it is signed by another team');
    const file = join(dir, 'entitlements.plist');
    writeFileSync(file, must('codesign', ['-d', '--entitlements', '-', '--xml', app]));
    problems.push(...entitlementProblems(readPlist(file)));
    if (!existsSync(join(app, 'PrivacyInfo.xcprivacy'))) problems.push('the privacy manifest is missing');
    const profile = join(app, 'embedded.mobileprovision');
    if (!existsSync(profile)) problems.push('the provisioning profile is missing');
    else if (/<key>(ProvisionedDevices|ProvisionsAllDevices)<\/key>/.test(must('security', ['cms', '-D', '-i', profile]))) problems.push('the provisioning profile is not an App Store profile');
    report(problems, 'The signed app is not right');
    const info = checkApp(app);
    console.log(`Signature, profile and entitlements are right: version ${info.CFBundleShortVersionString}, build ${info.CFBundleVersion}.`);
  });
}

/** Xcode 26's altool is reported to end with code 0 after a failed upload, so its text counts too. */
export function uploadResult(code, output) {
  if (code !== 0 || /UPLOAD FAILED/i.test(output)) return 'failed';
  if (/UPLOAD SUCCEEDED|No errors uploading/i.test(output)) return 'done';
  return /failed to upload|\bERROR:/i.test(output) ? 'failed' : 'unclear';
}

export function uploadHint(output) {
  if (/\b(90189|90478|90061)\b|redundant binary|already been used/i.test(output)) return 'This build number is taken. Start the workflow again; a new run gets a higher one.';
  if (/\b(90062|90186)\b|train version|previously approved version/i.test(output)) return 'This version is closed. Start the workflow again with a higher number in the "Version" field.';
  if (/\b(19209|401)\b|authenticat/i.test(output)) return 'Apple did not accept the key.';
  if (/agreement/i.test(output)) return 'Apple wants a new agreement accepted at developer.apple.com/account.';
  return 'Apple gives the reason in the lines above.';
}

async function upload(ipa) {
  const credentials = credentialsFromEnv();
  const appId = await findApp(credentials);
  const { CFBundleVersion: build, CFBundleShortVersionString: version } = unpack(ipa, (app) => readPlist(join(app, 'Info.plist')));
  const r = withKeyFile(credentials, (dir) =>
    run(
      'xcrun',
      [
        'altool', '--upload-package', ipa, '--platform', 'ios', '--apple-id', appId, '--bundle-id', BUNDLE_ID,
        '--bundle-version', build, '--bundle-short-version-string', version,
        '--api-key', credentials.keyId, '--api-issuer', credentials.issuerId,
      ],
      { env: { API_PRIVATE_KEYS_DIR: dir }, timeout: 25 * 60_000 },
    ),
  );
  const output = redact(`${r.stdout}\n${r.stderr}`, credentials);
  console.log(output);
  if (r.timedOut) fail('The upload took longer than 25 minutes and was stopped.');
  const result = uploadResult(r.code, output);
  if (result === 'failed') fail(`The upload failed. ${uploadHint(output)}`);

  // Ask App Store Connect itself, for up to 15 minutes, whether the build arrived.
  let state = null;
  for (let i = 0; i < 30 && (state === null || state === 'PROCESSING'); i++) {
    await sleep(30_000);
    state = await buildState(credentials, appId, build).catch(() => null);
  }
  if (state === 'INVALID' || state === 'FAILED') fail(`Apple refused build ${build} while processing it. The reason is in Apple's email to the account holder.`);
  if (state === null && result === 'unclear') fail(`The upload tool reported no success, and App Store Connect does not list build ${build}.`);
  const text =
    state === 'VALID'
      ? `Version ${version} (${build}) is in TestFlight. If it says "Missing Compliance", answer the encryption question there (docs/mobile.md).`
      : `Version ${version} (${build}) is uploaded, but Apple has not finished processing it. It appears in TestFlight later, or Apple emails what is wrong.`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

const COMMANDS = {
  check: [0, check],
  config: [
    1,
    (file) => {
      const config = versionConfig(process.env);
      writeFileSync(file, JSON.stringify(config));
      console.log(`Build number ${config.bundle.iOS.bundleVersion}`);
    },
  ],
  icon: [0, icon],
  prepare: [1, prepare],
  sign: [2, signArchive],
  verify: [1, verify],
  upload: [1, upload],
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, ...args] = process.argv.slice(2);
  try {
    const [count, command] = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : [];
    if (count !== args.length) fail('Usage: node scripts/testflight.mjs check | config <file> | icon | prepare <archive> | sign <archive> <dir> | verify <ipa> | upload <ipa>');
    await command(...args.map((a) => resolve(a)));
  } catch (e) {
    // Only messages written in this file are known to hold no secret.
    const message = e instanceof TestflightError ? e.message : `Unexpected error (${e?.name ?? 'unknown'}, ${e?.code ?? 'no code'}).`;
    for (const line of message.split('\n')) console.error(process.env.GITHUB_ACTIONS ? `::error::${line}` : line);
    process.exitCode = 1;
  }
}
