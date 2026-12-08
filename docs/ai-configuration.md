# AI configuration

AI is optional. Without a provider, everything except AI chat, AI writing actions, OCR, transcription and audio overviews works. Search uses offline keyword search plus the local `local-hash-512` vectors.

Open **Settings → AI providers**, choose a provider, enter the API key and press **Test connection**.

## Providers

| Provider | Default base URL | Chat | Embeddings | TTS (audio overview) | Transcription / OCR |
|---|---|---|---|---|---|
| OpenAI | `https://api.openai.com/v1` | `gpt-5-mini` | `text-embedding-3-small` | `gpt-4o-mini-tts`, 2 voices → two-speaker dialogue (one voice per line, stitched) | `gpt-4o-mini-transcribe`; OCR via vision chat |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` | `gemini-embedding-001` | `gemini-2.5-flash-preview-tts`, native multi-speaker | Gemini multimodal |
| Anthropic Claude | `https://api.anthropic.com/v1` | `claude-sonnet-5-5` | — (falls back to local vectors) | — | OCR via vision; no audio transcription |
| Ollama (local) | `http://localhost:11434/v1` | `llama3.2` | `nomic-embed-text` | — | — (no image OCR) |
| OpenAI-compatible (LM Studio, vLLM, …) | `http://localhost:1234/v1` | user-set | user-set | user-set | transcription if set; no image OCR (vision is enabled for the OpenAI preset only) |

Every model name can be changed. The defaults are starting points, not recommendations. The audio overview UI checks the provider's capabilities. If the provider has no TTS model, the audio overview offers only the script and transcript and does not claim to produce audio. Two-speaker dialogue is offered only when the provider reports `multiSpeakerTts`.

## API keys

- **Desktop:** keys are stored in the Windows Credential Manager through the `keyring` crate (`secret_set` / `secret_get`). They never go into SQLite, settings, backups or logs.
- **Browser preview** (development only): keys are kept in `localStorage`, and the settings screen states that this is **not** secure storage.

## Consent for cloud providers

The first time an interactive feature would send content to a cloud provider, Noesis shows a consent dialog naming the provider (`providerWithConsent` in `src/app/services.ts`, `ConsentModal` in `src/components/shell/Overlays.tsx`). You can choose **Don't send**, **Allow** (once), or check **Always allow for this provider**. Standing consent can be toggled in **Settings → AI providers** or revoked in **Settings → Privacy**.

Background and passive operations—embedding chunks during source ingestion (`src/ingestion/pipeline.ts`) and embedding semantic/hybrid search queries (`src/features/search/SearchPage.tsx`)—never prompt. They use a cloud provider only when standing consent is already granted; otherwise they fall back to local `local-hash-512` vectors. **Test connection** sends only a fixed `"Reply with the single word: OK"` prompt with no user content and does not ask for consent.

### What counts as a local provider

Local servers do not ask for consent. For `openai`, `ollama`, and `custom` (OpenAI-compatible) configurations, `isLocalBaseUrl` (`src/ai/providers.ts`) treats a `baseUrl` as local **only** when its scheme is `http:` or `https:` and its hostname is one of these exact loopback hosts:

- `localhost`
- `127.0.0.1`
- `::1` or `[::1]`
- `*.localhost` (a subdomain ending in `.localhost`, e.g. `ollama.localhost`)

Any other address (such as a LAN IP, `0.0.0.0`, or a domain like `localhost.example.com`) is treated as a cloud provider and requires consent. **Google Gemini** and **Anthropic Claude** are always treated as cloud providers (`isCloud = true`).

## Private text and what is sent

Wrap sensitive text in `<private>...</private>` (case-insensitive; supports nesting; an unclosed `<private>` hides the rest of the page or field) to exclude it from interactive AI features and MCP responses (`src/core/privacy.ts`). Local in-app search still finds private text, and it remains in plaintext on disk, in backups, and in exports.

Text you type or paste into chat questions, Workspace Ask AI, Audio overview Focus, custom prompt instructions, or semantic search is redacted only if you wrap it in `<private>...</private>`. Note two current ingestion limits: raw source chunks are not yet redacted before provider embeddings during import (open finding AI-12 in [review-2026-12-08.md](security/review-2026-12-08.md)), and vision OCR fallback / audio transcription upload raw image or audio bytes (`src/ingestion/pipeline.ts`).

For the full feature-by-feature breakdown (what each AI feature sends, size caps, redaction, acceptance, and consent), see [Privacy & security](security/privacy-security.md#what-each-ai-feature-sends).

## Errors

Provider failures are mapped to typed `AiError` codes: `auth` (invalid key), `rate_limit`, `network` (offline or timeout), `bad_request` (for example an unknown model), `server`, `cancelled`, `consent`, `not_configured` and `unsupported`. All of them except `unsupported` are marked recoverable. They appear as toasts or inline messages with a retry option. The E2E test "invalid API key produces a recoverable error" covers this path with the mock server.

## Mock server for development

```bash
node scripts/mock-ai-server.mjs 11435   # OpenAI-compatible; valid key: test-key
```

Configure "OpenAI-compatible" with base URL `http://127.0.0.1:11435/v1` and key `test-key`.

## Verification status

The automated tests used only the mock server. The provider adapters have not been tested end to end against the real OpenAI, Gemini or Anthropic APIs in this repository's test runs. Treat them as **unverified against live APIs** until someone checks them manually with a real key (see `docs/implementation-status.md`).
