import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { repos } from '../../app/state';
import { useT } from '../../i18n';
import { Button, IconButton, Input, Modal, Select, useAsync } from '../../components/ui';
import { reportError } from '../../app/services';
import { settableProps, TRIGGER_TYPES } from '../../core/automations';
import type { AutomationConfig, CellValue, DbAction, DbAutomation, DbProperty } from '../../core/types';

type ActionType = DbAction['type'];

/** Editor for one fixed value of a property (an option, checked/unchecked, text, number, date). */
function ValueInput({ prop, value, onChange, label }: { prop: DbProperty; value: CellValue | undefined; onChange: (v: CellValue) => void; label: string }) {
  const t = useT();
  switch (prop.type) {
    case 'select':
    case 'status':
      return (
        <Select
          ariaLabel={label}
          className="h-8 flex-1 text-xs"
          value={typeof value === 'string' ? value : ''}
          onChange={(v) => onChange(v || null)}
          options={[{ value: '', label: t('db.auto.empty') }, ...(prop.options.options ?? []).map((o) => ({ value: o.id, label: o.name }))]}
        />
      );
    case 'checkbox':
      return (
        <Select
          ariaLabel={label}
          className="h-8 flex-1 text-xs"
          value={value === true ? 'true' : 'false'}
          onChange={(v) => onChange(v === 'true')}
          options={[
            { value: 'true', label: t('db.auto.checked') },
            { value: 'false', label: t('db.auto.unchecked') },
          ]}
        />
      );
    case 'date':
      return (
        <Input aria-label={label} type="date" className="h-8 flex-1 text-xs" value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value || null)} />
      );
    case 'number':
      return (
        <Input
          aria-label={label}
          type="number"
          className="h-8 flex-1 text-xs"
          value={value === null || value === undefined ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
        />
      );
    default:
      return <Input aria-label={label} className="h-8 flex-1 text-xs" value={value === null || value === undefined ? '' : String(value)} onChange={(e) => onChange(e.target.value)} />;
  }
}

/** The properties an action of this type can use. */
function targetsFor(type: ActionType, props: DbProperty[]) {
  if (type === 'now') return props.filter((p) => p.type === 'date');
  if (type === 'open_url') return props.filter((p) => p.type === 'url');
  return settableProps(props);
}

function defaultAction(type: ActionType, props: DbProperty[]): DbAction | null {
  const target = targetsFor(type, props)[0];
  if (!target) return null;
  if (type === 'set') return { type, propertyId: target.id, value: target.type === 'checkbox' ? true : (target.options.options?.[0]?.id ?? null) };
  return { type, propertyId: target.id };
}

/** List of steps: "set <property> to <value>", "set <date> to today", "open <url property>". */
export function ActionsEditor({ actions, props, onChange, allowUrl }: { actions: DbAction[]; props: DbProperty[]; onChange: (a: DbAction[]) => void; allowUrl: boolean }) {
  const t = useT();
  const types: ActionType[] = allowUrl ? ['set', 'now', 'open_url'] : ['set', 'now'];
  const typeLabel = (x: ActionType) => t(x === 'set' ? 'db.auto.set' : x === 'now' ? 'db.auto.now' : 'db.auto.openUrl');
  const put = (i: number, a: DbAction) => onChange(actions.map((x, j) => (j === i ? a : x)));
  return (
    <div className="space-y-2">
      {actions.map((a, i) => {
        const targets = targetsFor(a.type, props);
        const prop = props.find((p) => p.id === a.propertyId);
        return (
          <div key={i} className="flex items-center gap-1.5" data-testid="db-action">
            <Select
              ariaLabel={t('db.auto.action')}
              className="h-8 w-36 text-xs"
              value={a.type}
              onChange={(v) => {
                const next = defaultAction(v, props);
                if (next) put(i, next);
              }}
              options={types.map((x) => ({ value: x, label: typeLabel(x) }))}
            />
            <Select
              ariaLabel={t('db.property')}
              className="h-8 w-36 text-xs"
              value={a.propertyId}
              onChange={(v) => {
                const p = props.find((x) => x.id === v);
                if (a.type === 'set') put(i, { type: 'set', propertyId: v, value: p?.type === 'checkbox' ? true : (p?.options.options?.[0]?.id ?? null) });
                else put(i, { ...a, propertyId: v });
              }}
              options={[...(prop ? [] : [{ value: a.propertyId, label: '—' }]), ...targets.map((p) => ({ value: p.id, label: p.name }))]}
            />
            {a.type === 'set' && prop && <ValueInput prop={prop} label={t('db.auto.value')} value={a.value} onChange={(v) => put(i, { ...a, value: v })} />}
            {a.type !== 'set' && <span className="flex-1" />}
            <IconButton size="sm" label={t('common.remove')} onClick={() => onChange(actions.filter((_, j) => j !== i))}>
              <X className="size-3.5" />
            </IconButton>
          </div>
        );
      })}
      <Button
        size="sm"
        variant="ghost"
        icon={<Plus className="size-3.5" />}
        disabled={!settableProps(props).length}
        onClick={() => {
          const a = defaultAction('set', props);
          if (a) onChange([...actions, a]);
        }}
      >
        {t('db.auto.addAction')}
      </Button>
    </div>
  );
}

