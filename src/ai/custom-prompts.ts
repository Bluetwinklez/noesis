/**
 * User-defined AI actions ("custom prompts"): a short name and the instruction that is sent with the
 * selected text. They appear in the editor's AI menu after the built-in actions and go through the
 * same review dialog, so nothing is changed until the user accepts the suggestion.
 */
export interface CustomPrompt {
  id: string;
  name: string;
  instruction: string;
}

export const MAX_CUSTOM_PROMPTS = 20;
export const MAX_PROMPT_NAME = 40;
export const MAX_PROMPT_INSTRUCTION = 600;

/** Trims and bounds one prompt; returns null when the name or the instruction is empty. */
export function cleanCustomPrompt(raw: { id?: unknown; name?: unknown; instruction?: unknown }): CustomPrompt | null {
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT_NAME) : '';
  const instruction = typeof raw.instruction === 'string' ? raw.instruction.trim().slice(0, MAX_PROMPT_INSTRUCTION) : '';
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : '';
  if (!name || !instruction || !id) return null;
  return { id, name, instruction };
}

/** Normalises saved prompts: drops invalid or duplicate entries and enforces the limits. */
export function normalizeCustomPrompts(raw: unknown): CustomPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomPrompt[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const prompt = cleanCustomPrompt(item as Record<string, unknown>);
    if (!prompt || seen.has(prompt.id)) continue;
    seen.add(prompt.id);
    out.push(prompt);
    if (out.length >= MAX_CUSTOM_PROMPTS) break;
  }
  return out;
}
