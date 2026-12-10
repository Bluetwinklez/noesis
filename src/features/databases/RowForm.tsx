import { useState } from 'react';
import { formFields, formValues, type FormDraft } from '../../core/row-form';
import type { DbProperty } from '../../core/types';
import { repos } from '../../app/state';
import { useT, type MessageKey } from '../../i18n';
import { Button, Input, Modal, Select, Textarea } from '../../components/ui';
import { reportError } from '../../app/services';

/** A form for adding one row: each property is a labelled field. */
export function RowForm({ databaseId, title, props, onClose, onSaved }: { databaseId: string; title: string; props: DbProperty[]; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState<FormDraft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [another, setAnother] = useState(false);
  const set = (id: string, v: string | boolean | string[]) => setDraft((d) => ({ ...d, [id]: v }));

  const submit = async () => {
    const { values, errors: errs } = formValues(props, draft);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      await repos().databases.addRow(databaseId, values);
      onSaved();
      if (another) {
        setDraft({});
        setSaving(false);
      } else onClose();
    } catch (e) {
      reportError(e);
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t('db.form.title', { name: title })}
      width={560}
      footer={
        <>
          <label className="mr-auto flex items-center gap-2 text-xs text-muted">
            <input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} />
            {t('db.form.another')}
          </label>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" loading={saving} disabled={saving} onClick={() => void submit()}>
            {t('db.form.submit')}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {formFields(props).map((p) => {
          const id = `form-${p.id}`;
          const err = errors[p.id];
          const value = draft[p.id];
          return (
            <div key={p.id}>
              <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
                {p.name}
                {p.type === 'title' ? ' *' : ''}
              </label>
              {p.type === 'checkbox' ? (
                <input id={id} type="checkbox" checked={value === true} onChange={(e) => set(p.id, e.target.checked)} />
              ) : p.type === 'select' || p.type === 'status' ? (
                <Select
                  ariaLabel={p.name}
                  value={typeof value === 'string' ? value : ''}
                  onChange={(v) => set(p.id, v)}
                  options={[{ value: '', label: '—' }, ...(p.options.options ?? []).map((o) => ({ value: o.id, label: o.name }))]}
                />
              ) : p.type === 'multi_select' ? (
                <div id={id} role="group" aria-label={p.name} className="flex flex-wrap gap-3">
                  {(p.options.options ?? []).map((o) => {
                    const list = Array.isArray(value) ? value : [];
                    return (
                      <label key={o.id} className="flex items-center gap-1.5 text-sm">
                        <input type="checkbox" checked={list.includes(o.id)} onChange={(e) => set(p.id, e.target.checked ? [...list, o.id] : list.filter((x) => x !== o.id))} />
                        {o.name}
                      </label>
                    );
                  })}
                </div>
              ) : p.type === 'text' ? (
                <Textarea id={id} rows={3} value={typeof value === 'string' ? value : ''} onChange={(e) => set(p.id, e.target.value)} />
              ) : (
                <Input
                  id={id}
                  autoFocus={p.type === 'title'}
                  type={p.type === 'date' ? 'date' : p.type === 'url' ? 'url' : 'text'}
                  inputMode={p.type === 'number' ? 'decimal' : undefined}
                  value={typeof value === 'string' ? value : ''}
                  aria-invalid={!!err}
                  onChange={(e) => set(p.id, e.target.value)}
                />
              )}
              {err ? (
                <p role="alert" className="mt-1 text-xs text-danger">
                  {t(`db.form.error.${err}` as MessageKey)}
                </p>
              ) : null}
            </div>
          );
        })}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
