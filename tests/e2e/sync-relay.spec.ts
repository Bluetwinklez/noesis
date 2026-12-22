import { test, expect, type Browser, type Page } from '@playwright/test';
import { RELAY_URL, testRelay } from '../relay-server';

type Relay = ReturnType<typeof testRelay>;

/** A device of its own: separate browser storage, with the relay's own code answering for the server. */
async function device(browser: Browser, relay: Relay, name: string, phone = false): Promise<Page> {
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'en-US' } : { locale: 'en-US' });
  await context.route(`${RELAY_URL}/**`, async (route) => {
    const q = route.request();
    const body = q.postDataBuffer();
    const res = await relay.handle(new Request(q.url(), { method: q.method(), headers: await q.allHeaders(), body: body ? new Uint8Array(body) : undefined }));
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
  });
  const page = await context.newPage();
  await page.goto(`http://localhost:1420/?db=e2e-relay-${name}-${Date.now()}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.getByLabel('Name your workspace').fill('Workspace');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Skip' }).click();
  await page.getByRole('button', { name: 'Start empty' }).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Open my workspace' }).click();
  await expect(phone ? page.getByTestId('mobile-shell') : page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
  return page;
}

const addPage = (page: Page, title: string) =>
  page.evaluate(async (t) => {
    const app = (window as unknown as { __noesis: { getState(): { workspaceId: string; bump(): void; repos: { pages: { create(p: { workspaceId: string; title: string }): Promise<unknown> } } } } }).__noesis.getState();
    await app.repos.pages.create({ workspaceId: app.workspaceId, title: t });
    app.bump();
  }, title);

const pageTitles = (page: Page) =>
  page.evaluate(async () => {
    const app = (window as unknown as { __noesis: { getState(): { repos: { db: { all(sql: string): Promise<{ title: string }[]> } } } } }).__noesis.getState();
    return (await app.repos.db.all('SELECT title FROM pages WHERE deleted_at IS NULL')).map((r) => r.title);
  });

test('a phone and a PC sync with only the 24 words, and deleting the chain leaves the notes', async ({ browser }) => {
  test.setTimeout(120_000);
  const relay = testRelay();
  const pc = await device(browser, relay, 'pc');
  await addPage(pc, 'Written on the PC');
  await pc.getByRole('button', { name: 'Settings' }).click();
  await pc.getByRole('button', { name: 'Sync', exact: true }).click();
  await pc.getByLabel('Name of this device').fill('Desk');
  await pc.getByRole('button', { name: 'Start sync' }).click();
  // The code for the other device is there at once, as a QR code and as words.
  await expect(pc.getByRole('img', { name: 'QR code of the sync code' })).toBeVisible({ timeout: 20_000 });
  const words = pc.getByTestId('sync-code').getByRole('listitem');
  await expect(words).toHaveCount(24);
  const code = (await words.allInnerTexts()).map((w) => w.replace(/^\d+\.\s*/, '').trim()).join(' ');
  await expect(pc.getByText('relay.example.test')).toBeVisible();

  const phone = await device(browser, relay, 'phone', true);
  await addPage(phone, 'Written on the phone');
  await phone.getByRole('button', { name: 'Settings' }).click();
  await phone.getByRole('button', { name: 'Sync', exact: true }).click();
  await phone.getByLabel('Name of this device').fill('My phone');
  await phone.getByRole('button', { name: 'Join with QR or words' }).click();
  const field = phone.getByLabel('Sync code', { exact: true });
  // Valid words of no chain: said plainly, and nothing is turned on.
  await field.fill(`${'abandon '.repeat(23)}art`);
  await phone.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(phone.getByRole('alert')).toContainText('nothing for these words');
  await field.fill(code);
  await phone.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(phone.getByText('Desk')).toBeVisible({ timeout: 20_000 });
  await expect(phone.getByRole('alert')).toHaveCount(0);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await expect.poll(() => pageTitles(phone)).toEqual(expect.arrayContaining(['Written on the PC', 'Written on the phone']));
  await pc.getByRole('button', { name: 'Sync now' }).click();
  await expect(pc.getByText('My phone')).toBeVisible();
  await expect.poll(() => pageTitles(pc)).toEqual(expect.arrayContaining(['Written on the PC', 'Written on the phone']));

  await pc.getByRole('button', { name: 'Delete from server' }).click();
  await pc.getByRole('dialog').getByRole('button', { name: /Delete from server|Confirm|OK/ }).click();
  await expect(pc.getByRole('button', { name: 'Start sync' })).toBeVisible();
  await phone.getByRole('button', { name: 'Sync now' }).click();
  await expect(phone.getByRole('alert')).toContainText('no longer has this chain');
  for (const p of [pc, phone]) expect(await pageTitles(p)).toEqual(expect.arrayContaining(['Written on the PC', 'Written on the phone']));
  await pc.context().close();
  await phone.context().close();
});
