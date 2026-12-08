import { create } from 'zustand';
import { Button, Modal } from '../../components/ui';
import { useT } from '../../i18n';

interface MediaRequest {
  file: string;
  provider: string;
  finish: (allowed: boolean) => void;
}

const useMediaRequests = create<{ queue: MediaRequest[] }>(() => ({ queue: [] }));

export function requestMediaConsent(file: string, provider: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const request: MediaRequest = {
      file,
      provider,
      finish: (allowed) => {
        signal.removeEventListener('abort', onAbort);
        useMediaRequests.setState(({ queue }) => ({ queue: queue.filter((item) => item !== request) }));
        resolve(allowed);
      },
    };
    const onAbort = () => request.finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    useMediaRequests.setState(({ queue }) => ({ queue: [...queue, request] }));
  });
}

export function MediaConsentModal() {
  const t = useT();
  const request = useMediaRequests((s) => s.queue[0]);
  if (!request) return null;
  const { file, provider, finish } = request;
  return (
    <Modal
      open
      onClose={() => finish(false)}
      title={t('src.mediaConsentTitle', { provider })}
      width={460}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => finish(false)} autoFocus data-autofocus>{t('src.keepLocal')}</Button>
          <Button type="button" variant="primary" onClick={() => finish(true)}>{t('src.sendToProvider', { provider })}</Button>
        </>
      }
    >
      <p className="break-words text-sm text-muted">{t('src.mediaConsentBody', { file, provider })}</p>
    </Modal>
  );
}
