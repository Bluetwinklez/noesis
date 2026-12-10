/**
 * Customisable app-wide keyboard shortcuts. Combos are written like "Ctrl+Alt+N";
 * "Ctrl" also matches the Command key on a Mac keyboard.
 */

/** Quick capture (Ctrl+Shift+Space) is also a system-wide shortcut, so it stays fixed. */
export const HOTKEY_ACTIONS = ['palette', 'newPage', 'today', 'search', 'sidebar', 'settings', 'theme', 'back', 'forward', 'graph', 'tasks', 'notes'] as const;
export type HotkeyAction = (typeof HOTKEY_ACTIONS)[number];

export const DEFAULT_HOTKEYS: Record<HotkeyAction, string> = {
  palette: 'Ctrl+K',
  newPage: 'Ctrl+Alt+N',
  today: 'Ctrl+Alt+D',
  search: 'Ctrl+Shift+F',
  sidebar: 'Ctrl+\\',
  settings: 'Ctrl+,',
  theme: 'Ctrl+Shift+L',
  back: 'Alt+ArrowLeft',
  forward: 'Alt+ArrowRight',
  graph: '',
  tasks: '',
  notes: '',
};

const MODS = ['Ctrl', 'Alt', 'Shift'] as const;

/** Key name for an event: letters upper-case, digits, named keys as the browser reports them; Space for " ". */
function keyName(e: Pick<KeyboardEvent, 'key' | 'code'>): string {
  if (e.code === 'Space' || e.key === ' ') return 'Space';
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5);
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

/** The combo a key press makes, or null for a lone modifier key. */
export function eventCombo(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): string | null {
  if (['Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'CapsLock'].includes(e.key)) return null;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(keyName(e));
  return parts.join('+');
}

/** Normalises a written combo ("shift+ctrl+n" → "Ctrl+Shift+N"); empty or invalid → ''. */
export function normalizeCombo(combo: string): string {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  const mods = new Set<string>();
  let key = '';
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === 'ctrl' || low === 'control' || low === 'cmd' || low === 'meta') mods.add('Ctrl');
    else if (low === 'alt' || low === 'option') mods.add('Alt');
    else if (low === 'shift') mods.add('Shift');
    else if (key) return '';
    else key = p.length === 1 ? p.toUpperCase() : p === 'space' ? 'Space' : p;
  }
  if (!key) return '';
  return [...MODS.filter((m) => mods.has(m)), key].join('+');
}

/** A combo the app accepts: needs Ctrl or Alt (plain keys would break typing), except F-keys. */
export function isUsableCombo(combo: string): boolean {
  const c = normalizeCombo(combo);
  if (!c) return false;
  const key = c.split('+').pop()!;
  return /^F([1-9]|1[0-2])$/.test(key) || c.includes('Ctrl+') || c.includes('Alt+');
}

/** Defaults with the person's changes applied ('' turns a shortcut off). */
export function resolveHotkeys(overrides: Partial<Record<string, string>> | undefined): Record<HotkeyAction, string> {
  const out = { ...DEFAULT_HOTKEYS };
  for (const a of HOTKEY_ACTIONS) {
    const v = overrides?.[a];
    if (typeof v === 'string') out[a] = v === '' ? '' : normalizeCombo(v) || DEFAULT_HOTKEYS[a];
  }
  return out;
}

/** Cleans stored overrides: known actions only, normalised combos, nothing equal to the default. */
export function normalizeHotkeyPrefs(raw: unknown): Partial<Record<HotkeyAction, string>> {
  const out: Partial<Record<HotkeyAction, string>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const a of HOTKEY_ACTIONS) {
    const v = (raw as Record<string, unknown>)[a];
    if (typeof v !== 'string') continue;
    const c = v === '' ? '' : normalizeCombo(v);
    if (v !== '' && (!c || !isUsableCombo(c))) continue;
    if (c !== DEFAULT_HOTKEYS[a]) out[a] = c;
  }
  return out;
}

/** The action bound to a combo, if any. */
export function actionFor(combo: string, keys: Record<HotkeyAction, string>): HotkeyAction | null {
  for (const a of HOTKEY_ACTIONS) if (keys[a] && keys[a] === combo) return a;
  return null;
}

/** Actions that share a combo with another action. */
export function conflicts(keys: Record<HotkeyAction, string>): Set<HotkeyAction> {
  const by = new Map<string, HotkeyAction[]>();
  for (const a of HOTKEY_ACTIONS) if (keys[a]) by.set(keys[a], [...(by.get(keys[a]) ?? []), a]);
  return new Set([...by.values()].filter((l) => l.length > 1).flat());
}

/** Combo as shown to people: "Ctrl+Alt+N" → ["Ctrl", "Alt", "N"], arrows as symbols. */
export function comboKeys(combo: string): string[] {
  return combo ? combo.split('+').map((k) => ({ ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' })[k] ?? k) : [];
}
