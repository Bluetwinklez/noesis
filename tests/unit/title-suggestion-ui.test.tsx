// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiError, DEFAULT_AI_CONFIG, PROVIDER_DEFAULTS } from '../../src/ai/types';
import { providerWithConsent } from '../../src/app/services';
import { DEFAULT_PREFS, useApp } from '../../src/app/state';
import { TitleSuggestion } from '../../src/features/pages/PageView';
import { secrets } from '../../src/lib/platform';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('TitleSuggestion cancellation and save error handling', () => {
  beforeEach(() => {
    useApp.setState({
      lang: 'en',
      ai: DEFAULT_AI_CONFIG,
      prefs: { ...DEFAULT_PREFS, cloudConsents: [] },
      consent: null,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not open cloud consent when aborted while credentials are loading', async () => {
    useApp.setState({
      ai: { ...DEFAULT_AI_CONFIG, ...PROVIDER_DEFAULTS.openai, provider: 'openai' },
      prefs: { ...DEFAULT_PREFS, cloudConsents: [] },
    });
    const secretLoad = deferred<string | null>();
    vi.spyOn(secrets, 'get').mockReturnValueOnce(secretLoad.promise);

    const ctrl = new AbortController();
    const pending = providerWithConsent(ctrl.signal);
    ctrl.abort();
    secretLoad.resolve('sk-test-key');

    await expect(pending).rejects.toMatchObject({ name: 'AiError', code: 'cancelled' });
    expect(useApp.getState().consent).toBeNull();
  });

  it('closes a pending cloud-consent request when aborted', async () => {
    useApp.setState({
      ai: { ...DEFAULT_AI_CONFIG, ...PROVIDER_DEFAULTS.openai, provider: 'openai' },
      prefs: { ...DEFAULT_PREFS, cloudConsents: [] },
    });
    vi.spyOn(secrets, 'get').mockResolvedValueOnce('sk-test-key');

    const ctrl = new AbortController();
    const pending = providerWithConsent(ctrl.signal);

    await waitFor(() => expect(useApp.getState().consent).not.toBeNull());
    ctrl.abort();

    await expect(pending).rejects.toBeInstanceOf(AiError);
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(useApp.getState().consent).toBeNull();
  });

  it('cancels consent and skips reading the editor if unmounted while loading credentials', async () => {
    useApp.setState({
      ai: { ...DEFAULT_AI_CONFIG, ...PROVIDER_DEFAULTS.openai, provider: 'openai' },
      prefs: { ...DEFAULT_PREFS, cloudConsents: [] },
    });
    const secretLoad = deferred<string | null>();
    vi.spyOn(secrets, 'get').mockReturnValueOnce(secretLoad.promise);
    const getInput = vi.fn(() => 'Public note text');
    const onUse = vi.fn();

    const view = render(<TitleSuggestion pageId="page-1" getInput={getInput} onUse={onUse} />);
    fireEvent.click(screen.getByRole('button', { name: 'Suggest title' }));
    view.unmount();

    secretLoad.resolve('sk-test-key');
    await Promise.resolve();
    await Promise.resolve();

    expect(useApp.getState().consent).toBeNull();
    expect(getInput).not.toHaveBeenCalled();
    expect(useApp.getState().toasts).toHaveLength(0);
  });

  it('surfaces save errors and retains the suggestion for retry until Use succeeds', async () => {
    useApp.setState({
      ai: { ...DEFAULT_AI_CONFIG, ...PROVIDER_DEFAULTS.ollama, provider: 'ollama' },
    });
    vi.spyOn(secrets, 'get').mockResolvedValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: 'Quarterly Budget Review' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const onUse = vi
      .fn<(title: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
      .mockResolvedValueOnce(undefined);

    render(<TitleSuggestion pageId="page-1" getInput={() => 'Quarterly budget review notes.'} onUse={onUse} />);

    fireEvent.click(screen.getByRole('button', { name: 'Suggest title' }));
    await screen.findByText('Quarterly Budget Review');

    // First attempt fails: error toast is shown and suggestion stays visible for retry.
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(useApp.getState().toasts).toHaveLength(1));
    expect(useApp.getState().toasts[0].kind).toBe('error');
    expect(useApp.getState().toasts[0].message).toContain('SQLITE_BUSY');
    expect(screen.getByText('Quarterly Budget Review')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use' })).not.toBeDisabled();

    // Retry succeeds: suggestion is cleared.
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(screen.queryByText('Quarterly Budget Review')).not.toBeInTheDocument());
    expect(onUse).toHaveBeenCalledTimes(2);
    expect(onUse).toHaveBeenNthCalledWith(1, 'Quarterly Budget Review');
    expect(onUse).toHaveBeenNthCalledWith(2, 'Quarterly Budget Review');
  });
});
