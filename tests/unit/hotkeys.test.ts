import { describe, expect, it } from 'vitest';
import { actionFor, comboKeys, conflicts, DEFAULT_HOTKEYS, eventCombo, isUsableCombo, normalizeCombo, normalizeHotkeyPrefs, resolveHotkeys } from '../../src/core/hotkeys';

const ev = (key: string, code: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

describe('hotkeys', () => {
  it('turns key presses into combos, independent of layout for letters and digits', () => {
    expect(eventCombo(ev('k', 'KeyK', { ctrlKey: true }))).toBe('Ctrl+K');
    expect(eventCombo(ev('N', 'KeyN', { ctrlKey: true, altKey: true, shiftKey: true }))).toBe('Ctrl+Alt+Shift+N');
    expect(eventCombo(ev('ı', 'KeyI', { metaKey: true }))).toBe('Ctrl+I');
    expect(eventCombo(ev('!', 'Digit1', { altKey: true, shiftKey: true }))).toBe('Alt+Shift+1');
    expect(eventCombo(ev('ArrowLeft', 'ArrowLeft', { altKey: true }))).toBe('Alt+ArrowLeft');
    expect(eventCombo(ev(' ', 'Space', { ctrlKey: true }))).toBe('Ctrl+Space');
    expect(eventCombo(ev('Control', 'ControlLeft', { ctrlKey: true }))).toBeNull();
  });

  it('normalises written combos and rejects plain keys', () => {
    expect(normalizeCombo('shift+ctrl+n')).toBe('Ctrl+Shift+N');
    expect(normalizeCombo('cmd+,')).toBe('Ctrl+,');
    expect(normalizeCombo('ctrl+a+b')).toBe('');
    expect(normalizeCombo('ctrl')).toBe('');
    expect(isUsableCombo('N')).toBe(false);
    expect(isUsableCombo('Shift+N')).toBe(false);
    expect(isUsableCombo('F5')).toBe(true);
    expect(isUsableCombo('Alt+G')).toBe(true);
  });

  it('applies changes, turns shortcuts off and finds the action for a combo', () => {
    const keys = resolveHotkeys({ graph: 'Ctrl+Alt+G', search: '' });
    expect(keys.graph).toBe('Ctrl+Alt+G');
    expect(keys.search).toBe('');
    expect(keys.palette).toBe(DEFAULT_HOTKEYS.palette);
    expect(actionFor('Ctrl+Alt+G', keys)).toBe('graph');
    expect(actionFor('Ctrl+Shift+F', keys)).toBeNull();
    expect(actionFor('Ctrl+\\', keys)).toBe('sidebar');
  });

  it('cleans stored preferences and reports clashes', () => {
    expect(normalizeHotkeyPrefs({ graph: 'alt+g', palette: 'Ctrl+K', tasks: 'T', bogus: 'Ctrl+B', notes: '', search: '' })).toEqual({ graph: 'Alt+G', search: '' });
    expect(normalizeHotkeyPrefs('nope')).toEqual({});
    expect([...conflicts(resolveHotkeys({ graph: 'Ctrl+K' }))].sort()).toEqual(['graph', 'palette']);
    expect(conflicts(resolveHotkeys({})).size).toBe(0);
    expect(comboKeys('Alt+ArrowLeft')).toEqual(['Alt', '←']);
  });
});
