import { test, expect, type Page } from '@playwright/test';

// An iPhone-sized screen (iPhone 15/16: 390 × 844 CSS pixels) with touch.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const editor = (page: Page) => page.getByLabel('Page content');
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function onboardOnPhone(page: Page) {
  await page.goto(`/?db=e2e-mobile-${Date.now()}`);
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.getByLabel('Name your workspace').fill('Phone Workspace');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // appearance
  await page.getByRole('button', { name: 'Skip' }).click(); // AI optional
  await page.getByRole('button', { name: 'Start empty' }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // editor intro
  await page.getByRole('button', { name: 'Open my workspace' }).click();
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
}

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test('phone layout: write a note, reopen it, quick note, search, today and settings', async ({ page }) => {
  await onboardOnPhone(page);
  const tabs = page.getByRole('navigation', { name: 'Main sections' });
  const notes = page.getByRole('list', { name: 'Notes' });
  // The desktop sidebar and breadcrumb are not shown on a phone.
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveCount(0);
  await noHorizontalScroll(page);

  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Phone note');
  await editor(page).click();
  await page.keyboard.type('Written on a phone');
  await noHorizontalScroll(page);
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();

  await expect(notes.getByRole('button', { name: /Phone note/ })).toBeVisible();
  await notes.getByRole('button', { name: /Phone note/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Phone note');
  await expect(editor(page)).toContainText('Written on a phone');

  await tabs.getByRole('button', { name: 'Quick note' }).click();
  await page.getByLabel('Title (optional)').fill('Idea from the bus');
  await page.getByLabel('Write anything — Markdown works. It goes to your Inbox page.').fill('Buy paper');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved to Inbox.')).toBeVisible();

  await tabs.getByRole('button', { name: 'Notes' }).click();
  await expect(notes.getByRole('button', { name: /Idea from the bus/ })).toBeVisible();
  // Each row previews the start of its note.
  await expect(notes.getByRole('button', { name: /Phone note/ })).toContainText('Written on a phone');
  await page.getByRole('searchbox', { name: 'Search' }).fill('bus');
  await expect(notes.getByRole('listitem')).toHaveCount(1);

  await tabs.getByRole('button', { name: 'Today' }).click();
  await expect(page.getByLabel('Page title')).toBeVisible();
  await expect(tabs.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-current', 'page');
  await expect(tabs.getByRole('button', { name: 'Notes' })).not.toHaveAttribute('aria-current', 'page');

  await tabs.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await noHorizontalScroll(page);
});

test('a sideways phone keeps the phone layout and a tablet-sized screen gets the desktop layout', async ({ page }) => {
  await onboardOnPhone(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByTestId('mobile-shell')).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
  await expect(page.getByTestId('mobile-shell')).toHaveCount(0);
});

test('phone reaches search inside notes, favorites, tasks, databases and the trash', async ({ page }) => {
  await onboardOnPhone(page);
  const back = page.getByRole('button', { name: 'Back', exact: true }).first();
  const more = page.getByRole('group', { name: 'More places' });

  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Shopping');
  await editor(page).click();
  await page.keyboard.type('Remember the lighthouse postcard');
  await back.click();

  // A word that is only in the text: the title filter finds nothing, Enter searches inside the notes.
  const box = page.getByRole('searchbox', { name: 'Search' });
  await box.fill('lighthouse');
  await expect(page.getByText('No titles match. Search inside notes to look in the text too.')).toBeVisible();
  await expect(page.getByText('No titles match “lighthouse”')).toBeVisible();
  await box.press('Enter');
  await expect(page.getByText(/Shopping/).first()).toBeVisible();
  await noHorizontalScroll(page);
  // The keyboard's Search key hides the keyboard so the results show, and opens nothing.
  const full = page.getByRole('searchbox', { name: 'Search pages, notes, documents, tasks…' });
  await expect(full).toHaveAttribute('enterkeyhint', 'search');
  await full.focus();
  await full.press('Enter');
  await expect(full).not.toBeFocused();
  await expect(full).toHaveValue('lighthouse');
  await back.click();

  for (const [shortcut, heading] of [
    ['Favorites', 'Favorites'],
    ['Tasks', 'Tasks'],
    ['Databases', 'Databases'],
    ['Trash', 'Trash'],
  ] as const) {
    await box.fill('');
    await more.getByRole('button', { name: shortcut }).click();
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main sections' })).toBeVisible();
    await noHorizontalScroll(page);
    await back.click();
    await expect(page.getByRole('list', { name: 'Notes' })).toBeVisible();
  }

  // A task added on the phone shows on its list.
  await more.getByRole('button', { name: 'Tasks' }).click();
  await page.getByLabel('New task').fill('Call the plumber');
  await page.getByLabel('New task').press('Enter');
  await expect(page.getByText('Call the plumber').first()).toBeVisible();
});

test('the sync chip stays hidden until sync is set up and opens the sync settings', async ({ page }) => {
  await onboardOnPhone(page);
  await expect(page.getByTestId('sync-chip')).toHaveCount(0);
  // Pausing needs no sync folder, so it shows the chip without starting a round.
  await page.evaluate(async () => {
    const app = (window as unknown as { __noesis: { getState(): { repos: { db: { run(sql: string, args: unknown[]): Promise<unknown> } }; bump(): void } } }).__noesis;
    const { repos, bump } = app.getState();
    await repos.db.run("INSERT INTO sync_meta(key, value) VALUES ('mode', 'paused') ON CONFLICT(key) DO UPDATE SET value = excluded.value", []);
    bump();
  });
  const chip = page.getByTestId('sync-chip');
  await expect(chip).toHaveText('Sync paused');
  await chip.click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByText('Paused', { exact: true })).toBeVisible();
});

test('formatting buttons replace the tab bar while a note has the keyboard', async ({ page }) => {
  await onboardOnPhone(page);
  const tabs = page.getByRole('navigation', { name: 'Main sections' });
  const bar = page.getByRole('toolbar', { name: 'Formatting' });

  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Groceries');
  await expect(bar).toHaveCount(0);
  await editor(page).click();
  await expect(bar).toBeVisible();
  await expect(tabs).toHaveCount(0);
  await noHorizontalScroll(page);

  // Buttons keep the editor focused, so typing goes on after each tap.
  await bar.getByRole('button', { name: 'To-do list' }).click();
  await page.keyboard.type('Milk');
  await expect(editor(page).locator('ul[data-type="taskList"]')).toContainText('Milk');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Oat');
  await bar.getByRole('button', { name: 'Indent' }).click();
  await expect(editor(page).locator('ul[data-type="taskList"] ul[data-type="taskList"]')).toContainText('Oat');
  await bar.getByRole('button', { name: 'Outdent' }).click();
  await expect(editor(page).locator('ul[data-type="taskList"] ul[data-type="taskList"]')).toHaveCount(0);

  await bar.getByRole('button', { name: 'Bold' }).click();
  await page.keyboard.type('Bread');
  await expect(editor(page).locator('strong')).toHaveText('Bread');
  await bar.getByRole('button', { name: 'Undo' }).click();
  await expect(editor(page)).not.toContainText('Bread');

  // A link to another note, without typing brackets on the phone keyboard.
  await page.keyboard.type('See');
  await bar.getByRole('button', { name: 'Link to a note' }).click();
  await expect(editor(page)).toContainText('See [[');
  await page.keyboard.type('Pantry');
  await page
    .getByRole('listbox')
    .getByRole('option', { name: /\+ Pantry/ })
    .click();
  await expect(editor(page).locator('[data-type="page-mention"]')).toHaveText('Pantry');

  // A photo from the camera or library goes in at the cursor.
  const chooser = page.waitForEvent('filechooser');
  await bar.getByRole('button', { name: 'Add a photo' }).click();
  await (await chooser).setFiles({ name: 'shelf.png', mimeType: 'image/png', buffer: Buffer.from(ONE_PIXEL_PNG, 'base64') });
  await expect(editor(page).locator('img[alt="shelf.png"]')).toHaveCount(1);

  await editor(page).click();
  await bar.getByRole('button', { name: 'Hide keyboard' }).click();
  await expect(bar).toHaveCount(0);
  await expect(tabs).toBeVisible();
});

test('a dark theme is dark from the first frame, before the app has loaded', async ({ page }) => {
  await onboardOnPhone(page);
  // The app remembers the theme for the next start.
  expect(await page.evaluate(() => localStorage.getItem('noesis.earlyTheme'))).toBe('system');
  await page.evaluate(() => localStorage.setItem('noesis.earlyTheme', 'dark'));
  // Keep the app itself from loading, so only theme-early.js has run.
  await page.route('**/src/main.tsx*', (route) => route.abort());
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  expect(await page.evaluate(() => document.documentElement.style.background)).toContain('rgb(23, 23, 26)');
});

test('a note row on the phone can be added to favorites and moved to the trash', async ({ page }) => {
  await onboardOnPhone(page);
  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Row actions');
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();
  const row = page.getByRole('list', { name: 'Notes' }).getByRole('listitem').filter({ hasText: 'Row actions' });

  await row.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Add to favorites' }).click();
  await expect(row.getByLabel('Favorites')).toBeVisible();

  // Rows off screen are skipped until scrolled to, so long lists stay quick on a phone.
  expect(await row.evaluate((el) => getComputedStyle(el).contentVisibility)).toBe('auto');

  // A pinned note waits under its own heading at the top of the list.
  const list = page.getByRole('list', { name: 'Notes' });
  await row.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expect(list.getByRole('heading', { name: 'Pinned' })).toBeVisible();
  await expect(row.getByLabel('Pinned')).toBeVisible();
  await row.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Unpin' }).click();
  await expect(list.getByRole('heading', { name: 'Pinned' })).toHaveCount(0);

  await row.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(row).toHaveCount(1);
});

test('the phone notes list sorts by last edit or by title', async ({ page }) => {
  await onboardOnPhone(page);
  for (const title of ['Apple notes', 'Banana notes']) {
    await page.getByRole('button', { name: 'New page' }).click();
    await page.getByLabel('Page title').fill(title);
    await page.getByRole('button', { name: 'Back', exact: true }).first().click();
  }
  const rows = page.getByRole('list', { name: 'Notes' }).getByRole('listitem');
  const sort = page.getByRole('group', { name: 'Sort notes' });
  await expect(sort.getByRole('button', { name: 'Recent' })).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.first()).toContainText('Banana notes');
  // Recent notes come under day headings.
  await expect(page.getByRole('list', { name: 'Notes' }).getByRole('heading', { name: 'Today' })).toBeVisible();
  await sort.getByRole('button', { name: 'A–Z' }).click();
  await expect(page.getByRole('list', { name: 'Notes' }).getByRole('heading')).toHaveCount(0);
  await expect(sort.getByRole('button', { name: 'A–Z' })).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.first()).toContainText('Apple notes');
});

test('an empty phone notes list offers a new note and today’s note', async ({ page }) => {
  await onboardOnPhone(page);
  await expect(page.getByText('No notes yet')).toBeVisible();
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect(page.getByLabel('Page title')).toBeVisible();
});

test('phone text fields are big enough not to zoom, and the back button is easy to tap', async ({ page }) => {
  await onboardOnPhone(page);
  // iOS zooms into a field whose text is under 16 px.
  const size = await page.getByRole('searchbox', { name: 'Search' }).evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
  await page.getByRole('button', { name: 'New page' }).click();
  const box = await page.getByRole('button', { name: 'Back', exact: true }).first().boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
});

test('a note can be copied as Markdown from its menu on the phone', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await onboardOnPhone(page);
  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Packing list');
  await editor(page).click();
  await page.keyboard.type('Charger');
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Copy as Markdown' }).click();
  await expect(page.getByText('Copied as Markdown. Paste it into any app.')).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain('# Packing list');
  expect(text).toContain('Charger');
});

