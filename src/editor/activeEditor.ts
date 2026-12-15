import { create } from 'zustand';
import type { Editor } from '@tiptap/react';

/**
 * The note editor that has the keyboard right now, so the phone layout can show formatting buttons
 * above the keyboard. Cleared shortly after the editor loses focus, unless focus came back to it
 * (a button that keeps focus in the editor would otherwise make the bar flicker).
 */
export const useActiveEditor = create<{ editor: Editor | null }>(() => ({ editor: null }));

export function trackFocus(editor: Editor): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onFocus = () => {
    clearTimeout(timer);
    useActiveEditor.setState({ editor });
  };
  const onBlur = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!editor.isDestroyed && editor.isFocused) return;
      if (useActiveEditor.getState().editor === editor) useActiveEditor.setState({ editor: null });
    }, 150);
  };
  editor.on('focus', onFocus);
  editor.on('blur', onBlur);
  return () => {
    clearTimeout(timer);
    editor.off('focus', onFocus);
    editor.off('blur', onBlur);
    if (useActiveEditor.getState().editor === editor) useActiveEditor.setState({ editor: null });
  };
}
