import { test, expect, type Page } from '@playwright/test';

const editor = (page: Page) => page.getByLabel('Page content');

// Temporary: records what happens to the selection. Removed before review.
test('diag', async ({ page }) => {
  await page.addInitScript(() => {
    const log: string[] = [];
    const t0 = performance.now();
    (window as unknown as { __log: string[] }).__log = log;
    const add = (s: string) => log.push(`${(performance.now() - t0).toFixed(1)} ${s}`);
    const name = (e: EventTarget | Element | null) => (e instanceof Element ? `${e.tagName}.${(e.getAttribute('aria-label') ?? e.className ?? '').toString().slice(0, 40)}` : String(e));
    for (const type of ['keydown', 'mousedown', 'mouseup', 'focusin', 'focusout'])
      document.addEventListener(type, (e) => add(`${type} ${(e as KeyboardEvent).key ?? ''} ${name(e.target)} sel="${getSelection()}"`), true);
    document.addEventListener('selectionchange', () => add(`selectionchange "${getSelection()}" active=${name(document.activeElement)}`), true);
    for (const m of ['setBaseAndExtent', 'collapse', 'extend', 'addRange', 'removeAllRanges'] as const) {
      const orig = Selection.prototype[m] as (...a: unknown[]) => unknown;
      (Selection.prototype as unknown as Record<string, unknown>)[m] = function (this: Selection, ...a: unknown[]) {
        const before = String(this);
        const r = orig.apply(this, a);
        add(`CALL ${m} "${before}" -> "${this}" ${(new Error().stack ?? '').split('\n').slice(2, 14).map((l) => l.trim().replace(/https?:\/\/[^/]*\//, '')).join(' | ')}`);
        return r;
      };
    }
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (...a) {
      add(`CALL focus ${name(this)} ${(new Error().stack ?? '').split('\n').slice(2, 8).map((l) => l.trim().replace(/https?:\/\/[^/]*\//, '')).join(' | ')}`);
      return focus.apply(this, a);
    };
  });
  await page.goto(`/?db=diag-${Date.now()}-${Math.random()}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.getByLabel('Name your workspace').fill('E2E Workspace');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Skip' }).click();
  await page.getByRole('button', { name: 'Start empty' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Open my workspace' }).click();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
  await page.getByRole('button', { name: 'New page' }).first().click();
  await page.getByLabel('Page title').fill('Draft');
  await page.evaluate(() => (window as unknown as { __log: string[] }).__log.push('--- click editor'));
  await editor(page).click();
  await page.keyboard.type('The budget needs review');
  await page.evaluate(() => (window as unknown as { __log: string[] }).__log.push('--- select'));
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowLeft');
  const button = page.getByRole('button', { name: 'Comment', exact: true });
  const shown = await button.waitFor({ timeout: 4000 }).then(() => true, () => false);
  const sel = await page.evaluate(() => String(getSelection()));
  if (!shown || sel !== 'review') {
    const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
    const at = Math.max(0, log.indexOf('--- click editor') - 25);
    console.log(`DIAG shown=${shown} sel="${sel}" title="${await page.getByLabel('Page title').inputValue()}" text="${await editor(page).innerText()}"\n${log.slice(at).join('\n')}\nDIAG END`);
  }
  expect({ shown, sel }).toEqual({ shown: true, sel: 'review' });
});