test('swiping a phone note row left moves it to the trash, and a short swipe springs back', async ({ page }) => {
  await onboardOnPhone(page);
  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Swipe me');
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();
  const row = page.getByRole('list', { name: 'Notes' }).getByRole('listitem').filter({ hasText: 'Swipe me' });
  const target = row.getByRole('button', { name: /Swipe me/ });
  const swipe = async (distance: number) => {
    const box = (await target.boundingBox())!;
    const y = box.y + box.height / 2;
    const at = (x: number) => ({ pointerType: 'touch', pointerId: 7, isPrimary: true, clientX: x, clientY: y });
    const start = box.x + box.width - 20;
    await target.dispatchEvent('pointerdown', at(start));
    for (let step = 1; step <= 5; step++) await target.dispatchEvent('pointermove', at(start - (distance * step) / 5));
    await target.dispatchEvent('pointerup', at(start - distance));
  };

  await swipe(40);
  await expect(row).toHaveCount(1);
  await expect(page.getByLabel('Page title')).toHaveCount(0);
  await expect(row.getByTestId('note-row-content')).not.toHaveAttribute('style', /translateX/);

  await swipe(160);
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(row).toHaveCount(1);
});

test('a note opens at its top, and going back returns to the same place in the list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 560 });
  await onboardOnPhone(page);
  for (let i = 1; i <= 9; i++) {
    await page.getByRole('button', { name: 'New page' }).click();
    await page.getByLabel('Page title').fill(`Shelf ${i}`);
    await page.getByRole('button', { name: 'Back', exact: true }).first().click();
  }
  const main = page.locator('#main-scroll');
  const top = () => main.evaluate((el) => el.scrollTop);
  // Rows off screen have an estimated height until they are drawn, so the end of the list moves a few
  // pixels after the first jump. Take the position once it has stayed the same for ten frames.
  const listTop = await main.evaluate(async (el) => {
    for (let same = 0, last = -1; same < 10; ) {
      el.scrollTop = el.scrollHeight;
      await new Promise(requestAnimationFrame);
      same = el.scrollTop === last ? same + 1 : 0;
      last = el.scrollTop;
    }
    return el.scrollTop;
  });
  expect(listTop).toBeGreaterThan(100);

  const notes = page.getByRole('list', { name: 'Notes' });
  await notes.getByRole('button', { name: /Shelf 1\b/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Shelf 1');
  expect(await top()).toBe(0);

  await page.getByRole('button', { name: 'Back', exact: true }).first().click();
  await expect(notes.getByRole('button', { name: /Shelf 1\b/ })).toBeVisible();
  await expect.poll(top).toBeGreaterThan(listTop - 5);

  // Tapping Notes while on the list goes back to its top.
  await page.getByRole('navigation', { name: 'Main sections' }).getByRole('button', { name: 'Notes' }).click();
  await expect.poll(top).toBe(0);
});

test('the search screen offers searches that led somewhere, and they can be cleared', async ({ page }) => {
  await onboardOnPhone(page);
  await page.getByRole('button', { name: 'New page' }).click();
  await page.getByLabel('Page title').fill('Harbour walk');
  await editor(page).click();
  await page.keyboard.type('Seagulls near the pier');
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();

  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const full = page.getByRole('searchbox', { name: 'Search pages, notes, documents, tasks…' });
  await full.fill('seagulls');
  await page.getByRole('option', { name: /Harbour walk/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Harbour walk');
  await page.getByRole('button', { name: 'Back', exact: true }).first().click();

  const recent = page.getByRole('region', { name: 'Recent searches' });
  await full.fill('');
  await expect(recent.getByRole('button', { name: 'seagulls' })).toBeVisible();
  await recent.getByRole('button', { name: 'seagulls' }).click();
  await expect(full).toHaveValue('seagulls');
  await expect(page.getByRole('option', { name: /Harbour walk/ })).toBeVisible();

  await full.fill('');
  await recent.getByRole('button', { name: 'Clear recent searches' }).click();
  await expect(recent).toHaveCount(0);
});

test('a daily note on the phone steps to the day before and after', async ({ page }) => {
  await onboardOnPhone(page);
  const tabs = page.getByRole('navigation', { name: 'Main sections' });
  const nav = page.getByTestId('daily-nav');

  await page.getByRole('button', { name: 'New page' }).click();
  await expect(page.getByLabel('Page title')).toBeVisible();
  await expect(nav).toHaveCount(0);

  await tabs.getByRole('button', { name: 'Today' }).click();
  await expect(nav).toBeVisible();
  const today = (await nav.textContent())!;
  await nav.getByRole('button', { name: 'Previous day' }).click();
  await expect(nav).not.toHaveText(today);
  await expect(tabs.getByRole('button', { name: 'Today' })).not.toHaveAttribute('aria-current', 'page');
  await nav.getByRole('button', { name: 'Next day' }).click();
  await expect(nav).toHaveText(today);
  await expect(tabs.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-current', 'page');
});
