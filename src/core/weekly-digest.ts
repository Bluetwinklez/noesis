/**
 * Weekly digest: gathers what changed in the workspace during a period into one bounded text block
 * for the AI to summarise. Pure functions; reading the database and calling the provider happen in
 * the caller. Text between <private> tags never leaves the device.
 */
export interface DigestPage {
  title: string;
  content_text: string;
  created_at: number;
  updated_at: number;
}

export interface DigestTask {
  title: string;
  status: string;
  completed_at: number | null;
  created_at: number;
}

export interface DigestInput {
  text: string;
  pages: number;
  /** Pages changed in the period that did not fit in the budget. */
  skippedPages: number;
  completedTasks: number;
  openedTasks: number;
}

export const DIGEST_DAYS = 7;
export const DIGEST_CHAR_BUDGET = 24_000;
export const DIGEST_PAGE_CHARS = 1_500;
export const DIGEST_MAX_TASKS = 40;

export const DIGEST_INSTRUCTION = [
  'Write a digest of the notes below, which the user created or edited during the period.',
  'Use these Markdown sections: "Main themes", "Key points" (grouped by theme, naming the page each point comes from), "Tasks" (what was finished and what was opened) and "Open questions and next steps".',
  'Use only what is in the content. Do not invent facts, dates or names. Leave out a section that would be empty.',
].join(' ');

const stripPrivate = (s: string) => s.replace(/<private>[\s\S]*?<\/private>/gi, ' ').replace(/<private>[\s\S]*$/i, ' ');
const squash = (s: string) => stripPrivate(s).replace(/\s+/g, ' ').trim();
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Builds the digest input for everything changed in `[since, now]`, most recently edited first. */
export function buildDigestInput(pages: DigestPage[], tasks: DigestTask[], since: number, now: number, budget = DIGEST_CHAR_BUDGET): DigestInput {
  const changed = pages.filter((p) => p.updated_at >= since && p.updated_at <= now).sort((a, b) => b.updated_at - a.updated_at);
  const parts: string[] = [`Period: ${day(since)} to ${day(now)}`];
  let used = parts[0].length;
  let included = 0;
  for (const p of changed) {
    const body = squash(p.content_text).slice(0, DIGEST_PAGE_CHARS);
    const title = squash(p.title) || 'Untitled';
    // A page with no text still counts as activity, but only when it was created in the period.
    if (!body && p.created_at < since) continue;
    const block = `## ${title} (${p.created_at >= since ? 'new' : 'edited'}, ${day(p.updated_at)})\n${body || '(empty page)'}`;
    if (used + block.length > budget) continue;
    parts.push(block);
    used += block.length;
    included++;
  }
  const done = tasks.filter((t) => t.status === 'done' && t.completed_at !== null && t.completed_at >= since && t.completed_at <= now);
  const opened = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled' && t.created_at >= since && t.created_at <= now);
  const list = (items: DigestTask[]) => items.slice(0, DIGEST_MAX_TASKS).map((t) => `- ${squash(t.title) || 'Untitled'}`).join('\n');
  if (done.length) parts.push(`## Tasks completed\n${list(done)}`);
  if (opened.length) parts.push(`## Tasks opened\n${list(opened)}`);
  const countable = changed.filter((p) => squash(p.content_text) || p.created_at >= since).length;
  return { text: parts.join('\n\n'), pages: included, skippedPages: countable - included, completedTasks: done.length, openedTasks: opened.length };
}

/** True when there is nothing worth sending to the AI. */
export function isDigestEmpty(input: DigestInput): boolean {
  return input.pages === 0 && input.completedTasks === 0 && input.openedTasks === 0;
}
