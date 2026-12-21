import { useEffect, useState } from 'react';
import { Check, Copy, Link2, Unlink } from 'lucide-react';
import { useApp, type McpPermissions } from '../../app/state';
import { reportError, savePrefs } from '../../app/services';
import { isTauri } from '../../lib/platform';
import { useT } from '../../i18n';
import { Badge, Button, Switch } from '../../components/ui';
import { connectClient, listClients, mcpStatus, setMcpEnabled, type ClientTarget, type McpStatus } from '../../mcp/host';
import { toolList } from '../../mcp/server';
import { MCP_APPROVAL_LEVELS } from '../../mcp/approval';

function CopyBox({ text, label }: { text: string; label: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-start gap-2 rounded-md border border-line bg-bg p-2">
      <code aria-label={label} className="min-w-0 flex-1 break-all text-xs">
        {text}
      </code>
      <Button
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          });
        }}
      >
        {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {t('mcp.copy')}
      </Button>
    </div>
  );
}

/** Settings → AI connections: lets assistants such as Claude or Cursor use this workspace through MCP. */
export function McpSettings() {
  const t = useT();
  const enabled = useApp((s) => s.prefs.mcpEnabled);
  const approval = useApp((s) => s.prefs.mcpApproval);
  const permissions = useApp((s) => s.prefs.mcpPermissions);
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [clients, setClients] = useState<ClientTarget[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = async () => {
    setStatus(await mcpStatus());
    setClients(await listClients());
  };
  useEffect(() => {
    if (isTauri()) void refresh().catch(reportError);
  }, []);

  const setPermission = (key: keyof McpPermissions, value: boolean) => {
    void savePrefs({ mcpPermissions: { ...useApp.getState().prefs.mcpPermissions, [key]: value } }).catch(reportError);
  };

  const approvalSection = (
    <div role="radiogroup" aria-labelledby="mcp-approval-title" className="space-y-2 rounded-md border border-line p-3">
      <div>
        <div id="mcp-approval-title" className="font-medium">{t('mcp.approval.title')}</div>
        <div className="text-xs text-muted">{t('mcp.approval.hint')}</div>
      </div>
      {MCP_APPROVAL_LEVELS.map((level) => (
        <label key={level} className="flex cursor-pointer items-start gap-2">
          <input
            type="radio"
            name="mcp-approval"
            value={level}
            checked={approval === level}
            onChange={() => void savePrefs({ mcpApproval: level }).catch(reportError)}
            className="mt-1 accent-[var(--accent)]"
          />
          <span>
            <span className="block text-sm font-medium">{t(`mcp.approval.${level}`)}</span>
            <span className="block text-xs text-muted">{t(`mcp.approval.${level}.hint`)}</span>
          </span>
        </label>
      ))}
    </div>
  );

  const permissionsSection = (
    <div className="space-y-2">
      <div>
        <h3 className="font-medium">{t('mcp.permissions.title')}</h3>
        <p className="text-xs text-muted">{t('mcp.permissions.hint')}</p>
      </div>
      <div className="divide-y divide-line rounded-md border border-line">
        <div className="flex items-center justify-between gap-4 p-3">
          <div>
            <div className="font-medium">{t('mcp.permissions.create')}</div>
            <div className="text-xs text-muted">{t('mcp.permissions.createHint')}</div>
          </div>
          <Switch checked={permissions.create} label={t('mcp.permissions.create')} onChange={(v) => setPermission('create', v)} />
        </div>
        <div className="flex items-center justify-between gap-4 p-3">
          <div>
            <div className="font-medium">{t('mcp.permissions.modify')}</div>
            <div className="text-xs text-muted">{t('mcp.permissions.modifyHint')}</div>
          </div>
          <Switch checked={permissions.modify} label={t('mcp.permissions.modify')} onChange={(v) => setPermission('modify', v)} />
        </div>
        <div className="flex items-center justify-between gap-4 p-3">
          <div>
            <div className="font-medium">{t('mcp.permissions.trash')}</div>
            <div className="text-xs text-muted">{t('mcp.permissions.trashHint')}</div>
          </div>
          <Switch checked={permissions.trash} label={t('mcp.permissions.trash')} onChange={(v) => setPermission('trash', v)} />
        </div>
      </div>
    </div>
  );

  const toolsDetails = (
    <details className="rounded-md border border-line p-3">
      <summary className="cursor-pointer font-medium">{t('mcp.tools')}</summary>
      <ul className="mt-2 space-y-1">
        {toolList(permissions).map((tool) => (
          <li key={tool.name}>
            <code className="text-xs">{tool.name}</code> — <span className="text-muted">{tool.description}</span>
          </li>
        ))}
      </ul>
    </details>
  );

  if (!isTauri())
    return (
      <section className="space-y-5 text-sm">
        <p className="text-muted">{t('mcp.desktopOnly')}</p>
        {approvalSection}
        {permissionsSection}
        {toolsDetails}
      </section>
    );

  const exe = status?.exe ?? '';
  const stdioJson = JSON.stringify({ mcpServers: { noesis: { command: exe, args: ['--mcp'] } } }, null, 2);

  return (
    <section className="space-y-5 text-sm">
      <p className="text-muted">{t('mcp.intro')}</p>
      <div className="flex items-center justify-between gap-4 rounded-md border border-line p-3">
        <div>
          <div className="font-medium">{t('mcp.enable')}</div>
          <div className="text-xs text-muted">
            {status?.running ? t('mcp.running', { port: status.port ?? '' }) : t('mcp.stopped')}
          </div>
        </div>
        <Switch
          checked={enabled}
          label={t('mcp.enable')}
          onChange={(v) => {
            setBusy('toggle');
            void setMcpEnabled(v)
              .then(setStatus)
              .catch(reportError)
              .finally(() => setBusy(null));
          }}
        />
      </div>
      {approvalSection}
      {permissionsSection}

      <div>
        <h3 className="mb-2 font-medium">{t('mcp.clients')}</h3>
        <ul className="divide-y divide-line rounded-md border border-line">
          {clients.map((c) => (
            <li key={c.id} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  {c.name}
                  {c.connected && <Badge color="green">{t('mcp.connected')}</Badge>}
                  {!c.installed && <Badge>{t('mcp.notInstalled')}</Badge>}
                </div>
                {c.path && <div className="truncate text-xs text-faint">{c.path}</div>}
              </div>
              <Button
                variant={c.connected ? 'ghost' : 'primary'}
                disabled={!c.installed || !enabled || busy !== null}
                onClick={() => {
                  setBusy(c.id);
                  void connectClient(c.id, !c.connected)
                    .then(() => {
                      toast(c.connected ? t('mcp.disconnectedToast', { client: c.name }) : t('mcp.connectedToast', { client: c.name }), 'success');
                      return refresh();
                    })
                    .catch(reportError)
                    .finally(() => setBusy(null));
                }}
              >
                {c.connected ? <Unlink className="size-3.5" /> : <Link2 className="size-3.5" />}
                {c.connected ? t('mcp.disconnect') : t('mcp.connect')}
              </Button>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted">{t('mcp.restartHint')}</p>
      </div>

      <div className="space-y-2">
        <h3 className="font-medium">Claude Code</h3>
        <CopyBox label="Claude Code" text={`claude mcp add noesis -s user -- "${exe}" --mcp`} />
      </div>
      <div className="space-y-2">
        <h3 className="font-medium">{t('mcp.other')}</h3>
        <p className="text-xs text-muted">{t('mcp.otherHint')}</p>
        <CopyBox label="JSON" text={stdioJson} />
      </div>

      <div className="space-y-2">
        <h3 className="font-medium">{t('mcp.clipper')}</h3>
        <p className="text-xs text-muted">{t('mcp.clipperHint')}</p>
        {status?.running && status.token ? <CopyBox label={t('mcp.clipperKey')} text={status.token} /> : <p className="text-xs text-faint">{t('mcp.clipperOff')}</p>}
      </div>

      {toolsDetails}
      <p className="text-xs text-muted">{t('mcp.privacy')}</p>
    </section>
  );
}