/** Settings of a button property: its label and the steps it runs. */
export function ButtonDialog({ prop, props, open, onClose, reload }: { prop: DbProperty; props: DbProperty[]; open: boolean; onClose: () => void; reload: () => void }) {
  const t = useT();
  const [label, setLabel] = useState(prop.options.button?.label ?? prop.name);
  const [actions, setActions] = useState<DbAction[]>(prop.options.button?.actions ?? []);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`${prop.name} · ${t('db.type.button')}`}
      footer={
        <Button
          variant="primary"
          onClick={async () => {
            try {
              await repos().databases.updateProperty(prop.id, { options: { ...prop.options, button: { label: label.trim() || prop.name, actions } } });
              reload();
              onClose();
            } catch (e) {
              reportError(e);
            }
          }}
        >
          {t('common.save')}
        </Button>
      }
    >
      <div className="grid gap-3 text-sm">
        <label className="grid gap-1">
          {t('db.button.label')}
          <Input value={label} onChange={(e) => setLabel(e.target.value)} autoFocus />
        </label>
        <div className="grid gap-1">
          <span>{t('db.button.actions')}</span>
          <ActionsEditor actions={actions} props={props.filter((p) => p.id !== prop.id)} onChange={setActions} allowUrl />
        </div>
      </div>
    </Modal>
  );
}

interface Draft {
  id?: string;
  enabled: boolean;
  config: AutomationConfig;
}

/** "Automations…": when <property> changes (to <value>), then <steps>. */
export function AutomationsDialog({ databaseId, props, open, onClose }: { databaseId: string; props: DbProperty[]; open: boolean; onClose: () => void }) {
  const t = useT();
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [existing, setExisting] = useState<DbAutomation[]>([]);
  useAsync(async () => {
    if (!open) return null;
    const list = await repos().databases.automations(databaseId);
    setExisting(list);
    setDrafts(list.map((a) => ({ id: a.id, enabled: a.enabled, config: a.config })));
    return null;
  }, [open, databaseId]);
  const watchable = props.filter((p) => TRIGGER_TYPES.includes(p.type));
  const put = (i: number, d: Draft) => setDrafts((all) => (all ?? []).map((x, j) => (j === i ? d : x)));
  const save = async () => {
    try {
      const r = repos().databases;
      const keep = new Set((drafts ?? []).map((d) => d.id).filter(Boolean));
      for (const a of existing) if (!keep.has(a.id)) await r.removeAutomation(a.id);
      for (const d of drafts ?? []) {
        if (d.id) await r.updateAutomation(d.id, { config: d.config, enabled: d.enabled });
        else await r.addAutomation(databaseId, d.config, d.enabled);
      }
      onClose();
    } catch (e) {
      reportError(e);
    }
  };
  return (
    <Modal open={open} onClose={onClose} width={720} title={t('db.auto.title')} footer={<Button variant="primary" onClick={() => void save()}>{t('common.save')}</Button>}>
      <p className="mb-3 text-xs text-muted">{t('db.auto.hint')}</p>
      <div className="space-y-3">
        {(drafts ?? []).map((d, i) => {
          const tr = d.config.trigger;
          const prop = props.find((p) => p.id === tr.propertyId);
          const any = tr.any || tr.value === undefined;
          return (
            <section key={d.id ?? `new-${i}`} aria-label={t('db.auto.item', { n: i + 1 })} className="space-y-2 rounded-lg border border-line p-2">
              <div className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  aria-label={t('db.auto.enabled')}
                  checked={d.enabled}
                  onChange={(e) => put(i, { ...d, enabled: e.target.checked })}
                  className="accent-[var(--accent)]"
                />
                <span>{t('db.auto.when')}</span>
                <Select
                  ariaLabel={t('db.auto.trigger')}
                  className="h-8 w-36 text-xs"
                  value={tr.propertyId}
                  onChange={(v) => put(i, { ...d, config: { ...d.config, trigger: { propertyId: v, any: true } } })}
                  options={[...(prop ? [] : [{ value: tr.propertyId, label: '—' }]), ...watchable.map((p) => ({ value: p.id, label: p.name }))]}
                />
                <Select
                  ariaLabel={t('db.auto.condition')}
                  className="h-8 w-36 text-xs"
                  value={any ? 'any' : 'to'}
                  onChange={(v) =>
                    put(i, {
                      ...d,
                      config: {
                        ...d.config,
                        trigger:
                          v === 'any'
                            ? { propertyId: tr.propertyId, any: true }
                            : { propertyId: tr.propertyId, value: prop?.type === 'checkbox' ? true : (prop?.options.options?.[0]?.id ?? '') },
                      },
                    })
                  }
                  options={[
                    { value: 'any', label: t('db.auto.anyChange') },
                    { value: 'to', label: t('db.auto.changesTo') },
                  ]}
                />
                {!any && prop && (
                  <ValueInput
                    prop={prop}
                    label={t('db.auto.triggerValue')}
                    value={tr.value}
                    onChange={(v) => put(i, { ...d, config: { ...d.config, trigger: { propertyId: tr.propertyId, value: v } } })}
                  />
                )}
                {(any || !prop) && <span className="flex-1" />}
                <IconButton size="sm" label={t('db.auto.remove')} onClick={() => setDrafts((all) => (all ?? []).filter((_, j) => j !== i))}>
                  <X className="size-3.5" />
                </IconButton>
              </div>
              <div className="pl-6">
                <div className="mb-1 text-xs text-muted">{t('db.auto.then')}</div>
                <ActionsEditor actions={d.config.actions} props={props} allowUrl={false} onChange={(actions) => put(i, { ...d, config: { ...d.config, actions } })} />
              </div>
            </section>
          );
        })}
      </div>
      <Button
        className="mt-3"
        size="sm"
        variant="secondary"
        icon={<Plus className="size-3.5" />}
        disabled={!watchable.length}
        onClick={() => setDrafts((all) => [...(all ?? []), { enabled: true, config: { trigger: { propertyId: watchable[0].id, any: true }, actions: [] } }])}
      >
        {t('db.auto.add')}
      </Button>
    </Modal>
  );
}
