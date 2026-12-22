# Noesis on iOS and Android

Status (2026-12-11): the phone apps build in CI, unsigned, and can sync with the PCs through
OneDrive once the owner has made the Microsoft app registration below. They are not in the App
Store or Google Play yet. A workflow for TestFlight is ready and waits for the owner's API key
([TestFlight](#testflight)).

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
  of notes and databases, one open screen with a back button, and a tab bar with Notes, Today,
  Quick note and Settings; Today stays highlighted while today's note is open. Typing in the list's search box filters by title; pressing Enter (or
  **Search inside notes**) opens the full-text search, where the keyboard's Search key hides the
  keyboard to show the results; with the field empty it offers the last few searches that led to
  a note, which **Clear** forgets (`src/lib/recentSearches.ts`, kept on the device only). A row of shortcuts under it opens
  Favorites, Tasks, Databases and the Trash. The note editor, these screens, the quick note
  dialog, onboarding and settings are the same components as on the PC, made to fit a narrow
  screen. Notebooks, graph and sources stay on the PC for now. Tablets and PCs keep the desktop
  layout.
- **Formatting above the keyboard.** While a note has the keyboard, a bar of buttons takes the tab
  bar's place: the block menu ("/"), a link to another note ("[["), to-do, bulleted and numbered lists, a heading, bold, italic,
  outdent and indent, undo and redo, and a button that puts the keyboard away. The buttons keep the
  editor's focus, so the keyboard stays up. On iOS, where the keyboard covers the page, the bar
  moves up by the keyboard's height (`visualViewport`); Android shrinks the page instead
  (`src/components/shell/KeyboardBar.tsx`, `src/editor/activeEditor.ts`).
- **Android back button.** Noesis keeps its own screen history, so the back button or gesture
  would otherwise close the app from any screen. While the QR scanner, a dialog or menu, or any
  screen other than the notes list is open, the app takes the button over and closes or steps back
  in that order; on the notes list with nothing open it leaves the button to Android
  (`src/app/androidBack.ts`, `onBackButtonPress` from `@tauri-apps/api/app`).
- **Sync status and offline.** Once sync is set up, a chip next to the Notes heading says where it
  stands: syncing, synced and when, offline, paused, waiting for the sync code, a problem, or how
  many conflicts there are; tapping it opens Settings → Sync, which lists the conflicts. With no
  connection, a phone skips sync rounds instead of reporting an error (`navigator.onLine`, and a
  failed request is treated the same); notes keep saving on the phone and go out with the first
  round after the connection is back, which starts as soon as the phone is online again.
- **Sorting.** **Recent** / **A–Z** above the list; Recent groups notes under Today, Yesterday,
  Previous 7 days, Previous 30 days and Older; A–Z follows the app language's alphabet and
  orders numbers by value (`src/lib/notesSort.ts`).
- **Daily notes.** On a daily note, the bar at the top shows its date with buttons for the day
  before and after; a day without a note gets one, as from the calendar on the PC.
- **Scroll position.** Each screen opens at its top the first time; coming back to the list or a
  note returns to where it was left (`src/lib/scrollMemory.ts`). A link to a block in a note is
  left to the editor's own scrolling. Tapping Notes while on the list goes back to its top.
- **Long lists.** Rows off screen are skipped until scrolled to (`content-visibility: auto`), so a
  list of thousands of notes stays quick to open and scroll.
- **Note previews.** Under each note's title, the list shows when it was edited and the start of
  its text on one line, stopping before any `<private>` section (`src/lib/snippet.ts`,
  `listSnippets` in `src/core/repos/pages.ts`).
- **Row menu.** Each note in the list has a ⋯ button; holding a row for half a second opens the
  same menu (favorite, pin, move to trash with Undo); pinned notes wait under their own heading at
  the top of the list, and a finger that moves is left to scroll
  (`src/components/shell/NoteRow.tsx`). Swiping a row left past the red trash mark moves it to the
  trash with Undo; a shorter swipe springs back, and only a mostly sideways move counts
  (`src/lib/rowSwipe.ts`).
- **No light flash at start.** `public/theme-early.js` applies the last theme before the app loads,
  so a dark theme stays dark while the database opens.
- **Pull to refresh.** Pulling the notes list down from the top and letting go past 72 px syncs
  now when sync is on, and reloads the list either way (`src/components/shell/PullToRefresh.tsx`).
- **Mobile config.** `src-tauri/tauri.ios.conf.json` and `src-tauri/tauri.android.conf.json` set
  the bundle identifier `app.noesis.mobile` (the desktop app keeps `app.noesis.desktop`, so its
  data folder does not move), iOS 15 or later, and Android 8 (API 26) or later.
- **CI** (`.github/workflows/mobile.yml`, on pull requests that touch the app). It generates the
  Xcode and Gradle projects with `tauri ios init` and `tauri android init`, then builds:
  - Android: an arm64 debug APK, uploaded as the `noesis-android-debug` artifact. Android signs it
    with a debug key, so it can be installed on an Android phone by hand.
  - iOS: an unsigned arm64 IPA, uploaded as `noesis-ios-unsigned`. An unsigned IPA cannot be
    installed on an iPhone; it only shows that the app builds.
- **App icons.** `src-tauri/icons/mobile/` holds the phone icon sources: `app-icon.svg` (full
  bleed, no transparency, for iOS where the system rounds the corners), and for Android an adaptive
  icon in three layers (`android-bg.svg`, `android-fg.svg` with the art inside the safe circle, and
  `android-monochrome.svg` for Android 13 themed icons). `icon.json` ties them together. CI runs
  `tauri icon` on it after generating each project, so the APK and IPA carry the Noesis icon
  instead of Tauri's, and uploads the generated sizes as `noesis-android-icons` and
  `noesis-ios-icons` to look at.
- **Tests.** `tests/e2e/mobile.spec.ts` runs the app on a 390 × 844 touch screen (iPhone size):
  write a note, reopen it, quick note, search, today's note, settings, search inside notes,
  favorites, tasks, databases, the trash and the sync chip, with no sideways scrolling.

## Sync on the phone

The recommended way is the sync server: **Join with QR or words** and nothing else to set up on the phone
([sync-relay.md](sync-relay.md), which also has the owner's setup). It needs `NOESIS_SYNC_RELAY_URL` in the
build. The rest of this section is about OneDrive, now under **Other ways to sync**.

The PCs keep syncing through the "Noesis Sync" folder that the OneDrive app keeps on disk. A phone
has no such folder, so it reads and writes the same files over the internet with Microsoft Graph.
The folder format, the encryption (format 2) and the 24-word sync code are the same as on the PCs
(`src/core/sync/folder.ts`); only the transport is new.

- **Sign-in** (`src/core/sync/onedrive.ts`, `src/app/onedrive.ts`). OAuth 2.0 device code flow:
  Settings → Sync shows a short code and opens microsoft.com/devicelogin, the user types the code
  there and agrees, and the app polls for tokens. Scopes: `Files.ReadWrite offline_access`. The
  refresh token is kept in the phone's secret store; the access token only in memory. There is no
  client secret (public client).
- **Folder.** After sign-in the phone looks for folders named "Noesis Sync" (at the top of
  OneDrive and by search) and lists them with where they are; the user picks the one the PCs use,
  or makes a new one at the top of OneDrive if no PC syncs yet. The folder is remembered by its
  OneDrive item id, so moving or renaming it later does not break sync.
- **Files** (`graphFolderIO`). `workspace.json` and `devices/<id>/…` are read and written by
  path under that folder; uploads over 4 MB go through an upload session in 5 MB chunks, missing
  folders are made when OneDrive does not make them itself, and throttling (429/503) is retried
  after the time Graph asks for. Only names of letters, digits, `.`, `_` and `-` are accepted, so
  page script cannot reach other files in the user's OneDrive (the token itself can: that is what
  `Files.ReadWrite` grants).
- **Sync code.** On the phone, the code field has **Scan QR code**. On a PC, Settings → Sync →
  **Show sync code** now also shows the code as a QR code (`src/lib/qr.ts`, alphanumeric mode,
  level M, "NOESIS SYNC" followed by the first four letters of each word, about 41 × 41 modules).
  Scanning uses the official Tauri barcode-scanner plugin with the camera drawn behind a
  transparent page and a Cancel button; iOS asks for the camera with the text in
  `src-tauri/Info.ios.plist`. Typing the 24 words still works everywhere.
- **Secrets on Android.** The `keyring` crate has no Android store and kept secrets only in
  memory. On Android, `secret_get/set/delete` keep them with `android-native-keyring-store` (by
  the keyring authors): each value is encrypted with an AES key held in the Android Keystore, in
  the phone's secure hardware where it has one, and the encrypted value sits in the app's own
  SharedPreferences. The key never leaves the Keystore, and other apps can read neither. Secrets
  that earlier test builds kept in a plain `secrets.json` are moved into the Keystore on first use,
  and the file is then removed. Without a working Keystore the app reports an error instead of
  falling back to a plain file. iOS keeps using the Keychain.
- **When it syncs.** Every two minutes while open, when the app comes back to the screen, and with
  **Sync now**. Edits are saved when the app leaves the screen and go out in the next round.
- **Tests.** `tests/unit/onedrive.test.ts` runs sign-in, token refresh, throttling, paging, large
  uploads and a PC (folder) and a phone (Graph) syncing pages both ways against a fake Microsoft
  endpoint. `tests/unit/qr.test.ts` checks the published HELLO WORLD codewords and decodes every
  generated symbol with the jsQR reader.

## Microsoft app registration (owner's step)

Until this is done, the phone app says "OneDrive sign-in is not set up in this build". Claude
does not create or change anything in Microsoft or GitHub accounts.

1. Sign in at https://entra.microsoft.com (a personal Microsoft account works) and open
   **App registrations → New registration**.
2. Name: `Noesis`. Supported account types: **Accounts in any organizational directory and
   personal Microsoft accounts**. Redirect URI: leave empty. Register.
3. **Authentication → Advanced settings → Allow public client flows: Yes**, then Save. The device
   code sign-in needs this.
4. **API permissions → Add a permission → Microsoft Graph → Delegated permissions**: add
   `Files.ReadWrite` and `offline_access` (`User.Read` may already be there; it can stay). No admin
   consent is needed for a personal account.
5. Do not create a client secret or certificate; the phone app is a public client.
6. Copy the **Application (client) ID** from the Overview page and add it to this GitHub
   repository as an Actions **variable** (Settings → Secrets and variables → Actions → Variables)
   named `NOESIS_MS_CLIENT_ID`. It is not a secret. The mobile workflow passes it to the build as
   `VITE_MS_CLIENT_ID`; for a local build, set `VITE_MS_CLIENT_ID` in the environment.

If only personal accounts should sign in, choose "Personal Microsoft accounts only" in step 2 and
set `VITE_MS_TENANT=consumers` for the build.

## Not tested yet

- Nothing has run on a real phone: CI builds the apps, unit tests run the Graph and QR code, and
  the layout is tested in a phone-sized browser.
- To check on a phone after the registration: sign in to OneDrive, pick the PCs' folder, scan the
  QR from a PC, then add a note on the phone and see it on the PC after its OneDrive app has
  synced (and the other way round).
- Offline on a phone: turn on flight mode, write a note, check the chip says offline, turn flight
  mode off, and see the note reach the PC. The chip and the round on reconnect have been tested
  only in logic and in a browser.
- Add a photo from the formatting bar on both phones: take a picture with the camera and pick one
  from the library; Android's file chooser in the web view has not been tried yet.
- iPhone edge swipe: open a note, swipe in from the left edge and see the notes list; with a menu
  open the swipe should do nothing; a vertical scroll near the edge should not go back.
- Page menu on both phones: **Copy as Markdown** should paste into Notes or WhatsApp; also try
  **Export as Markdown**, whose native save dialog has not been tried on a phone yet.
- Tap into the search box and a note's title on an iPhone: the page should not zoom in.
- Hold a note in the list: the menu should open without the system's text selection or link
  preview, and scrolling the list should never open it.
- Scroll far down the list, open a note and go back (button, Android back, iOS edge swipe): the
  list should come back at the same place, and the note should have opened at its top.
- Swipe a note left on both phones: it should follow the finger, go to the trash past the red mark
  and spring back otherwise; scrolling up and down, and the iOS swipe back from the left edge,
  should never drag a row.
- Start in dark mode on both phones: the native launch screen before the web view is still the
  system default and may show briefly; the app itself should not flash light.
- Pull to refresh: on both phones, pull the notes list down from the top and let go; it should sync
  and reload without fighting the iOS rubber-band scroll.
- Formatting bar: on both phones, that it sits right on top of the keyboard and moves with it
  (iOS keyboards with a suggestion row, Android with gesture navigation).
- Android back button: open a note, a dialog, the scanner and a menu, and press back each time; on
  the notes list, back should leave the app.
- Android Keystore: the build compiles it, but saving, reading after a restart and removing the
  sync code and the OneDrive sign-in have not run on a phone. Check: set up sync, close the app
  fully, open it again and see that it syncs without asking for the code.

## What the owner must do before store builds

Nothing here is done by CI or by Claude: it needs the owner's Apple and Google accounts.

iOS (App Store / TestFlight):
The iPhone app is called **Anthracite**, because the name Noesis was taken in the App Store. The name is
set in `tauri.ios.conf.json` and `src/lib/brand.ts`; the PC and Android apps, the `Noesis Sync` folder and
the file formats keep the name Noesis.

The App ID `app.noesis.mobile` and the app record in App Store Connect exist. What is left is under
[TestFlight](#testflight).

Android (Google Play):
1. Create an upload keystore and keep a copy somewhere safe; losing it blocks updates.
2. Create the app in Play Console with the package name `app.noesis.mobile`.
3. Add the keystore (base64) and its passwords as GitHub secrets.

After that, signing and an internal testing upload can be added to the workflow.

## TestFlight

`.github/workflows/testflight.yml` builds the iPhone app from `main`, signs it and uploads it. It
runs only when the owner starts it. There is no certificate or profile file: Apple keeps the
certificate and signs with it (cloud signing), and an App Store Connect API key asks for that. This
workflow has not run with a real key yet.

### Set up once (a phone is enough)

Use the browser, not the App Store Connect or GitHub app. If a page is cut off, ask the browser for
the desktop site.

1. Open https://appstoreconnect.apple.com/access/integrations/api (**Users and Access →
   Integrations → App Store Connect API → Team Keys**). The first time, the account holder has to
   press **Request Access**.
2. Make a key with **+**: any name, access **Admin**. A lower role can upload but cannot use cloud
   signing.
3. Note the **Issuer ID** above the list and the **Key ID** next to the new key.
4. **Download** the key. Apple offers it only once; keep `AuthKey_….p8` in a private place, such as
   a password manager. It is a text file: on an iPhone, if Files does not show the text, make a copy
   and rename it to end in `.txt`. Copy all of it, with the BEGIN and END lines.
5. In this repository on github.com, open **Settings → Secrets and variables → Actions → New
   repository secret** and add three secrets. The names must match exactly:

   | Name | Value |
   | --- | --- |
   | `ASC_API_KEY_ID` | the Key ID |
   | `ASC_API_ISSUER_ID` | the Issuer ID |
   | `ASC_API_PRIVATE_KEY` | the text of the `.p8` file |

   Put them nowhere else: not in a variable, an issue or a chat. Lost line breaks and extra spaces
   in the key are repaired by the workflow.
6. For the sync server in this build, `NOESIS_SYNC_RELAY_URL` must be set ([sync-relay.md](sync-relay.md)).
   For OneDrive sign-in, `NOESIS_MS_CLIENT_ID` must be set as well (see above).

### Send a build

1. **Actions → TestFlight → Run workflow**, branch `main`. Leave the version empty to use the one in
   `src-tauri/tauri.conf.json`. Once a version has been released in the App Store, type a higher one.
2. The first minute checks the secrets, the key and the app record, and says what is wrong. The whole
   run takes roughly half an hour, part of it waiting for Apple.
3. In App Store Connect → **TestFlight**, answer the encryption question if the build says "Missing
   Compliance", then add yourself to an internal group. Install with the TestFlight app.

The build number is `<run>.<attempt>` of this workflow, so each upload is higher than the last. The
desktop's `v0.1.N` versions do not change. Renaming the workflow file restarts the count, and Apple
then refuses builds of the same version.

If the key leaks or is no longer needed, **revoke** it on the page from step 1; an Admin key can do
almost anything in the team's account.

### The encryption question (owner's answer)

Apple asks for each build whether the app uses encryption that is not exempt from export rules. The
project does not answer it: `ITSAppUsesNonExemptEncryption` is left out on purpose, so App Store
Connect asks. The facts to answer with:

- Connections to the sync server, OneDrive, AI services and web pages use HTTPS. Part of it runs through the TLS library
  built into the app (rustls), not through iOS.
- With sync on, notes are encrypted before they go to the sync server or OneDrive: AES-256-GCM, with keys from
  HKDF-SHA256 or, for older folders, PBKDF2-SHA256. These are published standard algorithms, run by
  the system's web view; there is no home-made cipher (`src/core/sync/folder.ts`).
- Sync codes and sign-ins are kept in the iOS Keychain. The notes database itself is not encrypted.

Whether this counts as exempt, and whether a yearly report or a French declaration is needed, is a
legal answer that only the account owner can give. Apple explains the choices at
https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations.
Once decided, the key can be added to `src-tauri/Info.ios.plist` so Apple stops asking.

### How it signs

`scripts/testflight.mjs` holds the steps. The build makes an unsigned archive without seeing any
secret. The script then checks what App Store Connect looks at (iOS 26 SDK, arm64 only, icon, launch
screen, iPad orientations, permission texts), adds `src-tauri/ios/PrivacyInfo.xcprivacy` and the
entitlements, and lets `xcodebuild -exportArchive` sign it. Before the upload it checks the
certificate type, the team, the profile and the entitlements, including the app's own Keychain group.
The repository is public, so the signed app is not kept as an artifact and the key file is deleted.
`mobile.yml` runs the steps up to the signature on every pull request that touches the app.

## Building on a Mac

```
npm ci
npx tauri ios init
npx tauri ios dev        # simulator or a connected iPhone
npx tauri android init   # needs Android Studio, the NDK and NDK_HOME
npx tauri android dev
```
