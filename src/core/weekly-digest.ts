import { parseJson } from '../lib/util';
import type { DocNode } from './doc';
import { publicText, redactPlainText } from './privacy';

/**
 * Weekly digest: gathers what changed in the workspace during a period into one bounded text block
 * for the AI to summarise. Pure functions; reading the database and calling the provider happen in
 * the caller. Text between <private> tags never leaves the device.
 */
export interface DigestPage {
  title: string;
  content_json: string | null;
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
const TASK_TITLE_CHARS = 200;

export const DIGEST_INSTRUCTION = [
  'Write a digest of the notes below, which the user created or edited during the period.',
  'Use these Markdown sections: "Main themes", "Key points" (grouped by theme, naming the page each point comes from), "Tasks" (what was finished and what was opened) and "Open questions and next steps".',
  'Use only what is in the content. Do not invent facts, dates or names. Leave out a section that would be empty.',
].join(' ');

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Builds the digest input for everything changed in `[since, now]`, most recently edited first. */
export function buildDigestInput(pages: DigestPage[], tasks: DigestTask[], since: number, now: number, budget = DIGEST_CHAR_BUDGET): DigestInput {
  const changed = pages.filter((p) => p.updated_at >= since && p.updated_at <= now).sort((a, b) => b.updated_at - a.updated_at);
  const parts: string[] = [];
  let used = 0;
  const append = (block: string) => {
    const length = block.length + (parts.length ? 2 : 0);
    if (used + length > budget) return false;
    parts.push(block);
    used += length;
    return true;
  };
  append(`Period: ${day(since)} to ${day(now)}`);
  let included = 0;
  let countable = 0;
  for (const p of changed) {
    const doc = parseJson<DocNode | null>(p.content_json, null);
    const body = doc ? squash(publicText(doc)).slice(0, DIGEST_PAGE_CHARS) : '';
    const title = squash(redactPlainText(p.title)) || 'Untitled';
    // A page with no text still counts as activity, but only when it was created in the period.
    if (!body && p.created_at < since) continue;
    const block = `## ${title} (${p.created_at >= since ? 'new' : 'edited'}, ${day(p.updated_at)})\n${body || '(empty page)'}`;
    countable++;
    if (append(block)) included++;
  }
  const done = tasks.filter((t) => t.status === 'done' && t.completed_at !== null && t.completed_at >= since && t.completed_at <= now);
  const opened = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled' && t.created_at >= since && t.created_at <= now);
  const appendTasks = (heading: string, tasks: DigestTask[]) => {
    let section = heading;
    let count = 0;
    for (const task of tasks.slice(0, DIGEST_MAX_TASKS)) {
      const title = squash(redactPlainText(task.title)).slice(0, TASK_TITLE_CHARS).trimEnd() || 'Untitled';
      const line = `\n- ${title}`;
      if (used + (parts.length ? 2 : 0) + section.length + line.length > budget) continue;
      section += line;
      count++;
    }
    if (count) append(section);
    return count;
  };
  const completedTasks = appendTasks('## Tasks completed', done);
  const openedTasks = appendTasks('## Tasks opened', opened);
  return { text: parts.join('\n\n'), pages: included, skippedPages: countable - included, completedTasks, openedTasks };
}

/** True when there is nothing worth sending to the AI. */
export function isDigestEmpty(input: DigestInput): boolean {
  return input.pages === 0 && input.completedTasks === 0 && input.openedTasks === 0;
}
