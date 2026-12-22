# Sync server (relay)

The recommended way to sync a phone and a PC: choose **Start sync** on one device, then scan its QR
code or type its 24 words on the other. There is no account, no OneDrive sign-in and no folder to
pick. It follows Brave Sync, which was studied for the sync code
([sync design](architecture/sync-design.md#sync-code-brave-sync-model-2026-12-11)).

The devices meet on a small server that this repository contains in `relay/`: a Cloudflare Worker with
one SQLite-backed Durable Object per sync chain. The owner runs it on their own Cloudflare account.
Syncing through a folder or OneDrive works as before; both are under **Other ways to sync**.

Status (2026-12-22): written and tested with the server's own code in memory. **It has not been
deployed yet**, and no real phone or Windows app has used it.

- [How it works](#how-it-works)
- [What the server can see](#what-the-server-can-see)
- [Limits, abuse and expiry](#limits-abuse-and-expiry)
- [Cloudflare plan](#cloudflare-plan)
- [Set it up from a phone](#set-it-up-from-a-phone)
- [Not done, not verified](#not-done-not-verified)

## How it works

The folder format and its encryption do not change (`src/core/sync/folder.ts`): the server is one more
place for the same files, reached through the same `list`, `read`, `write` interface.

- `workspace.json`: a random salt, and the folder's random data key sealed with a key from the sync code
- `devices/<device>/ops-<from>-<to>.bin`: sealed batches of changes, written once
- `devices/<device>/ack.bin`: what that device has merged, sealed

### Signing in without an account

The 24 words are 32 random bytes. Two independent keys come from them with HKDF-SHA256:

| Key | HKDF salt and label | Used for |
| --- | --- | --- |
| Code key | random salt from `workspace.json`, `noesis-sync-folder code key v2` | Unwraps the data key that opens the notes. Never leaves the device |
| Sign-in secret | 32 zero bytes, `noesis-sync-relay sign-in v1` | Sent with each request as a bearer token over HTTPS |

The **chain id** is the SHA-256 of the sign-in secret. The server hashes the token it receives and goes
to the chain with that id, so it has no list of secrets to keep or lose. The token has 256 random bits:
a chain cannot be guessed, and a wrong token only finds a chain that does not exist.

Knowing the sign-in secret does not help to open notes. One consequence had to be closed in the
client: `workspace.json` names the label of the code key, and a hostile server could have named the
sign-in label there, to make the device use a key the server knows. A label other than ours is now
refused as damaged (`parseWorkspace`, with a test).

There are no timestamps in requests, so a wrong clock on a device does not stop it from signing in.
Order comes from a change number the server counts up. (Merging still refuses changes stamped more
than a day ahead; see the sync design.)

### Requests

| Request | Does |
| --- | --- |
| `GET /v1/changes?since=N` | Files stored after change N, and the current number. With nothing new this reads only a few rows |
| `PUT /v1/file` | Stores one file. Path and exact length are in the `x-sync-path` and `x-sync-size` headers |
| `POST /v1/read` | Returns several files in one reply, up to about 8 MB |
| `DELETE /v1/chain` | Removes the chain and everything in it |
| `GET /v1/health` | Says that the server is up; needs no token |

Paths are in a header or the body rather than the address, because addresses are what request logs keep.

Rules the server applies:

- Only the three kinds of path above exist. Anything else is refused.
- Only storing `workspace.json` makes a chain, and only when there is none. It never changes after that.
  Of two devices that make the same chain at once, one wins and the other is told so.
- A batch is written once. The same bytes again are fine; other bytes are refused.
- An upload counts only when all of it arrived: the length must be the announced one, and a file is
  stored in one transaction. Half a file is never kept.
- Sealed files must start with `NSY2`. This stops a faulty app from storing readable notes; it does not
  prove encryption, which only the devices can check.
- Files are kept in pieces of 1 MiB because a SQLite row has a size limit.

**An upload whose answer got lost.** The device sends the changes again, sealed with a fresh random
value, so the bytes differ and the server refuses them. The device then reads the stored file: if it
opens and holds the same changes, they count as sent. If not, two devices share one identity, and that
is reported.

### When it syncs

While Noesis is on screen it asks for changes every 30 seconds, otherwise every two minutes while it
runs. It also syncs when it comes to the front, when the connection returns, and when it leaves the
screen, so a note written on the phone has a chance to go out before the phone is put away. When nothing
changed, that is one small request. After failures the wait grows from 1 to 30 minutes; **Sync now** does
not wait. When the server says "slow down", a request is retried up to three times, as with OneDrive.

### Leaving and deleting

- **Stop syncing on this device** forgets the code here. The chain and the other devices go on.
- **Delete from server** removes the chain for everyone. Every device keeps its notes; the others say
  that the chain is gone.
- **A lost device cannot be removed on its own**: it knows the code. Choose Delete from server, then start
  a new chain and join the others with the new words. Notes that were already on the lost device
  stay readable there.

## What the server can see

It **cannot** see titles, text, tags, tasks, file names, device names, the 24 words or the keys. It can
see, and so can Cloudflare, which runs it:

| What | Kept by the server |
| --- | --- |
| The chain id (a random-looking number; the same for all devices of one person) | yes, as long as the chain exists |
| Random device ids, and so how many devices there are | yes, in file paths |
| How many files each device wrote, their sizes, their order, and the counters in their names (roughly how many changes) | yes |
| The day the chain was last used and when it was made | yes, rounded to about a day / exact |
| IP addresses (so roughly where and which provider) and the time of each request | not stored by our code; used in memory to limit requests. Cloudflare processes them |
| The sign-in secret | in memory during a request; never stored or logged |

Request logging is off (`observability` in `relay/wrangler.toml`) and the code writes no logs.

Someone who controls the server or the Cloudflare account **can**: delete or withhold files, show an
older state, count activity, and see the sign-in secret as it passes. They **cannot** read notes, change
them unnoticed, or slip in notes of their own: each file is authenticated with AES-GCM, tied to its path,
and names the batch before it. Withheld files are noticed only when a later file refers to them.

Anyone with the 24 words can read and change everything. They are the key.

If others use the owner's server, the owner handles their IP addresses and encrypted data. Privacy
laws such as KVKK and GDPR may then ask for a notice; that is for the owner to decide.

## Limits, abuse and expiry

| Limit | Value |
| --- | --- |
| One file | 32 MB; changes are split into batches of a few MB |
| One chain | 200 MB and 50,000 files |
| Chains in total | 20 (`MAX_CHAINS` in `relay/wrangler.toml`), so that 20 full chains stay below 5 GB |
| Requests | about 600 a minute per address and 600 per chain; 5 new chains a minute per address |

**The server's address is public**: it is built into the apps, and the apps can be downloaded. Anyone could
therefore use it. What keeps that in bounds:

- The number of chains and their size are capped, so the storage cannot run over.
- **New chains can be switched off** once your devices are connected: run the workflow again with
  *New sync chains: off*. Existing chains, and new devices joining them, keep working. This is the
  recommended state for a personal server.
- Web pages from other sites are refused by origin. This stops other sites' visitors, not a program.
- What is left: somebody can use up the day's free requests. Sync then waits until midnight UTC and the
  notes stay on the devices. On the free plan this costs nothing.

**When the space is full**, changes stay on the device and Settings says so. There is no clean-up of old
batches yet (compaction), so the history only grows. Deleting the chain and starting again stores just the
current notes.

**Expiry.** A chain is removed after **365 days without a single request from any of its devices**. A chain
that never received any notes goes after 7 days. Times are the server's, not the devices'.

This does not lose notes a device has: every device keeps its full database, and one that comes back
later says "the sync server no longer has this chain" and can start a new one with everything it holds.
The one case to know about: a change that was sent by a device which was then lost, and that no other
device fetched during that whole year, exists only on the server and goes with the chain.

## Cloudflare plan

The free plan is enough. Checked in Cloudflare's documentation on 2026-12-22:

| Free plan | Source |
| --- | --- |
| No payment card: "Start building for free — no credit card required" | [workers.cloudflare.com](https://workers.cloudflare.com/) |
| Durable Objects are included, with SQLite storage only | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| 100,000 Durable Object requests, 13,000 GB-s, 5 million rows read and 100,000 rows written a day; 5 GB stored in total | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| 100,000 Worker requests a day, 10 ms CPU time per request, 128 MB memory, 100 MB request body | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| 8 MB per SQLite row or blob; 1 GB per object according to the FAQ on this page, 10 GB according to its table | [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Over a limit, requests fail until 00:00 UTC; nothing is charged | the pages above |
| Limits per address (rate limiting binding) | [Rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/); the page names no plan |

The card statement is on Cloudflare's product page; the developer documentation does not mention cards. If
Cloudflare asks for one, stop and check that you did not choose a paid plan.

R2 is not used.

A device with Noesis on screen for 8 hours makes about 1,000 requests a day, and one running all day in the
background about 700. The free plan carries dozens of devices.

## Set it up from a phone

Use the browser. If a page is cut off, ask the browser for the desktop site. Nothing here is done by an
agent: it needs your Cloudflare and GitHub accounts.

### 1. Cloudflare

1. Make a free account at https://dash.cloudflare.com/sign-up and confirm the e-mail. No domain is
   needed. Choose the free plan if asked.
2. Open **Workers & Pages** once. Cloudflare then gives the account an address that ends in
   `.workers.dev`. The first part becomes public, so change it there if it shows your name.
3. On the same page, copy the **Account ID**
   ([where to find it](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)).
4. Open https://dash.cloudflare.com/?to=/:account/api-tokens and choose **Create Token**. Under **Permission
   policies → Custom**, pick **Edit Cloudflare Workers**
   ([Cloudflare's steps](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)).
   Limit it to this one account. Copy the token; it is shown once.

### 2. GitHub

1. In this repository on github.com: **Settings → Secrets and variables → Actions → New repository secret**.
   Add two secrets, with exactly these names:

   | Name | Value |
   | --- | --- |
   | `CLOUDFLARE_API_TOKEN` | the token |
   | `CLOUDFLARE_ACCOUNT_ID` | the account ID |

   Put the token nowhere else: not in a variable, an issue or a chat.
2. **Actions → Sync relay → Run workflow**, branch `main`, *New sync chains: on*. It takes a minute or two.
3. Open the finished run. Its summary shows the server's address, such as
   `https://noesis-sync-relay.example.workers.dev`.
4. **Settings → Secrets and variables → Actions → Variables → New repository variable**: name
   `NOESIS_SYNC_RELAY_URL`, value that address. It is not secret.

### 3. The apps

1. The address is built in, so both apps need a new build: run **TestFlight** for the iPhone; the Windows app gets
   it with the next release from `main`.
2. On the PC: **Settings → Sync → Start sync**. On the phone: **Settings → Sync → Join with QR or words**, then scan.
3. When all your devices are connected, run **Sync relay** again with *New sync chains: off*.

To update the server later, run the workflow again; chains are kept. To shut it down, delete the Worker
`noesis-sync-relay` in the Cloudflare dashboard, which deletes all chains with it, and remove the token.

If a device already syncs through a folder or OneDrive and should move: sync all devices, choose **Stop
syncing** on each, then start here. Notes stay on the devices, and rows they share are recognised as the
same.

## Not done, not verified

- **Pictures and other attached files do not sync**, as with the other two ways. The app says so.
- No compaction: a chain grows until it is full. A device that joins downloads the whole history and holds
  it in memory while merging, up to the 200 MB of a chain; this has not been measured on a phone.
- Not verified: a real deployment, the workflow itself, the `wrangler.toml` against Cloudflare, the 10 ms
  CPU limit with files of several MB, the rate limiter on the free plan, real phones, and iOS giving the
  app time for the last upload when it goes to the background.

## For developers

- `relay/src/protocol.ts` (paths, limits), `store.ts` (SQLite), `handler.ts` (requests), `index.ts` (Cloudflare).
  The tests run them on `node:sqlite` (`tests/relay-server.ts`); `index.ts` runs on a stand-in for Cloudflare's storage.
- `src/core/sync/relay.ts` is the client, `src/app/relay.ts` its state in the app. `VITE_SYNC_RELAY_URL` sets
  the address at build time; without it Settings says the server is not set up in this build. The app
  accepts `https://` addresses, and `http://localhost` for development.
- Requests go through the Tauri HTTP plugin. Its scope already allows `https://*`, which AI providers and
  OneDrive need, so no permission was added; a narrower rule for the server would change nothing while that
  one exists. The client calls only the built-in address and follows no redirects.
- To call a server from the browser preview, set `EXTRA_ORIGINS` in the Worker to the preview's origin.
- Tests: `tests/unit/relay-server.test.ts`, `relay-worker.test.ts`, `relay-client.test.ts`, `relay-app.test.ts`, and two browsers in
  `tests/e2e/sync-relay.spec.ts`.
