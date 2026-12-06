/**
 * Secret masking for text that AI agents write into Noesis through the Node MCP sidecar.
 *
 * Agents sometimes paste terminal output, so API keys, tokens and sign-in links must not
 * end up in a note by accident. This is a safety net with known patterns, not a guarantee:
 * agents are also told never to write secrets.
 *
 * Placeholders deliberately avoid the words the generic rule below looks for ("secret",
 * "token", "key" followed by `:` or `=`), so masking an already masked text changes nothing.
 */

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED private-key]'],
  [/\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED api-key]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, '[REDACTED github-credential]'],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED aws-credential]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED google-credential]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED slack-credential]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED jwt]'],
  [/\b(Bearer|Basic)\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):(?!\[REDACTED)([^/\s@]+)@/gi, '$1$2:[REDACTED]@'],
  [
    /((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization)\w*["']?\s*[:=]\s*["']?)(?!\[REDACTED)([^\s"',;]{4,})/gi,
    '$1[REDACTED]',
  ],
];

const AUTH_URL = /https?:\/\/\S*(oauth|authorize|\/auth|login|signin|callback|[?&](code|state|code_challenge|access_token|id_token)=)/i;
/** A wrapped continuation line: no spaces, and either long or clearly part of a query string. */
const URL_CONTINUATION = /^\S+$/;

function looksLikeContinuation(line: string): boolean {
  const t = line.trim();
  return URL_CONTINUATION.test(t) && (t.length >= 25 || /[=&%]/.test(t));
}

/** Sign-in links wrap across terminal lines; mask the link and its continuation lines. */
function maskAuthUrls(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (AUTH_URL.test(lines[i])) {
      out.push('[REDACTED sign-in-link]');
      while (i + 1 < lines.length && looksLikeContinuation(lines[i + 1])) i++;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

export function maskSecrets(text: string): string {
  let t = maskAuthUrls(text);
  for (const [re, rep] of PATTERNS) t = t.replace(re, rep);
  return t;
}

/** Masks every string inside a JSON-like value (tool arguments). */
export function maskDeep<T>(value: T): T {
  if (typeof value === 'string') return maskSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskDeep(v)])) as T;
  }
  return value;
}
