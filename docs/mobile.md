# Noesis on iOS and Android

Status (2026-12-11): first step. The phone apps build in CI, unsigned. They are not in the App Store
or Google Play yet, and phone sync is the next step.

## What is in this step

- **Same code base.** Tauri 2 builds the existing React app and Rust core for iOS and Android.
  Desktop-only parts (tray, global shortcut, single instance, updater, close-to-tray) are compiled
  out with `#[cfg(desktop)]` and the `desktop` capability. In the WebView, `isMobileApp()` and
  `isDesktopApp()` (`src/lib/platform.ts`) switch the updater and the quit handler off. On a phone,
  pending edits are saved whenever the app leaves the screen, because iOS and Android may stop an
  app in the background without warning.
- **Phone layout.** On touch screens whose shorter side is under 640 px (phones, upright or
  sideways), `MobileShell`
  (`src/components/shell/MobileShell.tsx`) replaces the sidebar layout. It has a searchable list
  of notes, one open note with a back button, and a tab bar with Notes, Today, Quick note and
  Settings. The note editor, quick note dialog, onboarding and settings are the same components as
  on the PC, made to fit a narrow screen. Databases, notebooks, graph and sources stay on the PC
  for now. Tablets and PCs keep the desktop layout.
- **Mobile config.** `src-tauri/tauri.ios.conf.json` and `src-tauri/tauri.android.conf.json` set
  the bundle identifier `app.noesis.mobile` (the desktop app keeps `app.noesis.desktop`, so its
  data folder does not move), iOS 15 or later, and Android 8 (API 26) or later.
- **CI** (`.github/workflows/mobile.yml`, on pull requests that touch the app). It generates the
  Xcode and Gradle projects with `tauri ios init` and `tauri android init`, then builds:
  - Android: an arm64 debug APK, uploaded as the `noesis-android-debug` artifact. Android signs it
    with a debug key, so it can be installed on an Android phone by hand.
  - iOS: an unsigned arm64 IPA, uploaded as `noesis-ios-unsigned`. An unsigned IPA cannot be
    installed on an iPhone; it only shows that the app builds.
- **Tests.** `tests/e2e/mobile.spec.ts` runs the app on a 390 × 844 touch screen (iPhone size):
  write a note, reopen it, quick note, search, today's note, settings, and no sideways scrolling.

## Known limits

- **Sync.** The folder picker is desktop-only (`pick_folder` in `src-tauri/src/lib.rs` returns an
  error on phones), so "Sync between PCs" cannot be set up on a phone yet. See the plan below.
- **Secrets on Android.** The `keyring` crate has no Android store and falls back to memory, so an
  AI key or sync code entered on Android is forgotten when the app closes. iOS uses the Keychain.
  Fix with an Android Keystore plugin before sync goes to phones.
- **Not run on a real phone yet.** CI builds the apps, and the layout is tested in a phone-sized
  browser, not in the iOS or Android WebView.

## Next step: sync on the phone

The PCs keep using the shared OneDrive folder. The phone reads and writes the same files in that
folder through the Microsoft Graph API (OAuth sign-in once on the phone), with the same format 2
encryption and the same 24-word sync code (PR #117). The sync engine already separates "where
batches go" from the rest (`SyncFolderIO` in `src/core/sync/folder.ts`), so only a Graph-backed
`SyncFolderIO` is new. The phone has a camera, so the PC can show the sync code as a QR code for
the phone to scan; Brave Sync does the same.

## What the owner must do before store builds

Nothing here is done by CI or by Claude: it needs the owner's Apple and Google accounts.

iOS (App Store / TestFlight):
1. In the Apple Developer account, register the App ID `app.noesis.mobile` (or choose another
   identifier and change `tauri.ios.conf.json`).
2. Create an App Store provisioning profile for it with the team's distribution certificate.
3. Create the app in App Store Connect.
4. Add the signing certificate, the profile and an App Store Connect API key as GitHub secrets of
   this repository. Eczam's TestFlight workflow already uses the same kind of secrets.

Android (Google Play):
1. Create an upload keystore and keep a copy somewhere safe; losing it blocks updates.
2. Create the app in Play Console with the package name `app.noesis.mobile`.
3. Add the keystore (base64) and its passwords as GitHub secrets.

After that, signing and a TestFlight / internal testing upload can be added to the workflow, and
the generated `src-tauri/gen/apple` and `src-tauri/gen/android` projects should be committed
(they are ignored in `.gitignore` today) so signing settings and icons stay in the repository.

## Building on a Mac

```
npm ci
npx tauri ios init
npx tauri ios dev        # simulator or a connected iPhone
npx tauri android init   # needs Android Studio, the NDK and NDK_HOME
npx tauri android dev
```
