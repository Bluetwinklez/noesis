import { describe, expect, it } from 'vitest';
import { isLocalBaseUrl, OpenAICompatibleProvider } from '../../src/ai/providers';
import { DEFAULT_AI_CONFIG } from '../../src/ai/types';

function makeProvider(baseUrl: string) {
  return new OpenAICompatibleProvider('custom', { ...DEFAULT_AI_CONFIG, provider: 'custom', baseUrl }, null);
}

describe('isLocalBaseUrl', () => {
  it.each([
    'http://localhost:11434/v1',
    'https://localhost/v1',
    'http://LOCALHOST:8080/v1',
    'http://127.0.0.1:11434/v1',
    'https://127.0.0.1/v1',
    'http://[::1]:11434/v1',
    'https://[::1]/v1',
    'http://ollama.localhost:11434/v1',
    'https://sub.domain.localhost/v1',
  ])('treats %s as local', (url) => {
    expect(isLocalBaseUrl(url)).toBe(true);
    expect(makeProvider(url).isCloud).toBe(false);
  });

  it.each([
    'https://localhost.attacker.example/v1',
    'http://localhost.evil.com:11434/v1',
    'https://127.0.0.1.attacker.example/v1',
    'https://localhost@attacker.example/v1',
    'https://api.openai.com/v1',
    'https://my-localhost.example/v1',
    'https://.localhost/v1',
    'file://localhost/etc/passwd',
    'not-a-url',
    '',
  ])('treats %s as cloud (requires consent)', (url) => {
    expect(isLocalBaseUrl(url)).toBe(false);
    expect(makeProvider(url).isCloud).toBe(true);
  });
});
