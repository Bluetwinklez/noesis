import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Repos } from '../../src/core/store';

const FIX = join(import.meta.dirname, '..', 'fixtures');
const MOCK_URL = 'http://127.0.0.1:11435/v1';

/** Every test gets its own browser database so runs are independent. */
async function freshApp(page: Page, name = test.info().title) {
  const db = `e2e-${name.replace(/\W+/g, '-')}-${Date.now()}`;
  await page.goto(`/?db=${db}`);
  return db;
}

async function onboard(page: Page, opts: { sample?: boolean } = {}) {
  await page.getByRole('button', { name: 'English' }).click();
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.getByLabel('Name your workspace').fill('E2E Workspace');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // appearance
  await page.getByRole('button', { name: 'Skip' }).click(); // AI optional
  await page.getByRole('button', { name: opts.sample ? 'Add sample content' : 'Start empty' }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // editor intro
  await page.getByRole('button', { name: 'Open my workspace' }).click();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
}

async function newPage(page: Page, title: string) {
  await page.getByRole('button', { name: 'New page' }).first().click();
  const t = page.getByLabel('Page title');
  await t.fill(title);
  return t;
}

const editor = (page: Page) => page.getByLabel('Page content');

async function configureMockAi(page: Page, key = 'test-key') {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'AI providers' }).click();
  await page.getByLabel('Provider').selectOption('custom');
  await page.getByLabel('Server URL').fill(MOCK_URL);
  await page.getByLabel('Chat model').fill('mock-chat');
  await page.getByLabel('Embedding model').fill('mock-embed');
  await page.getByLabel('Text-to-speech model').fill('mock-tts');
  await page.getByLabel('API key').fill(key);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

test('complete visual themes are selectable and survive a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();

  for (const [label, id] of [
    ['Pastel Library', 'library'],
    ['Kawaii Retro', 'kawaii'],
    ['Sherwood', 'sherwood'],
    ['Classic Noesis', 'classic'],
  ] as const) {
    await page.getByRole('radio', { name: label }).click();
    await expect(page.locator('html')).toHaveAttribute('data-visual-theme', id);
    await expect(page.getByRole('radio', { name: label })).toHaveAttribute('aria-checked', 'true');
    await page.screenshot({ path: test.info().outputPath(`${id}-theme.png`), fullPage: true });
  }

  await page.getByRole('radio', { name: 'Sherwood' }).click();
  await page.getByRole('button', { name: 'Accent hue 220' }).click();
  await expect(page.locator('html')).toHaveAttribute('style', /--accent-h:\s*220/);
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ visualTheme?: string; accentHue?: number }>('prefs', {});
    await state.repos.db.flushNow();
    return { visualTheme: saved.visualTheme, accentHue: saved.accentHue };
  })).toEqual({ visualTheme: 'sherwood', accentHue: 220 });
  await page.goto(`/?db=${db}`);
  await expect(page.locator('html')).toHaveAttribute('data-visual-theme', 'sherwood');
  await expect(page.locator('html')).toHaveAttribute('style', /--accent-h:\s*220/);
});

test('a 2,000-row table opens in a bounded page and remains navigable', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const databaseId = await page.evaluate(async () => {
    const app = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string | null } } }).__noesis;
    const { repos, workspaceId } = app.getState();
    if (!workspaceId) throw new Error('Missing workspace');
    const database = await repos.databases.createDatabase(workspaceId, 'Large table');
    const title = (await repos.databases.properties(database.id)).find((property) => property.type === 'title');
    if (!title) throw new Error('Missing title property');
    await repos.databases.addRows(database.id, Array.from({ length: 2_000 }, (_, index) => ({ [title.id]: `Record ${index + 1}` })));
    return database.id;
  });

  // Warm the lazy page/database bundles once; cold module loading is recorded separately in the benchmark notes.
  await page.evaluate((id) => {
    const app = (window as unknown as { __noesis: { getState(): { navigate(route: { name: 'page'; id: string }): void } } }).__noesis;
    app.getState().navigate({ name: 'page', id });
  }, databaseId);
  await expect(page.getByRole('navigation', { name: 'Table pages' })).toBeVisible();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening)/ })).toBeVisible();

  await page.evaluate((id) => {
    (window as unknown as { __largeTableStarted: number }).__largeTableStarted = performance.now();
    const app = (window as unknown as { __noesis: { getState(): { navigate(route: { name: 'page'; id: string }): void } } }).__noesis;
    app.getState().navigate({ name: 'page', id });
  }, databaseId);
  const pagination = page.getByRole('navigation', { name: 'Table pages' });
  await expect(pagination).toBeVisible();
  const openMs = await page.evaluate(() => performance.now() - (window as unknown as { __largeTableStarted: number }).__largeTableStarted);
  console.log(`[performance] warm 2,000-row table open: ${openMs.toFixed(1)} ms`);
  expect(openMs).toBeLessThan(500);
  await expect(page.getByRole('grid').getByRole('row')).toHaveCount(51);
  await expect(page.getByRole('gridcell', { name: 'Record 1', exact: true })).toBeVisible();
  await pagination.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('gridcell', { name: 'Record 51', exact: true })).toBeVisible();
  await expect(page.getByRole('gridcell', { name: 'Record 1', exact: true })).toHaveCount(0);
});

test('the full large-data seed starts under two seconds with a bounded sidebar', async ({ page }) => {
  const key = await freshApp(page);
  await expect(page.getByRole('button', { name: 'English', exact: true })).toBeVisible();
  const databasePath = test.info().outputPath('large-startup.db');
  execFileSync(process.execPath, [join(import.meta.dirname, '..', '..', 'scripts', 'seed-large-data.mjs'), databasePath]);
  const snapshot = readFileSync(databasePath).toString('base64');
  await page.evaluate(async ({ dbKey, encoded }) => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    state.repos.db.driver.flush = async () => {};
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('noesis-storage', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('snapshots', 'readwrite');
      transaction.objectStore('snapshots').put(bytes, dbKey);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(transaction.error); };
    });
  }, { dbKey: key, encoded: snapshot });

  await page.goto(`/?db=${key}`);
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
  const startupMs = await page.evaluate(() => performance.now());
  console.log(`[performance] 5,000-page browser startup: ${startupMs.toFixed(1)} ms`);
  expect(startupMs).toBeLessThan(2_000);
  await expect(page.getByRole('treeitem')).toHaveCount(15);
  await expect(page.getByRole('button', { name: 'Show 15 more pages' })).toBeVisible();
});

async function importFixture(page: Page, button: string, file: string) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button }).first().click();
  await (await chooser).setFiles(join(FIX, file));
}

test('create nested formatted pages that survive a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Parent page');
  await editor(page).click();
  await page.keyboard.type('# Heading one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Plain then ');
  await page.keyboard.press('Control+b');
  await page.keyboard.type('bold words');
  await page.keyboard.press('Control+b');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- bullet item');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/todo');
  await page.keyboard.press('Enter');
  await page.keyboard.type('checklist item');
  await expect(editor(page).locator('h1')).toHaveText('Heading one');
  await expect(editor(page).locator('strong')).toHaveText('bold words');

  // Nested page via the sidebar "add sub-page" button.
  await page.getByRole('treeitem', { name: /Parent page/ }).hover();
  await page.getByRole('treeitem', { name: /Parent page/ }).getByRole('button', { name: 'Add sub-page' }).click();
  await page.getByLabel('Page title').fill('Child page');
  await editor(page).click();
  await page.keyboard.type('Child body text');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Parent page');
  await expect(page.getByText('Saved')).toBeVisible();

  // "Restart": reload the app from storage.
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Parent page/ }).click();
  await expect(editor(page).locator('h1')).toHaveText('Heading one');
  await expect(editor(page).locator('strong')).toHaveText('bold words');
  await expect(editor(page).locator('ul[data-type="taskList"]')).toContainText('checklist item');
  await expect(page.getByText('Child page').first()).toBeVisible();
});

test('Notes imports only selected PDF pages as editable text', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: 'Import PDF as note' }).click();
  await page.getByLabel('PDF file', { exact: true }).setInputFiles(join(FIX, 'sample.pdf'));
  await page.getByLabel('Pages (leave blank for all)').fill('3');
  await page.getByRole('button', { name: 'Create note from PDF' }).click();
  await expect(page.getByRole('alert')).toContainText('Choose valid page numbers');
  await page.getByLabel('Pages (leave blank for all)').fill('2');
  await page.getByRole('button', { name: 'Create note from PDF' }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('sample');
  await expect(editor(page)).toContainText('PDF page 2');
  await expect(editor(page)).toContainText('Calvin cycle');
  await expect(editor(page)).not.toContainText('thylakoid membranes');
  await page.reload();
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: /sample/ }).click();
  await expect(editor(page)).toContainText('Calvin cycle');
});

test('import a PDF, inspect extracted text and find it in search', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Sources' }).click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByText('Photosynthesis Field Notes').first()).toBeVisible();
  await expect(page.getByText('Ready').first()).toBeVisible({ timeout: 20_000 });
  await page.getByText('Photosynthesis Field Notes').first().click();
  await expect(page.getByLabel('Extracted text')).toContainText('Calvin cycle');
  await expect(page.getByLabel('Extracted text')).toContainText('2 pages');

  // A malformed file must fail visibly.
  await importFixture(page, 'Import files', 'fake.pdf');
  await expect(page.getByText(/does not look like a PDF/).first()).toBeVisible();

  await newPage(page, 'Chloroplast notes');
  await editor(page).click();
  await page.keyboard.type('Thylakoid membranes host the light reactions.');
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search pages, notes, documents, tasks…').fill('thylakoid');
  const results = page.getByRole('listbox');
  await expect(results).toContainText('Chloroplast notes');
  await expect(results).toContainText('Document passage');
});

test('source audio asks before upload and waits for text approval', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  let uploads = 0;
  await page.route('https://speech.example.test/v1/audio/transcriptions', async (route) => {
    uploads++;
    await route.fulfill({ json: { text: 'Transcript from the mock provider.' }, headers: { 'access-control-allow-origin': '*' } });
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'AI providers' }).click();
  await page.getByLabel('Provider').selectOption('custom');
  await page.getByLabel('Server URL').fill('https://speech.example.test/v1');
  await page.getByLabel('Transcription model').fill('mock-speech');
  await page.getByRole('switch', { name: 'Allow sending content to this provider without asking each time' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Sources', exact: true }).click();

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import files', exact: true }).click();
  await (await chooser).setFiles({ name: 'interview.wav', mimeType: 'audio/wav', buffer: Buffer.from([1, 2, 3]) });
  const dialog = page.getByRole('dialog').filter({ hasText: 'Send original media to OpenAI-compatible server?' });
  await expect(dialog).toContainText('interview.wav');
  expect(uploads).toBe(0);
  await dialog.getByRole('button', { name: 'Keep local' }).click();
  await expect(page.getByText(/The original file was kept on this device/)).toBeVisible();
  expect(uploads).toBe(0);

  await page.getByRole('button', { name: 'Source actions' }).click();
  await page.getByText('Reprocess', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Send to OpenAI-compatible server' }).click();
  await expect(page.getByText('Awaiting text approval')).toBeVisible();
  await page.getByRole('button', { name: /interview/ }).click();
  const preview = page.getByLabel('Extracted text');
  await expect(preview).toContainText('Transcript from the mock provider.');
  await expect(preview).toContainText('Text extracted by OpenAI-compatible server');
  await preview.getByRole('button', { name: 'Approve and index' }).click();
  await expect(preview.getByText('Ready', { exact: true })).toBeVisible();
  expect(uploads).toBe(1);
});

test('startup flags interrupted source processing and the existing reprocess action recovers it', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Sources', exact: true }).click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByText('Ready', { exact: true })).toBeVisible({ timeout: 20_000 });
  // Persist the state left by a process stopped during PDF/OCR extraction.
  await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    const source = (await state.repos.sources.list(state.workspaceId))[0];
    await state.repos.sources.setStatus(source.id, 'processing', 'extraction');
    await state.repos.db.flushNow();
  });
  await page.reload();
  await page.getByRole('button', { name: 'Sources', exact: true }).click();
  await expect(page.getByText('Processing interrupted — retry', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Source actions' }).click();
  await page.getByRole('menuitem', { name: 'Reprocess' }).click();
  await expect(page.getByText('Ready', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Processing interrupted — retry', { exact: true })).toHaveCount(0);
  await page.getByText('Photosynthesis Field Notes', { exact: true }).click();
  await expect(page.getByLabel('Extracted text')).toContainText('RuBisCO');
});

test('source-grounded notebook answer with navigable citations', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByLabel('Use Photosynthesis Field Notes')).toBeEnabled({ timeout: 20_000 });
  const ask = page.getByLabel('Ask a question about the selected sources…');
  await ask.fill('Which enzyme catalyses carbon fixation?');
  await ask.press('Enter');
  await expect(page.getByText('Sources used')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-evidence="uncited"]').first()).toBeVisible();
  await expect(page.getByText(/RuBisCO|Calvin|chloroplast|Photosynthesis/i).first()).toBeVisible();
  // Fabricated marker [9] must be removed.
  await expect(page.getByText('[9]')).toHaveCount(0);
  await page.getByRole('button', { name: /Photosynthesis Field Notes · p\. \d/ }).first().click();
  await expect(page.locator('mark')).toBeVisible();

  // Edit an AI-generated note.
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Untitled notebook/ }).click();
  await page.getByRole('tab', { name: 'Studio' }).click();
  await page.getByRole('button', { name: 'Summary' }).click();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('dialog').getByRole('button', { name: 'Save to notebook' }).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Note body (Markdown)').fill('Edited summary text');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Edited summary text');
});

test('Studio condenses a long source and preserves its coverage note after reload', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import files', exact: true }).first().click();
  await (await chooser).setFiles({ name: 'Long field report.txt', mimeType: 'text/plain', buffer: Buffer.from('The excavation project carefully catalogues ancient artefacts. '.repeat(2000) + '\nFINAL FINDING: 731 artefacts were recovered in Izmir.') });
  await expect(page.getByLabel('Use Long field report')).toBeEnabled({ timeout: 30000 });
  await page.getByRole('button', { name: 'Summary', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('status', { name: 'Source coverage' })).toContainText(/Long source condensed in \d+ parts/, { timeout: 30000 });
  await expect(dialog).toContainText('Citations open the original sources');
  await dialog.getByRole('button', { name: 'Save to notebook' }).click();
  await expect(dialog.getByRole('button', { name: 'Save to notebook' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Untitled notebook/ }).click();
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: /Summary/ }).last().click();
  await expect(page.getByRole('dialog').getByRole('status', { name: 'Source coverage' })).toContainText('Long source condensed');
});

test('flashcards can be studied with spaced repetition and the schedule survives a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByLabel('Use Photosynthesis Field Notes')).toBeEnabled({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Flashcards', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save to notebook' }).click({ timeout: 30_000 });
  await expect(dialog.getByRole('button', { name: 'Save to notebook' })).toHaveCount(0);
  await dialog.getByRole('tab', { name: 'Study (2 due)' }).click();
  await expect(dialog.getByRole('group', { name: 'How well did you remember?' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Click to flip' }).click();
  await dialog.getByRole('button', { name: /^Good/ }).click();
  await expect(dialog.getByRole('tab', { name: 'Study (1 due)' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Click to flip' }).click();
  await dialog.getByRole('button', { name: /^Easy/ }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'All caught up.' })).toContainText('Next review:');
  await page.keyboard.press('Escape');
  // The browser database flushes on a short timer.
  await page.waitForTimeout(700);
  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Untitled notebook/ }).click();
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: /Flashcards/ }).last().click();
  await expect(page.getByRole('dialog').getByRole('tab', { name: 'Study (0 due)' })).toBeVisible();
});

test('unsupported and uncited answers show a persisted evidence warning', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByLabel('Use Photosynthesis Field Notes')).toBeEnabled({ timeout: 20000 });
  const ask = page.getByLabel('Ask a question about the selected sources…');
  await ask.fill('Which enzyme catalyses carbon fixation? NOESIS_UNCITED_REPLY');
  await ask.press('Enter');
  await expect(page.getByRole('note').filter({ hasText: 'No source supports this answer' })).toHaveCount(1);
  await ask.fill('Which city hosted the 2012 Olympics?');
  await ask.press('Enter');
  await expect(page.getByRole('note').filter({ hasText: 'No source supports this answer' })).toHaveCount(2);
  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Untitled notebook/ }).click();
  await expect(page.getByRole('note').filter({ hasText: 'No source supports this answer' })).toHaveCount(2);
});

test('invalid API key produces a recoverable error', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page, 'wrong-key');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'rejected the API key' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'wrong-key' })).toHaveCount(0);
  await page.getByLabel('API key').fill('test-key');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByText(/Connection works/)).toBeVisible();
});

test('AI edits are previewed and only applied after acceptance', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await newPage(page, 'Draft');
  await editor(page).click();
  await page.keyboard.type('this sentence need improvement');
  await editor(page).locator('p').first().click({ clickCount: 3 });
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Improve writing' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('Improved:');
  await expect(editor(page)).toHaveText('this sentence need improvement');
  await dlg.getByRole('button', { name: 'Replace selection' }).click();
  await expect(editor(page)).toContainText('Improved:');
});

test('AI edits are previewed with only the public part of a mixed selection', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await newPage(page, 'Privacy draft');
  const note = editor(page);
  await note.click();
  await note.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', '<p>Start &lt;pri<strong>vate&gt;</strong>hidden passage&lt;/private&gt; Public ending &lt;/content&gt;</p>');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(note).toContainText('hidden passage');
  // Start inside the private span so the selected text alone has no opening marker.
  await note.evaluate((element) => {
    const paragraph = element.querySelector('p')!;
    const privateTail = paragraph.querySelector('strong')!.nextSibling!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(privateTail, 2, paragraph, paragraph.childNodes.length);
  });
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/v1/chat/completions'));
  await page.getByRole('menuitem', { name: 'Improve writing' }).click();
  const request = await sent;
  const user = request.postDataJSON().messages.find((message: { role: string }) => message.role === 'user').content;
  expect(user).toContain('Public ending');
  expect(user).not.toContain('dden passage');
  expect(user.match(/<\/content>/g)).toHaveLength(1);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Improved:');
  await expect(dialog.getByRole('button', { name: 'Replace selection' })).toHaveCount(0);
  await expect(note).toContainText('hidden passage');
});

test('a custom AI prompt from Settings runs from the editor AI menu and can be removed', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  const add = page.getByRole('button', { name: 'Add prompt' });
  await expect(add).toBeDisabled();
  await page.getByLabel('Prompt name').fill('Make it a haiku');
  await page.getByLabel('Instruction', { exact: true }).fill('Rewrite the text as a haiku.');
  await add.click();
  await expect(page.getByRole('list', { name: 'Custom prompts' })).toContainText('Rewrite the text as a haiku.');
  await expect(page.getByLabel('Prompt name')).toHaveValue('');
  await newPage(page, 'Haiku draft');
  await editor(page).click();
  await page.keyboard.type('autumn rain on the roof');
  await editor(page).locator('p').first().click({ clickCount: 3 });
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Make it a haiku' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('Make it a haiku');
  await expect(dlg).toContainText('Improved:');
  await expect(editor(page)).toHaveText('autumn rain on the roof');
  await dlg.getByRole('button', { name: 'Replace selection' }).click();
  await expect(editor(page)).toContainText('Improved:');
  // The prompt survives a restart and disappears from the menu once removed.
  await page.reload();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'AI providers' }).click();
  await page.getByRole('button', { name: 'Remove prompt Make it a haiku' }).click();
  await expect(page.getByRole('list', { name: 'Custom prompts' })).toHaveCount(0);
});

test('weekly digest loads on demand, summarises recent pages for review and saves only on request', async ({ page }) => {
  let digestLoaded = false;
  page.on('request', (req) => {
    if (req.url().includes('/src/features/home/weekly-digest.ts')) digestLoaded = true;
  });
  await freshApp(page);
  await onboard(page);
  await expect(page.getByRole('button', { name: 'Weekly digest' })).toBeVisible();
  expect(digestLoaded).toBe(false);
  await page.getByRole('button', { name: 'Weekly digest' }).click();
  await expect.poll(() => digestLoaded).toBe(true);
  await expect(page.getByText('Nothing was written or finished in the last 7 days.')).toBeVisible();
  await configureMockAi(page);
  await newPage(page, 'Field trip');
  await editor(page).click();
  await page.keyboard.type('We counted nine herons at the lake. <private>door code 4471</private>');
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Weekly digest' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('## Field trip (new,');
  await expect(dlg).toContainText('nine herons');
  await expect(dlg).not.toContainText('4471');
  await expect(dlg).toContainText('Improved:');
  await dlg.getByRole('button', { name: 'Save as page' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toContainText('Improved:');
  await expect(page.getByRole('button', { name: /Weekly digest · / }).first()).toBeVisible();
});

test('backup export and restore', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Before backup');
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Storage & backups' }).click();
  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Create backup' }).click();
  const backupPath = test.info().outputPath('backup.noesisbak');
  await (await dl).saveAs(backupPath);
  expect(readFileSync(backupPath).subarray(0, 2).toString()).toBe('PK');

  await newPage(page, 'After backup');
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Storage & backups' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Restore from backup' }).click();
  await (await chooser).setFiles(backupPath);
  const safety = page.waitForEvent('download');
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
  await safety;
  await expect(page.getByText(/Backup restored/)).toBeVisible();
  await page.waitForLoadState('load');
  await expect(page.getByRole('treeitem', { name: /Before backup/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('treeitem', { name: /After backup/ })).toHaveCount(0);
});

test('a throwing view shows recovery while sidebar navigation and retry keep working', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.evaluate(() => {
    const app = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis;
    const original = app.getState().repos.notebooks.list.bind(app.getState().repos.notebooks);
    // Inject invalid render results in this test's memory; never change stored data.
    (window as unknown as { __restoreNotebookList: () => void }).__restoreNotebookList = () => { app.getState().repos.notebooks.list = original; };
    app.getState().repos.notebooks.list = async () => [{ id: 'synthetic', title: { unexpected: true }, updated_at: Date.now() }] as unknown as Awaited<ReturnType<typeof original>>;
  });
  await page.getByRole('button', { name: 'AI Notebooks', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('This view could not be displayed');
  await expect(page.getByRole('complementary', { name: 'Sidebar' })).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'AI Notebooks', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('This view could not be displayed');
  await page.evaluate(() => (window as unknown as { __restoreNotebookList: () => void }).__restoreNotebookList());
  await page.getByRole('button', { name: 'Reload view', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'AI Notebooks', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
});

test('a corrupt database opens independent recovery and restores a backup', async ({ page }) => {
  const key = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Recovery treasure');
  await editor(page).click();
  await page.keyboard.type('This text returns from the backup.');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Create backup', exact: true }).click();
  const backup = await downloadEvent;
  const path = await backup.path();
  expect(path).toBeTruthy();
  await page.evaluate(async (dbKey) => {
    // Write only this test's isolated snapshot. No installed application data is used.
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    await state.repos.db.flushNow();
    // Simulate an already terminated writer so pagehide cannot overwrite the fixture.
    state.repos.db.driver.flush = async () => {};
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('noesis-storage', 1);
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('snapshots', 'readwrite');
      tx.objectStore('snapshots').put(new TextEncoder().encode('corrupt SQLite fixture'), dbKey);
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error);
    });
  }, key);
  await page.reload();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Database recovery' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('recovery-screen.png') });
  // Failed restores leave the raw bytes available for export and another attempt.
  let chooser = page.waitForEvent('filechooser');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await (await chooser).setFiles({ name: 'bad.noesisbak', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid archive') });
  await expect(page.getByRole('alert')).toContainText('not a valid Noesis backup');
  const rawEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export raw database' }).click();
  const raw = await rawEvent;
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(readFileSync((await raw.path())!));
  expect(await zip.file('noesis.db')!.async('string')).toBe('corrupt SQLite fixture');
  chooser = page.waitForEvent('filechooser');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await (await chooser).setFiles(path!);
  await page.getByRole('treeitem', { name: /Recovery treasure/ }).click();
  await expect(editor(page)).toContainText('This text returns from the backup.');
  const preserved = await page.evaluate(async (dbKey) => {
    const db = await new Promise<IDBDatabase>((resolve) => { const req = indexedDB.open('noesis-storage', 1); req.onsuccess = () => resolve(req.result); });
    return new Promise<boolean>((resolve) => {
      const req = db.transaction('snapshots').objectStore('snapshots').getAllKeys();
      req.onsuccess = () => { db.close(); resolve(req.result.some((k) => String(k).startsWith(`${dbKey}.pre-recovery-`))); };
    });
  }, key);
  expect(preserved).toBe(true);
});

test('local editing keeps working offline', async ({ page, context }) => {
  const db = await freshApp(page);
  await onboard(page);
  // Load lazily-split screens once so the dev server is not needed while offline.
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await newPage(page, 'Offline page');
  await context.setOffline(true);
  await expect(page.getByText('Offline', { exact: true })).toBeVisible();
  await editor(page).click();
  await page.keyboard.type('written without a connection');
  await expect(page.getByText('Saved')).toBeVisible();
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search pages, notes, documents, tasks…').fill('connection');
  await expect(page.getByRole('listbox')).toContainText('Offline page');
  await page.waitForTimeout(500);
  await context.setOffline(false);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Offline page/ }).click();
  await expect(editor(page)).toContainText('written without a connection');
});

test('audio overview with a TTS-capable provider', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Beekeeping research/ }).click();
  await page.getByRole('button', { name: 'Generate audio overview' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(/Welcome\./, { timeout: 20_000 });
  await expect(page.locator('audio')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Create audio' }).click();
  await expect(page.locator('audio')).toHaveCount(1, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Transcript' }).click();
  await expect(page.getByText(/Welcome\./)).toBeVisible();
});

test('command palette, keyboard shortcuts, trash and restore', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await page.keyboard.press('Control+k');
  await page.getByLabel('Search or run a command…').fill('Welcome');
  await expect(page.getByRole('option', { name: /Welcome tour/ }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Page title')).toHaveValue('Welcome tour');
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await page.getByRole('button', { name: 'Trash' }).click();
  await expect(page.getByText('Welcome tour')).toBeVisible();
  await page.getByRole('button', { name: 'Restore' }).first().click();
  await expect(page.getByRole('treeitem', { name: /Welcome tour/ })).toBeVisible();
  // Database views persist.
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await page.getByRole('tab', { name: /Board/ }).click();
  await expect(page.getByText('Kürk Mantolu Madonna')).toBeVisible();
});

test('ask across notebooks opens a cited page and warns when evidence is missing', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await newPage(page, 'Glacier evidence');
  await editor(page).fill('Glacier basalt records the ancient volcanic landscape.');
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    await state.repos.db.flushNow();
    return true;
  })).toBe(true);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  const ask = page.getByRole('region', { name: 'Ask across your workspace' });
  await ask.getByLabel('Question across notebooks and pages').fill('glacier basalt');
  await ask.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(ask.getByRole('button', { name: 'Glacier evidence' })).toBeVisible({ timeout: 20_000 });
  await ask.getByRole('button', { name: 'Glacier evidence' }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Glacier evidence');
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await ask.getByLabel('Question across notebooks and pages').fill('quasarxylophone987');
  await ask.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(ask.getByRole('note')).toBeVisible();
  await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    const source = await state.repos.sources.create({ workspaceId: state.workspaceId, title: 'Ocean study', kind: 'note', origin: 'pasted' });
    const text = 'Coral reefs shelter many species in tropical seas.';
    await state.repos.sources.setExtracted(source.id, text, null, {});
    await state.repos.sources.replaceChunks(source.id, [{ text, pageNumber: null, charStart: 0, charEnd: text.length, embedding: null }], null);
    await state.repos.sources.setStatus(source.id, 'ready', 'done');
    const notebook = await state.repos.notebooks.create(state.workspaceId, 'Ocean notebook');
    await state.repos.notebooks.addSource(notebook.id, source.id);
  });
  await ask.getByLabel('Question across notebooks and pages').fill('coral reefs');
  await ask.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(ask.getByRole('button', { name: 'Ocean study' })).toBeVisible({ timeout: 20_000 });
  await ask.getByRole('button', { name: 'Ocean study' }).click();
  await expect(page.getByText('Coral reefs shelter many species in tropical seas.')).toBeVisible();
});

test('ask across notebooks sends only public page evidence to the AI provider', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    await state.repos.pages.create({
      workspaceId: state.workspaceId,
      title: 'Moraine notes <private>hidden title</private>',
      content: { type: 'doc', content: [
        paragraph('A glacier leaves a moraine as it retreats. <private>'),
        paragraph('hidden paragraph </private> The rocks show the ice margin.'),
      ] },
    });
  });
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  const ask = page.getByRole('region', { name: 'Ask across your workspace' });
  await ask.getByLabel('Question across notebooks and pages').fill('glacier moraine <private>hidden question</private>');
  const outgoing = page.waitForRequest((request) => request.url() === `${MOCK_URL}/chat/completions` && request.method() === 'POST');
  await ask.getByRole('button', { name: 'Ask AI', exact: true }).click();
  const { messages } = (await outgoing).postDataJSON();
  const sent = messages.at(-1).content;
  expect(sent).toContain('<content>\n<source n="1" title="Moraine notes">');
  expect(sent).toContain('The rocks show the ice margin.');
  expect(sent).toContain('</content>\n\nQuestion: glacier moraine');
  expect(sent).not.toMatch(/hidden|<private>/);
  await expect(ask.getByRole('button', { name: 'Moraine notes', exact: true })).toBeVisible();
});

test('command palette: a still mouse does not choose a row, and Enter right after typing runs the first match', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.keyboard.press('Control+k');
  const options = page.getByRole('dialog', { name: 'Command palette' }).getByRole('option');
  const row = (await options.nth(5).boundingBox())!;
  await page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);
  await page.mouse.move(row.x + 60, row.y + row.height / 2);
  await page.keyboard.press('Control+k');
  await expect(options.nth(5)).toBeVisible();
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await page.mouse.move(row.x + 64, row.y + row.height / 2);
  await expect(options.nth(5)).toHaveAttribute('aria-selected', 'true');
  // The list gets shorter than the chosen row; Enter must still run the first match.
  await page.getByLabel('Search or run a command…').evaluate((input: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Knowledge gr');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.keyboard.press('Enter');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Knowledge Graph');
});

test('today shortcut creates one daily note and the sidebar calendar navigates dates', async ({ page }) => {
  // Keep the date stable and let timers run during setup.
  await page.clock.install({ time: new Date('2026-11-03T11:59:00') });
  await freshApp(page);
  await onboard(page);
  const today = await page.evaluate(() => {
    const date = new Date();
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return { key };
  });
  await page.keyboard.press('Control+Alt+d');
  await expect(page.getByLabel('Page title')).toHaveValue(today.key);
  await expect(page.getByRole('treeitem', { name: /Daily notes/ })).toBeVisible();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByLabel('Page title')).toHaveCount(0);

  // Fast keyboard input must work before any focus or search timer can fire.
  await page.clock.pauseAt(new Date('2026-11-03T12:00:00'));
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  const todayCommand = "Open today's note";
  await page.keyboard.press('Control+k');
  await page.keyboard.insertText(todayCommand);
  const query = await palette.getByRole('textbox').inputValue();
  await page.keyboard.press('Enter');
  await page.clock.resume();
  await expect(palette).toHaveCount(0);
  expect(query).toBe(todayCommand);
  await expect(page.getByLabel('Page title')).toHaveValue(today.key);
  await expect(page.getByRole('treeitem', { name: new RegExp(today.key) })).toHaveCount(1);

  await expect(page.getByLabel('Daily notes calendar')).toBeVisible();
  const calendar = page.getByRole('region', { name: 'Daily notes calendar' });
  await calendar.getByRole('button', { name: 'Next month', exact: true }).click();
  const target = await page.evaluate(() => {
    const date = new Date();
    date.setMonth(date.getMonth() + 1, 1);
    return { title: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-01`, full: new Intl.DateTimeFormat('en-US', { dateStyle: 'full' }).format(date) };
  });
  await expect(calendar.getByRole('button', { name: target.full, exact: true })).toBeVisible();
  await calendar.getByRole('button', { name: target.full, exact: true }).click();
  await expect(page.getByLabel('Page title')).toHaveValue(target.title);
});

test('tabs restore, split editors save, and contents follows headings', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'First tab');
  await editor(page).fill('First content');
  await newPage(page, 'Second tab');
  await editor(page).fill('Second content');
  const tabs = page.getByRole('navigation', { name: 'Open pages' });
  await expect(tabs.getByRole('button', { name: 'First tab' })).toBeVisible();
  const firstTab = tabs.getByRole('button', { name: 'First tab', exact: true }).locator('..');
  await firstTab.getByRole('button', { name: 'Toggle side-by-side view' }).click();
  await expect(page.getByLabel('Page content')).toHaveCount(2);
  await page.getByLabel('Page content').nth(0).fill('Second edited');
  await page.getByLabel('Page content').nth(1).fill('First edited');
  await page.evaluate(async () => {
    const modulePath = '/src/app/pendingWrites.ts';
    const pending = await import(/* @vite-ignore */ modulePath);
    await pending.flushAllWrites();
  });
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Second tab/ }).click();
  await expect(page.getByRole('navigation', { name: 'Open pages' }).getByRole('button', { name: 'First tab' })).toBeVisible();
  await expect(page.getByLabel('Page content')).toHaveCount(2);
  await expect(page.getByLabel('Page content').nth(0)).toContainText('Second edited');
  await expect(page.getByLabel('Page content').nth(1)).toContainText('First edited');
  await page.getByLabel('Page content').nth(0).evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '## Navigation heading\n\nBody');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.getByRole('button', { name: 'Table of contents', exact: true }).first().click();
  await expect(page.getByRole('navigation', { name: 'Table of contents' }).first()).toContainText('Navigation heading');
  const activeEditor = page.getByLabel('Page content').nth(0);
  await activeEditor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/toc');
  await page.getByRole('option', { name: 'Table of contents' }).click();
  await expect(activeEditor.locator('[data-type="table-of-contents"]')).toContainText('Navigation heading');
  const currentTabs = page.getByRole('navigation', { name: 'Open pages' });
  await currentTabs.getByRole('button', { name: 'First tab', exact: true }).locator('..').getByRole('button', { name: 'Close tab' }).click();
  await currentTabs.getByRole('button', { name: 'Second tab', exact: true }).locator('..').getByRole('button', { name: 'Close tab' }).click();
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    return state.repos.settings.get<{ ids: string[] }>(`pageTabs:${state.workspaceId}`, { ids: ['pending'] });
  })).toMatchObject({ ids: [] });
});

test('pasting plain-text markdown creates structured blocks', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Pasted notes');
  await editor(page).click();
  await editor(page).evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', '## Agenda\n\n- first point\n- second point\n\nNext steps:\n\n- [ ] follow up');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(editor(page).locator('h2')).toHaveText('Agenda');
  await expect(editor(page).locator('ul:not([data-type]) li')).toHaveCount(2);
  await expect(editor(page).locator('ul[data-type="taskList"]')).toContainText('follow up');
  await expect(editor(page)).not.toContainText('## Agenda');
});

test('import a Notion export with nested pages, links and a database', async ({ page }) => {
  const JSZip = (await import('jszip')).default;
  const z = new JSZip();
  const id = '0123456789abcdef0123456789abcdef';
  z.file(`Export-1/Garden ${id}.md`, `# Garden\n\nSee [Seeds](Garden%20${id}/Seeds%20aaaabbbbccccddddeeeeffff00001111.md).`);
  z.file(`Export-1/Garden ${id}/Seeds aaaabbbbccccddddeeeeffff00001111.md`, '# Seeds\n\nSow tomatoes in March.');
  z.file(`Export-1/Garden ${id}/Plants bbbbccccddddeeeeffff000011112222.csv`, 'Name,Height\nTomato,120\nBasil,40\n');
  const zipPath = test.info().outputPath('notion.zip');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(zipPath, await z.generateAsync({ type: 'uint8array' }));

  await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Storage & backups' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import…' }).click();
  await (await chooser).setFiles(zipPath);
  await expect(page.getByText('Imported 2 pages, 1 database and 0 images.')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel('Page title')).toHaveValue('Imported from Notion');
  await page.getByRole('treeitem', { name: /Imported from Notion/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /^.*Garden/ }).click();
  await expect(editor(page).getByRole('link', { name: 'Seeds' })).toBeVisible();
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search pages, notes, documents, tasks…').fill('tomatoes');
  await expect(page.getByRole('listbox')).toContainText('Seeds');
});

test('quick capture saves a note to the Inbox', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.keyboard.press('Control+Shift+Space');
  await page.getByLabel('Title (optional)').fill('Idea');
  await page.getByLabel('Write anything — Markdown works. It goes to your Inbox page.').fill('- call the printer\n- **buy** paper');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Saved to Inbox.')).toBeVisible();
  await page.getByRole('treeitem', { name: /Inbox/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Idea/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Idea');
  await expect(editor(page)).toContainText('call the printer');
  await expect(editor(page).locator('strong')).toHaveText('buy');
});

test('typing in a dialog keeps focus in the field being typed in', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.keyboard.press('Control+Shift+Space');
  const title = page.getByLabel('Title (optional)');
  await expect(title).toBeFocused();
  await page.keyboard.type('Plan', { delay: 40 });
  const body = page.getByLabel('Write anything — Markdown works. It goes to your Inbox page.');
  await body.click();
  await page.keyboard.type('buy milk and bread', { delay: 40 }); // every keystroke re-renders the dialog
  await expect(title).toHaveValue('Plan');
  await expect(body).toHaveValue('buy milk and bread');
  await expect(body).toBeFocused();
});

test('images are read with offline OCR, without an AI provider', async ({ page, browser }) => {
  test.setTimeout(180_000);
  // Render a crisp text image to import.
  const shot = await browser.newPage({ viewport: { width: 900, height: 220 } });
  await shot.setContent('<body style="margin:0;background:#fff"><p style="font:48px Arial;margin:40px">Chlorophyll absorbs sunlight</p></body>');
  const pngPath = test.info().outputPath('ocr.png');
  await shot.screenshot({ path: pngPath });
  await shot.close();

  await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Sources' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import files' }).first().click();
  await (await chooser).setFiles(pngPath);
  await expect(page.getByText('Ready').first()).toBeVisible({ timeout: 120_000 });
  await page.getByText('ocr', { exact: true }).click();
  await expect(page.getByLabel('Extracted text')).toContainText(/Chlorophyll absorbs sunlight/i);

  // A "scanned" PDF: the page is only an image, so there is no text layer to extract.
  const { readFileSync } = await import('node:fs');
  const pdfPage = await browser.newPage();
  await pdfPage.setContent(`<img style="width:100%" src="data:image/png;base64,${readFileSync(pngPath).toString('base64')}">`);
  const pdfPath = test.info().outputPath('scan.pdf');
  await pdfPage.pdf({ path: pdfPath, format: 'A4' });
  await pdfPage.close();
  await page.keyboard.press('Escape');
  const chooser2 = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import files' }).first().click();
  await (await chooser2).setFiles(pdfPath);
  await expect(page.getByText('Ready')).toHaveCount(2, { timeout: 120_000 });
  await page.getByText('scan', { exact: true }).click();
  await expect(page.getByLabel('Extracted text')).toContainText(/absorbs sunlight/i);
});

test('database timeline view shows dated rows and persists', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await page.getByRole('button', { name: 'Add view' }).click();
  await page.getByRole('menuitem', { name: 'Timeline' }).click();
  await expect(page.getByRole('grid', { name: 'Timeline' }).getByRole('gridcell')).toHaveCount(3);
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await expect(page.getByRole('tab', { name: /Timeline/ })).toBeVisible();
});

test('two-way relation keeps both sides linked and a rollup sums linked rows', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  const grid = page.getByRole('grid');
  // Self-relation, two-way: adds "Reading list" and its paired back-link column.
  await page.getByRole('button', { name: 'Add property' }).click();
  await page.getByRole('menuitem', { name: 'Relation' }).click();
  await expect(page.getByLabel('Two-way: also show the link in the other database')).toBeChecked();
  await page.getByRole('dialog').getByRole('button', { name: /Reading list/ }).click();
  const headers = grid.locator('thead th');
  await expect(headers.filter({ hasText: 'Reading list' })).toHaveCount(2);
  const names = await headers.allInnerTexts();
  const fwd = names.findIndex((n) => n.includes('Reading list'));
  const back = names.findIndex((n, i) => i > fwd && n.includes('Reading list'));
  const row = (title: RegExp) => grid.getByRole('row').filter({ has: page.locator('td:nth-child(2)', { hasText: title }) });
  await row(/Scientific Revolutions/).locator('td').nth(fwd).getByRole('button').first().click();
  await page.locator('button').filter({ has: page.locator('input[type=checkbox]'), hasText: 'Thinking, Fast and Slow' }).click();
  await page.keyboard.press('Escape');
  await expect(row(/Thinking, Fast/).locator('td').nth(back)).toContainText('The Structure of Scientific Revolutions');
  // Rollup: sum of the linked rows' pages.
  await page.getByRole('button', { name: 'Add property' }).click();
  await page.getByRole('menuitem', { name: 'Rollup' }).click();
  await page.getByLabel('Property of the linked rows').selectOption({ label: 'Pages' });
  await page.getByLabel('Calculate').selectOption({ label: 'Sum' });
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  const rollupCol = (await headers.allInnerTexts()).findIndex((n) => n.includes('Rollup'));
  await expect(row(/Scientific Revolutions/).locator('td').nth(rollupCol)).toHaveText('499');
});

test('a page exports straight to a PDF file', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Welcome tour/ }).click();
  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Export as PDF' }).click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/\.pdf$/);
  const bytes = await (await import('node:fs/promises')).readFile((await file.path())!);
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
  expect(bytes.length).toBeGreaterThan(5_000); // embedded (subset) font + content
});

test('export everything and import it on another computer', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Storage & backups' }).click();
  const dl = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export all…' }).click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/^Noesis .+\.zip$/);
  const zipPath = test.info().outputPath('export.zip');
  await file.saveAs(zipPath);
  await expect(page.getByText(/Exported \d+ pages, 1 database/)).toBeVisible();

  // "Another computer": a brand-new, empty workspace database.
  await freshApp(page, 'second computer');
  await onboard(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Storage & backups' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import…' }).click();
  await (await chooser).setFiles(zipPath);
  await expect(page.getByText(/Also restored 3 tasks and 1 source/)).toBeVisible({ timeout: 20_000 });
  await page.getByRole('treeitem', { name: /Imported from Noesis/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Welcome tour/ }).click();
  await expect(editor(page)).toContainText('Your notes are stored only on this computer.');
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await expect(page.getByText('Thinking, Fast and Slow')).toBeVisible();
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await expect(page.getByText('Finish literature review')).toBeVisible();
});

test('settings: editor font, spacing, week start, interface size, start page and reset', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Open on start' })).toBeVisible(); // General is the first section

  await page.getByRole('radiogroup', { name: 'Week starts on' }).getByRole('radio', { name: 'Sunday' }).click();
  await page.getByRole('radiogroup', { name: 'Open on start' }).getByRole('radio', { name: 'Last opened page' }).click();

  await page.getByRole('button', { name: 'Editor', exact: true }).click();
  await page.getByRole('radiogroup', { name: 'Editor font' }).getByRole('radio', { name: 'Monospace' }).click();
  await page.getByRole('radiogroup', { name: 'Line spacing' }).getByRole('radio', { name: 'Relaxed' }).click();
  await page.getByLabel('Editor text size').fill('20');

  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await page.getByRole('radiogroup', { name: 'Interface size' }).getByRole('radio', { name: '110%' }).click();
  await expect(page.locator('html')).toHaveCSS('font-size', '17.6px');

  // The editor uses the chosen font, size and spacing.
  await page.getByRole('treeitem', { name: /Welcome tour/ }).click();
  const ed = editor(page);
  await expect(ed).toHaveCSS('font-size', '20px');
  await expect(ed).toHaveCSS('line-height', '39px');
  expect(await ed.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/Cascadia|monospace/);

  // Calendar weeks start on Sunday.
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await page.getByRole('tab', { name: /Calendar/ }).click();
  await expect(page.getByText('Sun', { exact: true }).first()).toBeVisible();
  const firstHeader = await page.locator('text=/^(Sun|Mon)$/').first().textContent();
  expect(firstHeader).toBe('Sun');

  // "Last opened page" reopens the Reading list after a restart.
  await page.waitForTimeout(400);
  await page.goto(`/?db=${db}`);
  await expect(page.getByRole('tab', { name: /Calendar/ })).toBeVisible();

  // Reset brings the defaults back.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Reset settings' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /OK|Confirm|Reset/ }).last().click();
  await expect(page.getByText('Settings reset.')).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'Week starts on' }).getByRole('radio', { name: 'Monday' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('html')).toHaveCSS('font-size', '16px');
});

test('pages written by AI clients through MCP appear with their agent and repositories in the graph', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    // Loaded from the Vite dev server inside the page, not resolved by TypeScript.
    const serverModule = '/src/mcp/server.ts';
    const { handleMcp } = (await import(/* @vite-ignore */ serverModule)) as typeof import('../../src/mcp/server');
    const ctx = { repos: state.repos, workspaceId: state.workspaceId, client: 'Codex', approve: async () => true, notify: () => {} };
    for (const title of ['Agent note A', 'Agent note B'])
      await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_page', arguments: { title, markdown: 'See https://github.com/rojo-rbx/rojo' } } }, ctx);
    await state.repos.db.flushNow();
  });
  await page.reload();
  await page.getByRole('button', { name: 'Knowledge Graph' }).click();
  await expect(page.getByRole('button', { name: 'AI agents' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Repositories' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Find a node…').fill('Codex');
  await page.getByLabel('Find a node…').press('Enter');
  const panel = page.locator('aside');
  await expect(panel.getByText('🤖 Codex')).toBeVisible();
  await expect(panel.getByText('2 connections')).toBeVisible();
  await expect(panel.getByRole('button', { name: /wrote · Agent note A/ })).toBeVisible();
  await panel.getByRole('button', { name: /Agent note A/ }).click();
  await expect(panel.getByRole('button', { name: /mentions · rojo-rbx\/rojo/ })).toBeVisible();
});

test('the graph follows agent writes live, lists the activity of an agent and switches to 3D', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const write = (title: string) =>
    page.evaluate(async (t) => {
      const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
      const serverModule = '/src/mcp/server.ts';
      const { handleMcp } = (await import(/* @vite-ignore */ serverModule)) as typeof import('../../src/mcp/server');
      const ctx = { repos: state.repos, workspaceId: state.workspaceId, client: 'Claude Code', approve: async () => true, notify: () => state.bump() };
      await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_page', arguments: { title: t, markdown: 'x' } } }, ctx);
    }, title);
  await write('First shared note');
  await page.getByRole('button', { name: 'Knowledge Graph' }).click();
  await page.getByLabel('Find a node…').fill('Claude Code');
  await page.getByLabel('Find a node…').press('Enter');
  const feed = page.getByRole('list', { name: 'Recent activity' });
  await expect(feed.getByText('First shared note')).toBeVisible();
  // A second agent write while the graph is open appears without a reload.
  await write('Second shared note');
  await expect(feed.getByText('Second shared note')).toBeVisible();
  await expect(feed.getByRole('listitem')).toHaveCount(2);

  await page.getByRole('button', { name: '3D view' }).click();
  await expect(page.getByRole('button', { name: '3D view' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('graph-3d').locator('canvas')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('aside').getByText('🤖 Claude Code')).toBeVisible();
  await page.getByRole('button', { name: '3D view' }).click();
  await expect(page.getByRole('img', { name: 'Knowledge Graph' })).toBeVisible();
});

function callMcpWithApproval(page: Page, name: string, args: Record<string, unknown>, client = 'Claude') {
  return page.evaluate(
    async ({ toolName, toolArgs, clientName }) => {
      const serverModule = '/src/mcp/server.ts';
      // Use the app's module URL so a Vite reload does not create a second approval queue.
      const hostModule = performance.getEntriesByType('resource').map(({ name }) => new URL(name)).reverse()
        .find((url) => url.pathname === '/src/mcp/host.ts')?.href ?? '/src/mcp/host.ts';
      const { handleMcp } = (await import(/* @vite-ignore */ serverModule)) as typeof import('../../src/mcp/server');
      const { createMcpContext, requestApproval } = (await import(/* @vite-ignore */ hostModule)) as typeof import('../../src/mcp/host');
      const ctx = { ...createMcpContext(clientName), approve: requestApproval };
      const res = await handleMcp(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: toolArgs } },
        ctx,
      );
      const r = res!.result as { content: { text: string }[]; isError?: boolean };
      return { isError: !!r.isError, text: r.content[0].text };
    },
    { toolName: name, toolArgs: args, clientName: client },
  );
}

test('MCP page batch has one approval, preserves the open editor and can be undone from grouped activity', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const { pageId, parentId } = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const note = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Batch original' });
    const parent = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Batch folder' });
    await state.repos.pages.addTag(note.id, 'Original tag', 'blue');
    state.bump();
    return { pageId: note.id, parentId: parent.id };
  });
  await page.getByRole('treeitem', { name: /Batch original/ }).click();
  await editor(page).fill('Draft typed immediately before the batch');
  const pending = callMcpWithApproval(page, 'batch_update_pages', { changes: [
    { page_id: pageId, title: 'Batch renamed', parent_id: parentId, add_tags: ['New tag'], remove_tags: ['Original tag'] },
    { page_id: parentId, add_tags: ['New tag'] },
  ] });
  const approval = page.getByRole('dialog');
  await expect(approval.getByLabel('Proposed text')).toContainText('2 pages: 1 renamed, 1 moved, 2 with tag changes.');
  await expect(approval.getByLabel('Proposed text')).toContainText('Batch original → Batch renamed');
  await expect(approval.getByLabel('Proposed text')).toContainText('Original tag → New tag');
  await approval.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await pending).isError).toBe(false);
  await expect(approval).toHaveCount(0);
  await expect(page.getByLabel('Page title')).toHaveValue('Batch renamed');
  await expect(editor(page)).toContainText('Draft typed immediately before the batch');
  await expect(page.getByRole('button', { name: 'Remove tag New tag', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove tag Original tag', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: /^Working:/ }).click();
  const timeline = page.getByRole('list', { name: 'Agent activity' });
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline).toContainText('2 pages');
  await timeline.getByRole('button', { name: 'Undo batch', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Fields edited since this batch will be kept.');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await timeline.getByRole('button', { name: 'Undo batch', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Undo batch', exact: true }).click();
  await expect(page.getByText('Restored 2 pages. Skipped 0 fields or pages.').first()).toBeVisible();
  await expect(timeline).toContainText('Batch undone');
  await expect(timeline.getByRole('button', { name: 'Undo batch', exact: true })).toHaveCount(0);
  await page.getByRole('treeitem', { name: /Batch original/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Batch original');
  await expect(editor(page)).toContainText('Draft typed immediately before the batch');
  await expect(page.getByRole('button', { name: 'Remove tag Original tag', exact: true })).toBeVisible();
});

test('MCP approved Markdown keeps private text out of reads and search', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const created = await callMcpWithApproval(page, 'create_page', { title: 'Privacy test page' });
  expect(created.isError).toBe(false);
  const id = JSON.parse(created.text).id;
  const hidden = 'fixture' + Math.random().toString(36).slice(2);
  const pending = callMcpWithApproval(page, 'update_page', {
    page_id: id,
    markdown: `# Public orchard\n\n<private>\n\n**${hidden}**\n\n</private>\n\nPublic footer`,
  });
  const dialog = page.getByRole('dialog');
  const proposed = dialog.getByLabel('Proposed text');
  await expect(proposed).toContainText('Public orchard');
  await expect(proposed).not.toContainText(hidden);
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await pending).isError).toBe(false);

  const read = await callMcpWithApproval(page, 'read_page', { page_id: id });
  expect(JSON.parse(read.text).markdown).toContain('Public footer');
  expect(read.text).not.toContain(hidden);
  const search = await callMcpWithApproval(page, 'search_notes', { query: hidden });
  expect(JSON.parse(search.text)).toEqual([]);
});

test('MCP trash requires fresh approval when a child is added', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const rootId = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    return (await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Reviewed parent' })).id;
  });
  const dialog = page.getByRole('dialog');
  const pending = callMcpWithApproval(page, 'trash_page', { page_id: rootId });
  await expect(dialog.getByLabel('Proposed text')).toContainText('0 sub-pages');
  await page.evaluate(async (parentId) => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    await state.repos.pages.create({ workspaceId: state.workspaceId, parentId, title: 'New child' });
  }, rootId);
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  expect(await pending).toMatchObject({ isError: true, text: expect.stringContaining('fresh approval') });

  const retry = callMcpWithApproval(page, 'trash_page', { page_id: rootId });
  await expect(dialog.getByLabel('Proposed text')).toContainText('1 sub-page');
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  expect(await retry).toMatchObject({ isError: false });
});

test('MCP tag approvals refresh open pages and record filterable activity', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const id = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const target = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Tagged note' });
    const reference = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Reference' });
    await state.repos.pages.addTag(target.id, 'Old');
    await state.repos.pages.addTag(reference.id, 'İŞ', 'blue');
    state.bump();
    return target.id;
  });
  await page.getByRole('treeitem', { name: /Tagged note/ }).click();
  await expect(page.getByRole('button', { name: 'Remove tag Old', exact: true })).toBeVisible();
  const dialog = page.getByRole('dialog');
  const args = { page_id: id, add: ['iş', 'Research'], remove: ['old'] };
  const declined = callMcpWithApproval(page, 'set_page_tags', args);
  await expect(dialog.getByLabel('Proposed text')).toHaveText('Added tags: İŞ, Research\nRemoved tags: Old\nNewly created tags: Research');
  await dialog.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await declined).isError).toBe(true);
  await expect(page.getByRole('button', { name: 'Remove tag Old', exact: true })).toBeVisible();

  const approved = callMcpWithApproval(page, 'set_page_tags', args);
  await expect(dialog).toContainText('Claude asks to change tags on “Tagged note”.');
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await approved).isError).toBe(false);
  await expect(page.getByRole('button', { name: 'Remove tag Research', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove tag İŞ', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove tag Old', exact: true })).toHaveCount(0);
  const noop = await callMcpWithApproval(page, 'set_page_tags', { page_id: id, add: ['iş'] });
  expect(noop.isError).toBe(false);
  await expect(dialog).toHaveCount(0);
  const listed = await callMcpWithApproval(page, 'list_pages', { tag: 'research' });
  expect(JSON.parse(listed.text).pages).toMatchObject([{ id }]);
  const read = await callMcpWithApproval(page, 'read_page', { page_id: id });
  expect(JSON.parse(read.text).tags).toEqual(['Research', 'İŞ']);

  await page.getByRole('button', { name: /^Working:/ }).click();
  await page.getByLabel('Filter by action').selectOption('set_page_tags');
  const timeline = page.getByRole('list', { name: 'Agent activity' });
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline).toContainText('changed tags on');
  await expect(timeline).toContainText('Tagged note');
});

test('MCP page-management approvals localize previews, respect decline and apply changes', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const { folderId, draftId } = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const folder = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Folder' });
    const draft = await state.repos.pages.create({
      workspaceId: state.workspaceId,
      title: 'Draft Note',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original body text.' }] }] },
    });
    await state.repos.pages.create({ workspaceId: state.workspaceId, parentId: draft.id, title: 'Child Note' });
    state.bump();
    return { folderId: folder.id, draftId: draft.id };
  });

  await page.getByRole('treeitem', { name: /Draft Note/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Draft Note');
  await expect(editor(page)).toContainText('Original body text.');
  const dlg = page.getByRole('dialog');

  // move_page: Decline leaves Folder childless, Allow moves Draft Note under Folder.
  const moveDeclined = callMcpWithApproval(page, 'move_page', { page_id: draftId, parent_id: folderId });
  await expect(dlg).toContainText('Claude asks to move “Draft Note”. Nothing changes unless you allow it.');
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Move under “Folder”');
  await dlg.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await moveDeclined).isError).toBe(true);
  await expect(page.getByRole('treeitem', { name: /Folder/ })).not.toHaveAttribute('aria-expanded');

  const moveAllowed = callMcpWithApproval(page, 'move_page', { page_id: draftId, parent_id: folderId });
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Move under “Folder”');
  await dlg.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await moveAllowed).isError).toBe(false);
  await expect(page.getByRole('treeitem', { name: /Folder/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Folder');

  // rename_page: Decline keeps Draft Note, Allow renames in sidebar and open page.
  const renameDeclined = callMcpWithApproval(page, 'rename_page', { page_id: draftId, title: 'Renamed Note' });
  await expect(dlg).toContainText('Claude asks to rename “Draft Note”. Nothing changes unless you allow it.');
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Rename “Draft Note” to “Renamed Note”');
  await dlg.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await renameDeclined).isError).toBe(true);
  await expect(page.getByRole('treeitem', { name: /Draft Note/ })).toBeVisible();
  await expect(page.getByLabel('Page title')).toHaveValue('Draft Note');

  const renameAllowed = callMcpWithApproval(page, 'rename_page', { page_id: draftId, title: 'Renamed Note' });
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Rename “Draft Note” to “Renamed Note”');
  await dlg.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await renameAllowed).isError).toBe(false);
  await expect(page.getByRole('treeitem', { name: /Renamed Note/ })).toBeVisible();
  await expect(page.getByLabel('Page title')).toHaveValue('Renamed Note');

  // update_page with a title change discloses the rename in both dialog copy and preview.
  const updateDeclined = callMcpWithApproval(page, 'update_page', {
    page_id: draftId,
    markdown: 'Approved replacement body.',
    title: 'Replaced Note',
  });
  await expect(dlg).toContainText('Claude asks to REPLACE the entire content of “Renamed Note” and rename it to “Replaced Note”. Nothing changes unless you allow it.');
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Title: Renamed Note -> Replaced Note\n\nApproved replacement body.');
  await dlg.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await updateDeclined).isError).toBe(true);
  await expect(editor(page)).toContainText('Original body text.');
  await expect(page.getByLabel('Page title')).toHaveValue('Renamed Note');

  const updateAllowed = callMcpWithApproval(page, 'update_page', {
    page_id: draftId,
    markdown: 'Approved replacement body.',
    title: 'Replaced Note',
  });
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Title: Renamed Note -> Replaced Note\n\nApproved replacement body.');
  await dlg.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await updateAllowed).isError).toBe(false);
  await expect(page.getByLabel('Page title')).toHaveValue('Replaced Note');
  await expect(page.getByRole('treeitem', { name: /Replaced Note/ })).toBeVisible();
  await expect(editor(page)).toContainText('Approved replacement body.');
  await expect(editor(page)).not.toContainText('Original body text.');

  // trash_page: verify English preview, then switch UI to Turkish to check localized preview, Decline and Allow.
  const trashEnDeclined = callMcpWithApproval(page, 'trash_page', { page_id: draftId });
  await expect(dlg).toContainText('Claude asks to move “Replaced Note” to the trash (you can restore it later). Nothing changes unless you allow it.');
  await expect(dlg.getByLabel('Proposed text')).toHaveText('Move “Replaced Note” and 1 sub-page to the trash.');
  await dlg.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await trashEnDeclined).isError).toBe(true);
  await expect(page.getByRole('treeitem', { name: /Replaced Note/ })).toBeVisible();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Language', exact: true }).click();
  await page.getByLabel('Language').selectOption('tr');
  await expect(page.getByRole('heading', { name: 'Ayarlar', exact: true })).toBeVisible();

  const trashTrDeclined = callMcpWithApproval(page, 'trash_page', { page_id: draftId });
  await expect(dlg).toContainText('Claude, “Replaced Note” sayfasını çöpe taşımak istiyor (daha sonra geri yükleyebilirsin). İzin vermedikçe hiçbir şey değişmez.');
  await expect(dlg.getByLabel('Önerilen metin')).toHaveText('“Replaced Note” sayfasını ve 1 alt sayfayı çöpe taşı.');
  await dlg.getByRole('button', { name: 'Reddet', exact: true }).click();
  expect((await trashTrDeclined).isError).toBe(true);
  await expect(page.getByRole('treeitem', { name: /Replaced Note/ })).toBeVisible();

  const trashTrAllowed = callMcpWithApproval(page, 'trash_page', { page_id: draftId });
  await expect(dlg.getByLabel('Önerilen metin')).toHaveText('“Replaced Note” sayfasını ve 1 alt sayfayı çöpe taşı.');
  await dlg.getByRole('button', { name: 'İzin ver', exact: true }).click();
  expect((await trashTrAllowed).isError).toBe(false);
  await expect(page.getByRole('treeitem', { name: /Replaced Note/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Çöp kutusu', exact: true }).click();
  await expect(page.locator('main').getByRole('button', { name: /Replaced Note/ })).toBeVisible();
});

test('MCP update_page refreshes an open editor and typing afterwards does not restore old text', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Live Page');
  await editor(page).click();
  await page.keyboard.type('Old stale draft.');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  // Open a second page and keep Live Page open in the split pane.
  await newPage(page, 'Side Page');
  await editor(page).click();
  await page.keyboard.type('Side note.');
  const tabs = page.getByRole('navigation', { name: 'Open pages' });
  await tabs.getByRole('button', { name: 'Live Page', exact: true }).locator('..').getByRole('button', { name: 'Toggle side-by-side view' }).click();
  await expect(page.getByLabel('Page content')).toHaveCount(2);
  const splitEditor = page.getByLabel('Page content').nth(1);
  await expect(splitEditor).toContainText('Old stale draft.');

  const liveId = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    const list = await state.repos.pages.listTree(state.workspaceId);
    return list.find((p) => p.title === 'Live Page')!.id;
  });

  // Type an unsaved change right before MCP update_page so a delayed autosave is pending.
  await splitEditor.click();
  await page.keyboard.type(' Unsaved tail.');

  const updatePromise = callMcpWithApproval(page, 'update_page', {
    page_id: liveId,
    markdown: 'Brand new approved text.',
  });
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('REPLACE');
  await dlg.getByRole('button', { name: 'Allow', exact: true }).click();
  expect((await updatePromise).isError).toBe(false);

  await expect(splitEditor).toContainText('Brand new approved text.');
  await expect(splitEditor).not.toContainText('Old stale draft.');
  await expect(splitEditor).not.toContainText('Unsaved tail.');

  // Typing afterwards must persist the replaced text plus the new edit without bringing old text back.
  await splitEditor.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Follow-up edit.');
  await expect(splitEditor).toContainText('Follow-up edit.');
  await page.waitForTimeout(650);
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = '/src/app/pendingWrites.ts';
    const pending = await import(/* @vite-ignore */ modulePath);
    await pending.flushAllWrites();
  });

  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Live Page/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Live Page');
  await expect(editor(page)).toContainText('Brand new approved text.');
  await expect(editor(page)).toContainText('Follow-up edit.');
  await expect(editor(page)).not.toContainText('Old stale draft.');
  await expect(editor(page)).not.toContainText('Unsaved tail.');
});

test('rebuild search index in Settings -> Storage restores search and shows a summary toast', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Index recovery note');
  await editor(page).click();
  await page.keyboard.type('Obsidian basalt needle for rebuild verification.');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();

  // Flush delayed editor/title saves, then clear search_index directly to simulate a stale index.
  await page.evaluate(async () => {
    const modulePath = '/src/app/pendingWrites.ts';
    const pending = await import(/* @vite-ignore */ modulePath);
    await pending.flushAllWrites();
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    await state.repos.db.run('DELETE FROM search_index WHERE workspace_id = ?', [state.workspaceId]);
    await state.repos.db.flushNow();
  });

  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search pages, notes, documents, tasks…').fill('basalt');
  await expect(page.getByText('No results for "basalt"')).toBeVisible();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();
  await page.getByRole('button', { name: 'Rebuild search index', exact: true }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Search index rebuilt: 1 page, 0 rows, 0 tasks, 0 notebooks, 0 chunks.' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByLabel('Search pages, notes, documents, tasks…').fill('basalt');
  await expect(page.getByRole('listbox')).toContainText('Index recovery note');
});

test('Settings -> Storage scans duplicate pages, redirects links and moves extra copies to trash', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  const ids = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const { repos, workspaceId } = state;
    const folder = await repos.pages.create({ workspaceId, title: 'Archive' });
    const oldest = await repos.pages.create({ workspaceId, parentId: folder.id, title: 'Field Protocol' });
    const extra = await repos.pages.create({ workspaceId, title: 'Field Protocol' });
    const extraChild = await repos.pages.create({ workspaceId, parentId: extra.id, title: 'Extra Sub-note' });

    await repos.db.run('UPDATE pages SET created_at = ? WHERE id = ?', [1_700_000_000_000, oldest.id]);
    await repos.db.run('UPDATE pages SET created_at = ? WHERE id = ?', [1_700_000_100_000, extra.id]);

    await repos.pages.saveContent(oldest.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Standardised field sampling procedure for coastal marshes.' }] }],
    });
    await repos.pages.saveContent(extra.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Standardised field sampling   procedure for coastal marshes.' }] }],
    });
    await repos.pages.saveContent(extraChild.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nested note under extra copy.' }] }],
    });

    const hub = await repos.pages.create({ workspaceId, title: 'Research Index' });
    await repos.pages.saveContent(hub.id, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'text', text: 'Field Protocol', marks: [{ type: 'link', attrs: { href: `noesis://page/${extra.id}` } }] },
          ],
        },
      ],
    });
    await repos.db.flushNow();
    state.bump();
    return { oldestId: oldest.id, extraId: extra.id, extraChildId: extraChild.id, hubId: hub.id };
  });

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();
  await expect(page.getByLabel('Skip duplicate pages already in this workspace')).toBeChecked();

  await page.getByRole('button', { name: 'Scan', exact: true }).click();
  const list = page.getByRole('list', { name: 'Duplicate pages' });
  await expect(list).toBeVisible();
  await expect(list).toContainText('Field Protocol');
  await expect(list).toContainText('2 copies');
  await expect(list).toContainText('Archive');
  await expect(list).toContainText('Workspace root');
  await expect(list).toContainText('Keep (oldest)');

  await list.getByRole('button', { name: 'Move extra copies to trash', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Field Protocol');
  await expect(dialog).toContainText('Research Index');
  await dialog.getByRole('button', { name: 'Move extra copies to trash', exact: true }).click();

  await expect(
    page.getByRole('status').filter({ hasText: 'Moved 1 extra copy to the trash and redirected links in 1 page.' }),
  ).toBeVisible();
  await expect(page.getByText('No duplicate pages found.', { exact: true })).toBeVisible();

  const stateAfter = await page.evaluate(async ({ oldestId, extraId, extraChildId, hubId }) => {
    const { repos } = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const oldest = await repos.pages.get(oldestId);
    const extra = await repos.pages.get(extraId);
    const extraChild = await repos.pages.get(extraChildId);
    const hub = await repos.pages.get(hubId);
    const backlinks = await repos.pages.backlinks(oldestId);
    return {
      oldestDeleted: oldest?.deleted_at ?? null,
      extraDeleted: extra?.deleted_at !== null,
      extraChildDeleted: extraChild?.deleted_at !== null,
      hubLinksOldest: hub?.content_json?.includes(`noesis://page/${oldestId}`) ?? false,
      hubLinksExtra: hub?.content_json?.includes(`noesis://page/${extraId}`) ?? false,
      backlinkIds: backlinks.map((b) => b.id),
    };
  }, ids);

  expect(stateAfter).toEqual({
    oldestDeleted: null,
    extraDeleted: true,
    extraChildDeleted: true,
    hubLinksOldest: true,
    hubLinksExtra: false,
    backlinkIds: [ids.hubId],
  });

  // Trashed copy is restorable from Trash.
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('main').getByText('Field Protocol')).toBeVisible();
});

test('Settings -> Storage checks link health, lists broken links and orphans, and opens the source page', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  const ids = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const { repos, workspaceId } = state;
    const target = await repos.pages.create({ workspaceId, title: 'Trashed Reference' });
    const source = await repos.pages.create({ workspaceId, title: 'Research Overview' });
    await repos.pages.saveContent(source.id, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'text', text: 'Trashed Reference', marks: [{ type: 'link', attrs: { href: `noesis://page/${target.id}` } }] },
          ],
        },
      ],
    });
    await repos.pages.trash(target.id);

    const parent = await repos.pages.create({ workspaceId, title: 'Trashed Folder' });
    const orphan = await repos.pages.create({ workspaceId, parentId: parent.id, title: 'Stranded Note' });
    await repos.db.run('UPDATE pages SET deleted_at = ? WHERE id = ?', [Date.now(), parent.id]);

    await repos.db.flushNow();
    state.bump();
    return { sourceId: source.id, targetId: target.id, parentId: parent.id, orphanId: orphan.id };
  });

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();
  await page.getByRole('button', { name: 'Check', exact: true }).click();

  await expect(page.getByText('Found 1 broken link and 1 orphan page.', { exact: true })).toBeVisible();

  const brokenList = page.getByRole('list', { name: 'Broken links' });
  await expect(brokenList).toBeVisible();
  await expect(brokenList).toContainText('Research Overview');
  await expect(brokenList).toContainText('Trashed Reference');
  await expect(brokenList).toContainText('In trash');

  const orphanList = page.getByRole('list', { name: 'Orphan pages' });
  await expect(orphanList).toBeVisible();
  await expect(orphanList).toContainText('Stranded Note');
  await expect(orphanList).toContainText('Trashed Folder');
  await expect(orphanList).toContainText('In trash');

  // Clicking a broken-link entry opens its source page.
  await brokenList.getByRole('button', { name: 'Research Overview', exact: true }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Research Overview');

  // Restoring the trashed target and parent resolves all link-health issues.
  await page.evaluate(async ({ targetId, parentId }) => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; bump(): void } } }).__noesis.getState();
    await state.repos.pages.restore(targetId);
    await state.repos.db.run('UPDATE pages SET deleted_at = NULL WHERE id = ?', [parentId]);
    await state.repos.db.flushNow();
    state.bump();
  }, ids);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.getByText('No broken links or orphan pages found.', { exact: true })).toBeVisible();
});

test('agent activity indicator appears on MCP writes and opens the filterable live activity timeline', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  const mcpCall = (client: string, name: string, args: Record<string, unknown>) =>
    page.evaluate(
      async ({ client, name, args }) => {
        const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
        const serverModule = '/src/mcp/server.ts';
        const hostModule = '/src/mcp/host.ts';
        const { handleMcp } = (await import(/* @vite-ignore */ serverModule)) as typeof import('../../src/mcp/server');
        const { notifyAgentWrite } = (await import(/* @vite-ignore */ hostModule)) as typeof import('../../src/mcp/host');
        const res = await handleMcp(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          {
            repos: state.repos,
            workspaceId: state.workspaceId,
            client,
            approve: async () => true,
            notify: (m) => notifyAgentWrite(client, m),
          },
        );
        const r = res!.result as { content: { text: string }[] };
        return JSON.parse(r.content[0].text) as Record<string, unknown>;
      },
      { client, name, args },
    );

  // No indicator before any agent activity.
  await expect(page.getByRole('button', { name: /^Working:/ })).toHaveCount(0);

  // First MCP write makes the top-bar indicator appear immediately.
  const first = await mcpCall('Codex', 'create_page', { title: 'Agent Research Note', markdown: 'Initial findings.' });
  await expect(page.getByRole('button', { name: /Working:.*Codex/ })).toBeVisible();

  // Second agent writes appear in the indicator once the throttle interval elapses.
  await mcpCall('Claude Code', 'append_to_page', { page_id: first.id as string, markdown: 'Additional evidence.' });
  await mcpCall('Claude Code', 'create_page', { title: 'Claude Summary', markdown: 'Concise summary.' });
  await expect(page.getByRole('button', { name: /Working:.*Claude Code/ })).toBeVisible({ timeout: 10_000 });

  // Clicking the indicator opens the Activity panel in the Knowledge Graph.
  await page.getByRole('button', { name: /^Working:/ }).click();
  const timeline = page.getByRole('list', { name: 'Agent activity' });
  await expect(timeline).toBeVisible();
  await expect(timeline.getByRole('listitem')).toHaveCount(3);
  await expect(timeline).toContainText('Agent Research Note');
  await expect(timeline).toContainText('Claude Summary');

  // An MCP write while the Activity panel is open updates the timeline live.
  await mcpCall('Codex', 'rename_page', { page_id: first.id as string, title: 'Renamed Research Note' });
  await expect(timeline.getByRole('listitem')).toHaveCount(4);
  await expect(timeline.getByRole('listitem').first()).toContainText('Codex');
  await expect(timeline.getByRole('listitem').first()).toContainText('renamed');
  await expect(timeline.getByRole('listitem').first()).toContainText('Renamed Research Note');

  // Filtering by agent narrows the timeline.
  await page.getByLabel('Filter by agent').selectOption('Codex');
  await expect(timeline.getByRole('listitem')).toHaveCount(2);
  await expect(timeline).not.toContainText('Claude Summary');

  // Combining the action filter narrows it further.
  await page.getByLabel('Filter by action').selectOption('rename_page');
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline.getByRole('listitem').first()).toContainText('Renamed Research Note');

  // Clearing filters shows all entries again, and clicking an entry opens its page.
  await page.getByLabel('Filter by agent').selectOption('');
  await page.getByLabel('Filter by action').selectOption('');
  await expect(timeline.getByRole('listitem')).toHaveCount(4);
  await timeline.getByRole('button', { name: /Claude Summary/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Claude Summary');
});

test('sidebar context menu merges a page into a chosen target, redirects links, moves sub-pages and trashes the source', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  const ids = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const { repos, workspaceId } = state;

    const target = await repos.pages.create({ workspaceId, title: 'Coastal Ecology' });
    await repos.pages.saveContent(target.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Overview of coastal ecosystems.' }] }],
    });

    const source = await repos.pages.create({ workspaceId, title: 'Tidal Notes' });
    await repos.pages.saveContent(source.id, {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Tidal Notes' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Estuary Patterns' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Neap and spring tide measurements.' }] },
      ],
    });

    const child = await repos.pages.create({ workspaceId, parentId: source.id, title: 'Field Measurements' });
    await repos.pages.saveContent(child.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Salinity readings at low tide.' }] }],
    });

    const indexPage = await repos.pages.create({ workspaceId, title: 'Research Index' });
    await repos.pages.saveContent(indexPage.id, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'See ' },
            { type: 'text', text: 'Tidal Notes', marks: [{ type: 'link', attrs: { href: `noesis://page/${source.id}` } }] },
          ],
        },
      ],
    });

    await repos.db.flushNow();
    state.bump();
    return { targetId: target.id, sourceId: source.id, childId: child.id, indexId: indexPage.id };
  });

  // Open the source page first, then trigger "Merge into…" from its sidebar context menu.
  const sourceItem = page.getByRole('treeitem', { name: /Tidal Notes/ });
  await sourceItem.click();
  await expect(page.getByLabel('Page title')).toHaveValue('Tidal Notes');

  await sourceItem.hover();
  await sourceItem.getByRole('button', { name: 'Page actions' }).click();
  await page.getByRole('menuitem', { name: 'Merge into…', exact: true }).click();

  // Target picker opens, excludes the source and its own sub-page, and filters by query.
  const picker = page.getByRole('dialog');
  await expect(picker).toBeVisible();
  await expect(picker).toContainText('Merge “Tidal Notes” into…');
  await expect(picker.getByRole('button', { name: /Tidal Notes/ })).toHaveCount(0);
  await expect(picker.getByRole('button', { name: /Field Measurements/ })).toHaveCount(0);
  await picker.getByLabel('Filter pages…').fill('Coastal');
  await picker.getByRole('button', { name: /Coastal Ecology/ }).click();

  // Confirmation dialog opens; confirm the merge.
  const confirm = page.getByRole('dialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Merge “Tidal Notes” into “Coastal Ecology”');
  await confirm.getByRole('button', { name: 'Merge', exact: true }).click();

  await expect(
    page.getByRole('status').filter({ hasText: 'Merged “Tidal Notes” into “Coastal Ecology” and redirected links in 1 page.' }),
  ).toBeVisible();

  // Navigates to the target page with merged content, demoted heading, moved sub-page and redirected backlink.
  await expect(page.getByLabel('Page title')).toHaveValue('Coastal Ecology');
  const ed = editor(page);
  await expect(ed).toContainText('Overview of coastal ecosystems.');
  await expect(ed.locator('h2')).toHaveText('Tidal Notes');
  await expect(ed.locator('h3')).toHaveText('Estuary Patterns');
  await expect(ed).toContainText('Neap and spring tide measurements.');
  await expect(page.getByRole('main')).toContainText('Field Measurements');
  await expect(page.getByRole('main')).toContainText('Research Index');

  // Source is removed from the sidebar tree and restorable from Trash.
  await expect(page.getByRole('treeitem', { name: /Tidal Notes/ })).toHaveCount(0);

  const after = await page.evaluate(async ({ targetId, sourceId, childId, indexId }) => {
    const { repos } = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const source = await repos.pages.get(sourceId);
    const child = await repos.pages.get(childId);
    const index = await repos.pages.get(indexId);
    const backlinks = await repos.pages.backlinks(targetId);
    return {
      sourceDeleted: source?.deleted_at !== null,
      childParentId: child?.parent_id ?? null,
      indexPointsToTarget: index?.content_json?.includes(`noesis://page/${targetId}`) ?? false,
      indexPointsToSource: index?.content_json?.includes(`noesis://page/${sourceId}`) ?? false,
      backlinkIds: backlinks.map((b) => b.id),
    };
  }, ids);

  expect(after).toEqual({
    sourceDeleted: true,
    childParentId: ids.targetId,
    indexPointsToTarget: true,
    indexPointsToSource: false,
    backlinkIds: [ids.indexId],
  });

  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('main').getByText('Tidal Notes')).toBeVisible();
});

test('Settings -> AI connections toggles MCP permissions and persists them across restarts', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'AI connections', exact: true }).click();

  const createSwitch = page.getByRole('switch', { name: 'Create pages, tasks and clips' });
  const modifySwitch = page.getByRole('switch', { name: 'Modify existing pages' });
  const trashSwitch = page.getByRole('switch', { name: 'Move pages to trash' });

  await expect(createSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(modifySwitch).toHaveAttribute('aria-checked', 'true');
  await expect(trashSwitch).toHaveAttribute('aria-checked', 'true');

  // Turn off modifying and trashing while keeping create enabled.
  await modifySwitch.click();
  await trashSwitch.click();
  await expect(createSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(modifySwitch).toHaveAttribute('aria-checked', 'false');
  await expect(trashSwitch).toHaveAttribute('aria-checked', 'false');

  // Tool list in Settings reflects disabled groups immediately without hiding them.
  await page.getByText('What assistants can do', { exact: true }).click();
  const trashItem = page.locator('details li').filter({ has: page.locator('code', { hasText: /^trash_page$/ }) });
  await expect(trashItem).toContainText('Disabled in Noesis settings (Settings -> AI connections)');
  const createItem = page.locator('details li').filter({ has: page.locator('code', { hasText: /^create_page$/ }) });
  await expect(createItem).not.toContainText('Disabled in Noesis settings');

  // Wait until persisted in SQLite and flushed to IndexedDB before reloading.
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ mcpPermissions?: { create: boolean; modify: boolean; trash: boolean } }>('prefs', {});
    await state.repos.db.flushNow();
    return saved.mcpPermissions;
  })).toEqual({ create: true, modify: false, trash: false });

  // Reload and confirm the saved permission state survives a restart.
  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'AI connections', exact: true }).click();

  await expect(page.getByRole('switch', { name: 'Create pages, tasks and clips' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('switch', { name: 'Modify existing pages' })).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('switch', { name: 'Move pages to trash' })).toHaveAttribute('aria-checked', 'false');
});

test('Settings -> AI connections approval level is a radio group that persists and mirrors the legacy flag', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'AI connections', exact: true }).click();

  const group = page.getByRole('radiogroup', { name: /Approval for assistants/ });
  await expect(group.getByRole('radio', { name: /Ask for every change/ })).toBeChecked();
  await group.getByRole('radio', { name: /Ask only for risky changes/ }).check();
  await expect(group.getByRole('radio', { name: /Ask only for risky changes/ })).toBeChecked();

  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ mcpApproval?: string; mcpAutoApprove?: boolean }>('prefs', {});
    await state.repos.db.flushNow();
    return saved;
  })).toMatchObject({ mcpApproval: 'risky', mcpAutoApprove: false });

  await group.getByRole('radio', { name: /Never ask/ }).check();
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ mcpApproval?: string; mcpAutoApprove?: boolean }>('prefs', {});
    await state.repos.db.flushNow();
    return saved;
  })).toMatchObject({ mcpApproval: 'none', mcpAutoApprove: true });

  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'AI connections', exact: true }).click();
  await expect(page.getByRole('radio', { name: /Never ask/ })).toBeChecked();
});

test('Settings -> Storage toggles "Take a backup before AI changes" and persists across restarts', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();

  const snapshotSwitch = page.getByRole('switch', { name: 'Take a backup before AI changes' });
  await expect(snapshotSwitch).toBeVisible();
  await expect(snapshotSwitch).toHaveAttribute('aria-checked', 'true');

  // Turn off the safety snapshot switch and wait for persistence in SQLite/IndexedDB.
  await snapshotSwitch.click();
  await expect(snapshotSwitch).toHaveAttribute('aria-checked', 'false');
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ backupBeforeAi?: boolean }>('prefs', {});
    await state.repos.db.flushNow();
    return saved.backupBeforeAi;
  })).toBe(false);

  // Reload and verify the off state survived a restart.
  await page.goto(`/?db=${db}`);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Storage & backups', exact: true }).click();

  const afterReload = page.getByRole('switch', { name: 'Take a backup before AI changes' });
  await expect(afterReload).toHaveAttribute('aria-checked', 'false');

  // Toggle back on and verify persistence.
  await afterReload.click();
  await expect(afterReload).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos } } }).__noesis.getState();
    const saved = await state.repos.settings.get<{ backupBeforeAi?: boolean }>('prefs', {});
    await state.repos.db.flushNow();
    return saved.backupBeforeAi;
  })).toBe(true);
});

test('tag suggestions come from similar tagged pages, offline, and are added only when picked', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const flush = () =>
    page.evaluate(async () => {
      const modulePath = '/src/app/pendingWrites.ts';
      const pending = await import(/* @vite-ignore */ modulePath);
      await pending.flushAllWrites();
    });
  const addTag = async (name: string) => {
    await page.getByRole('button', { name: 'Add tag' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox').fill(name);
    await dialog.getByRole('button', { name: 'OK' }).click();
    await expect(page.getByText(`#${name}`, { exact: true })).toBeVisible();
  };

  await newPage(page, 'Sourdough bread');
  await editor(page).fill('Flour, water, salt and a slow overnight proof in the oven.');
  await flush();
  await addTag('cooking');
  await newPage(page, 'Lisbon trip');
  await editor(page).fill('Trams, viewpoints and a ferry across the river.');
  await flush();
  await addTag('travel');

  await newPage(page, 'Focaccia');
  await editor(page).fill('Flour, water, salt and olive oil, proofed overnight and baked in a hot oven.');
  await flush();
  await page.getByRole('button', { name: 'Suggest tags' }).click();
  const suggestions = page.getByRole('group', { name: 'Suggest tags' });
  await expect(suggestions.getByRole('button', { name: 'Add tag cooking' })).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Add tag travel' })).toHaveCount(0);
  // Nothing is tagged until the suggestion is picked.
  await expect(page.getByRole('button', { name: 'Remove tag cooking' })).toHaveCount(0);

  await suggestions.getByRole('button', { name: 'Add tag cooking' }).click();
  await expect(page.getByRole('button', { name: 'Remove tag cooking' })).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Add tag cooking' })).toHaveCount(0);
});

test('link suggestions find unlinked mentions offline and replace the first occurrence with a page link', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const flush = () =>
    page.evaluate(async () => {
      const modulePath = '/src/app/pendingWrites.ts';
      const pending = await import(/* @vite-ignore */ modulePath);
      await pending.flushAllWrites();
    });

  await newPage(page, 'İstanbul');
  await editor(page).fill('Notes about the city.');
  await flush();

  await newPage(page, 'Lisbon');
  await newPage(page, 'private');
  await newPage(page, 'Project Atlas');

  await newPage(page, 'Travel plan');
  const pasteNote = async () => {
    await editor(page).fill('');
    await editor(page).evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/html',
        '<p>Start in <strong>I</strong>\u0307stanbul and visit istanbul museums next week.</p>' +
        '<pre><code>Lisbon</code></pre>' +
        '<p><a href="https://example.com/atlas">Project Atlas</a></p>' +
        '<p>&lt;private&gt; confidential text &lt;/private&gt; private</p>');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
  };
  await pasteNote();
  await expect(editor(page).locator('pre')).toHaveText('Lisbon');

  const suggestions = page.getByRole('region', { name: 'Link suggestions' });
  await suggestions.getByRole('button', { name: 'Link suggestions' }).click();
  await expect(suggestions.getByText('İstanbul')).toBeVisible();
  await expect(suggestions.getByText('2 mentions')).toBeVisible();
  await expect(suggestions.getByText('Lisbon')).toHaveCount(0);
  await expect(suggestions.getByText('Project Atlas')).toHaveCount(0);

  const privateLink = suggestions.getByRole('button', { name: 'Link private', exact: true });
  await expect(privateLink.locator('..')).toContainText('1 mention');
  await privateLink.click();
  const mention = editor(page).locator('[data-type="page-mention"]');
  await expect(mention).toHaveText('private');
  await expect(editor(page)).toContainText('<private> confidential text </private>');

  await editor(page).fill('Keep this selection intact.');
  await editor(page).press('Control+a');
  await flush();
  await suggestions.getByRole('button', { name: 'Link İstanbul' }).click();
  await expect(editor(page)).toHaveText('Keep this selection intact.');
  await expect(suggestions.getByText('No unlinked mentions found.')).toBeVisible();

  await pasteNote();
  await suggestions.getByRole('button', { name: 'Refresh suggestions' }).click();
  await suggestions.getByRole('button', { name: 'Link İstanbul' }).click();
  await expect(mention).toHaveCount(1);
  await expect(mention).toContainText('İstanbul');
  await expect(editor(page).locator('p').first()).toHaveText('Start in İstanbul and visit istanbul museums next week.');
  await expect(suggestions.getByRole('button', { name: 'Link İstanbul' })).toHaveCount(0);

  await flush();
  await page.getByRole('treeitem', { name: /İstanbul/ }).click();
  const backlinksHeading = page.getByRole('heading', { name: 'Backlinks · 1' });
  await expect(backlinksHeading).toBeVisible();
  await expect(backlinksHeading.locator('..').getByRole('button', { name: /Travel plan/ })).toBeVisible();
});

test('AI title suggestion appears only when configured and updates the title only on Use', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  await page.getByRole('button', { name: 'New page' }).first().click();
  const initialTitle = page.getByLabel('Page title');
  await expect(initialTitle).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Suggest title' })).toHaveCount(0);

  await configureMockAi(page);

  await page.getByRole('button', { name: 'New page' }).first().click();
  const titleInput = page.getByLabel('Page title');
  await expect(titleInput).toHaveValue('');
  await editor(page).fill('Quarterly budget review for northern warehouses and logistics.');

  const suggestBtn = page.getByRole('button', { name: 'Suggest title' });
  await expect(suggestBtn).toBeVisible();
  await suggestBtn.click();

  const suggestion = page.getByRole('group', { name: 'Suggest title' });
  await expect(suggestion).toBeVisible({ timeout: 20_000 });
  await expect(suggestion).toContainText('Quarterly budget review for');
  // Title must remain unchanged until the user explicitly accepts the suggestion.
  await expect(titleInput).toHaveValue('');

  await suggestion.getByRole('button', { name: 'Dismiss' }).click();
  await expect(suggestion).toHaveCount(0);
  await expect(titleInput).toHaveValue('');

  await suggestBtn.click();
  await expect(suggestion).toBeVisible({ timeout: 20_000 });
  await suggestion.getByRole('button', { name: 'Use' }).click();
  await expect(titleInput).toHaveValue('Quarterly budget review for');
  await expect(suggestion).toHaveCount(0);
});

test('AI tag suggestions propose new tags when a provider is configured and add them only when picked', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  const flush = () =>
    page.evaluate(async () => {
      const modulePath = '/src/app/pendingWrites.ts';
      const pending = await import(/* @vite-ignore */ modulePath);
      await pending.flushAllWrites();
    });

  await newPage(page, 'Backyard astronomy');
  await editor(page).fill('Aligned the telescope mirrors and observed the Orion nebula.');
  await flush();

  // Without an AI provider, the suggestion group stays strictly local with no "Ask AI" button.
  await page.getByRole('button', { name: 'Suggest tags' }).click();
  const suggestions = page.getByRole('group', { name: 'Suggest tags' });
  await expect(suggestions).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Ask AI' })).toHaveCount(0);

  await configureMockAi(page);
  await page.getByRole('treeitem', { name: /Backyard astronomy/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Backyard astronomy');

  await page.getByRole('button', { name: 'Suggest tags' }).click();
  await expect(suggestions.getByRole('button', { name: 'Ask AI' })).toBeVisible();
  await suggestions.getByRole('button', { name: 'Ask AI' }).click();

  await expect(suggestions.getByRole('button', { name: 'Add tag astronomy' })).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Add tag stargazing' })).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Add tag optics' })).toBeVisible();
  // Nothing is created or added until a suggestion chip is clicked.
  await expect(page.getByRole('button', { name: 'Remove tag astronomy' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Remove tag optics' })).toHaveCount(0);

  await suggestions.getByRole('button', { name: 'Add tag astronomy' }).click();
  await expect(page.getByRole('button', { name: 'Remove tag astronomy' })).toBeVisible();
  await expect(suggestions.getByRole('button', { name: 'Add tag astronomy' })).toHaveCount(0);
  // Unclicked suggestions remain unadded.
  await expect(page.getByRole('button', { name: 'Remove tag stargazing' })).toHaveCount(0);
  await expect(suggestions.getByRole('button', { name: 'Add tag stargazing' })).toBeVisible();
});

test('Home shows due flashcards across notebooks, studies them and persists progress', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await configureMockAi(page);

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('button', { name: /Flashcards due:/ })).toHaveCount(0);

  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByLabel('Use Photosynthesis Field Notes')).toBeEnabled({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Flashcards', exact: true }).click();
  const noteDialog = page.getByRole('dialog');
  await expect(noteDialog.getByRole('tab', { name: 'Study (2 due)' })).toBeVisible({ timeout: 30_000 });
  await noteDialog.getByRole('button', { name: 'Save to notebook' }).click();
  await expect(noteDialog.getByRole('button', { name: 'Save to notebook' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  const dueCard = page.getByRole('button', { name: 'Flashcards due: 2' });
  await expect(dueCard).toBeVisible();
  await dueCard.click();

  const studyDialog = page.getByRole('dialog');
  await expect(studyDialog).toContainText('Untitled notebook');
  await expect(studyDialog).toContainText('2 due');
  await expect(studyDialog.getByRole('group', { name: 'How well did you remember?' })).toHaveCount(0);
  await studyDialog.getByRole('button', { name: 'Click to flip' }).click();
  await studyDialog.getByRole('button', { name: /^Good/ }).click();
  await expect(studyDialog).toContainText('1 due');
  await page.keyboard.press('Escape');

  await expect(page.getByRole('button', { name: 'Flashcards due: 1' })).toBeVisible();

  // The browser database flushes on a ~700 ms timer before reload.
  await page.waitForTimeout(800);
  await page.goto(`/?db=${db}`);
  await expect(page.getByRole('button', { name: 'Flashcards due: 1' })).toBeVisible();
});

test('notebook Studio and audio drafts are not saved until accepted', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: /Beekeeping research/ }).click();

  await page.getByRole('button', { name: 'Summary', exact: true }).click();
  const studioDialog = page.getByRole('dialog');
  await expect(studioDialog.getByRole('button', { name: 'Save to notebook' })).toBeVisible({ timeout: 20_000 });
  await studioDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await expect(page.getByRole('button', { name: /Summary/ })).toHaveCount(0);

  await page.getByRole('tab', { name: 'Studio', exact: true }).click();
  await page.getByRole('button', { name: 'Generate audio overview' }).click();
  const audioDialog = page.getByRole('dialog');
  await expect(audioDialog.getByRole('button', { name: 'Create audio' })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('audio')).toHaveCount(0);
  await audioDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('audio')).toHaveCount(0);
});

test('private text never reaches the AI provider', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);

  // Add a custom prompt while Settings -> AI providers is already open.
  await page.getByLabel('Prompt name').fill('Summarize briefly');
  await page.getByLabel('Instruction', { exact: true }).fill('Summarize the text in one sentence.');
  await page.getByRole('button', { name: 'Add prompt' }).click();
  await expect(page.getByRole('list', { name: 'Custom prompts' })).toContainText('Summarize the text in one sentence.');

  const mockOrigin = new URL(MOCK_URL).origin;
  const marker = `SECRET-${Date.now()}`;
  const clearRequests = async () => {
    const res = await page.request.post(`${mockOrigin}/__requests/clear`);
    expect(res.ok()).toBe(true);
  };
  const assertCleanRequests = async (expectedPublic: string) => {
    const res = await page.request.get(`${mockOrigin}/__requests`);
    expect(res.ok()).toBe(true);
    const bodies = (await res.json()) as string[];
    expect(bodies.length).toBeGreaterThan(0);
    const joined = bodies.join('\n');
    expect(joined).toContain(expectedPublic);
    expect(joined).not.toContain(marker);
    await clearRequests();
  };
  const flush = () =>
    page.evaluate(async () => {
      const modulePath = '/src/app/pendingWrites.ts';
      const pending = await import(/* @vite-ignore */ modulePath);
      await pending.flushAllWrites();
    });

  await clearRequests();

  // Create a page containing public text, a nested private span, and a partly bold private marker.
  await newPage(page, 'Cedarwood field log');
  const note = editor(page);
  await note.click();
  await note.evaluate((element, secret) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      'text/html',
      `<p>Public cedarwood botanical survey notes. &lt;private&gt;outer ${secret}-outer &lt;private&gt;inner ${secret}-inner&lt;/private&gt; tail ${secret}-tail&lt;/private&gt; &lt;pri<strong>vate&gt;</strong>${secret}-bold&lt;/private&gt; Closing public meadowland observations.</p>`,
    );
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, marker);
  await expect(note).toContainText(`${marker}-outer`);
  await expect(note).toContainText(`${marker}-bold`);
  await expect(note).toContainText('Closing public meadowland observations.');
  await flush();

  // Select the whole body and open the selection toolbar's AI menu. ProseMirror can apply a click
  // that came right after it wrote its own selection (e.g. when focus returns from a dialog) only
  // after the select-all, which collapses the selection and hides the toolbar again; so the whole
  // sequence is retried until the menu is open.
  const openAiMenu = async () => {
    const aiButton = page.getByRole('button', { name: 'AI', exact: true });
    await expect(async () => {
      await page.keyboard.press('Escape');
      await note.click();
      await note.press('Control+a');
      await aiButton.click({ timeout: 2_000 });
      await expect(page.getByRole('menuitem', { name: 'Improve writing' })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
  };

  // 1. Inline AI action on a selection covering the private spans.
  await openAiMenu();
  await page.getByRole('menuitem', { name: 'Improve writing' }).click();
  const previewDlg = page.getByRole('dialog');
  await expect(previewDlg).toContainText('Improved:', { timeout: 20_000 });
  await expect(previewDlg.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 20_000 });
  await previewDlg.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 2. Custom prompt on a selection covering the private spans.
  await openAiMenu();
  await page.getByRole('menuitem', { name: 'Summarize briefly' }).click();
  await expect(previewDlg).toContainText('Improved:', { timeout: 20_000 });
  await expect(previewDlg.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 20_000 });
  await previewDlg.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 3. AI title suggestion.
  await page.getByRole('button', { name: 'Suggest title' }).click();
  const titleSuggestion = page.getByRole('group', { name: 'Suggest title' });
  await expect(titleSuggestion).toBeVisible({ timeout: 20_000 });
  await titleSuggestion.getByRole('button', { name: 'Dismiss' }).click();
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 4. AI tag suggestion (Ask AI).
  await page.getByRole('button', { name: 'Suggest tags' }).click();
  const tagSuggestions = page.getByRole('group', { name: 'Suggest tags' });
  await expect(tagSuggestions.getByRole('button', { name: 'Ask AI' })).toBeVisible();
  await tagSuggestions.getByRole('button', { name: 'Ask AI' }).click();
  await expect(tagSuggestions.getByRole('button', { name: 'Add tag notes' })).toBeVisible({ timeout: 20_000 });
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 5. Weekly digest.
  await flush();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Weekly digest' }).click();
  await expect(previewDlg).toContainText('Improved:', { timeout: 20_000 });
  await expect(previewDlg.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 20_000 });
  await previewDlg.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 6. Ask across workspace retrieving the page.
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  const ask = page.getByRole('region', { name: 'Ask across your workspace' });
  await ask.getByLabel('Question across notebooks and pages').fill('cedarwood botanical survey');
  await ask.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(ask.getByRole('button', { name: 'Cedarwood field log' })).toBeVisible({ timeout: 20_000 });
  await assertCleanRequests('Public cedarwood botanical survey notes.');

  // 7. Pasted text source containing a private span (embedding) followed by a Studio summary.
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await page.getByRole('button', { name: 'Paste text', exact: true }).click();
  const pasteDialog = page.getByRole('dialog');
  await pasteDialog.getByPlaceholder('Title').fill('Botanical transcript');
  await pasteDialog
    .getByPlaceholder('Paste text or a transcript here')
    .fill(`Public alpine lichen observations. <private>nested ${marker}-src-outer <private>${marker}-src-inner</private></private> More public glacier findings.`);
  await pasteDialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByLabel('Use Botanical transcript')).toBeEnabled({ timeout: 20_000 });
  await assertCleanRequests('Public alpine lichen observations.');

  await page.getByRole('button', { name: 'Summary', exact: true }).click();
  const studioDialog = page.getByRole('dialog');
  await expect(studioDialog.getByRole('button', { name: 'Save to notebook' })).toBeVisible({ timeout: 20_000 });
  await studioDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await assertCleanRequests('Public alpine lichen observations.');
});

test('Make flashcards from a page saves a draft to a notebook and feeds the Home study queue', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  // Without an AI provider configured, "Make flashcards" is hidden from the page menu.
  await newPage(page, 'Offline note');
  await page.getByRole('button', { name: 'Page menu' }).click();
  await expect(page.getByRole('menuitem', { name: 'Make flashcards' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await configureMockAi(page);

  await newPage(page, 'Cell biology');
  await editor(page).fill('Mitochondria generate ATP through oxidative phosphorylation.');

  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Make flashcards' }).click();

  const draftDialog = page.getByRole('dialog');
  await expect(draftDialog.getByRole('tab', { name: 'Study (2 due)' })).toBeVisible({ timeout: 30_000 });
  await expect(draftDialog.getByLabel('Notebook')).toHaveValue('__create_default__');
  await draftDialog.getByRole('button', { name: 'Save to notebook' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Flashcards due: 2' })).toBeVisible();
});

test('accessibility: labelled dialogs, flashcard flip state, status announcements and keyboard navigation', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);

  // Custom prompts in Settings -> AI providers.
  await page.getByLabel('Prompt name').fill('Make it a haiku');
  await page.getByLabel('Instruction').fill('Rewrite as a haiku.');
  await page.getByRole('button', { name: 'Add prompt', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove prompt Make it a haiku', exact: true })).toBeVisible();

  // PageView: TitleSuggestion, TagRow suggestions and LinkSuggestions.
  const flush = () =>
    page.evaluate(async () => {
      const modulePath = '/src/app/pendingWrites.ts';
      const pending = await import(/* @vite-ignore */ modulePath);
      await pending.flushAllWrites();
    });
  await newPage(page, 'Solar System');
  await editor(page).fill('Reference page.');
  await flush();
  await newPage(page, 'Astronomy Notes');
  await editor(page).fill('Studying the Solar System planets and orbits.');
  await flush();

  await page.getByRole('button', { name: 'Suggest title', exact: true }).click();
  const titleGroup = page.getByRole('group', { name: 'Suggest title' });
  await expect(titleGroup.getByRole('status')).toBeVisible({ timeout: 20_000 });
  await titleGroup.getByRole('button', { name: 'Dismiss', exact: true }).click();

  await page.getByRole('button', { name: 'Suggest tags', exact: true }).click();
  const tagGroup = page.getByRole('group', { name: 'Suggest tags' });
  await expect(tagGroup).toHaveAttribute('aria-live', 'polite');
  await expect(tagGroup.getByRole('status')).toContainText('No matching tags yet');
  await tagGroup.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(tagGroup.getByRole('button', { name: /^Add tag / }).first()).toBeVisible({ timeout: 20_000 });

  const linkRegion = page.getByRole('region', { name: 'Link suggestions' });
  await linkRegion.getByRole('button', { name: 'Link suggestions', exact: true }).click();
  await expect(linkRegion.getByRole('button', { name: 'Link Solar System', exact: true })).toBeVisible();

  // Notebook StudioDraftDialog, Flashcards browse/study flip state, and AudioStudio review modal.
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  await importFixture(page, 'Import files', 'sample.pdf');
  await expect(page.getByLabel('Use Photosynthesis Field Notes')).toBeEnabled({ timeout: 20_000 });

  await page.getByRole('button', { name: 'Flashcards', exact: true }).click();
  const draftDialog = page.getByRole('dialog', { name: 'Flashcards' });
  await expect(draftDialog).toBeVisible({ timeout: 30_000 });
  await expect(draftDialog.getByRole('button', { name: 'Previous card', exact: true })).toBeDisabled();
  await expect(draftDialog.getByRole('button', { name: 'Next card', exact: true })).toBeEnabled();
  const browseFlip = draftDialog.getByRole('button', { name: 'Click to flip', exact: true });
  await expect(browseFlip).toHaveAttribute('aria-pressed', 'false');
  await browseFlip.click();
  await expect(browseFlip).toHaveAttribute('aria-pressed', 'true');
  await expect(draftDialog.getByRole('status').filter({ hasText: 'Showing back' })).toHaveCount(1);

  await draftDialog.getByRole('tab', { name: 'Study (2 due)' }).click();
  const studyFlip = draftDialog.getByRole('button', { name: 'Click to flip', exact: true });
  await expect(studyFlip).toHaveAttribute('aria-pressed', 'false');
  await studyFlip.click();
  await expect(studyFlip).toHaveAttribute('aria-pressed', 'true');

  await draftDialog.getByRole('button', { name: 'Save to notebook', exact: true }).click();
  await expect(draftDialog.getByRole('button', { name: 'Save to notebook' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('tab', { name: 'Studio', exact: true }).click();
  await expect(page.getByLabel('Focus (optional)')).toBeVisible();
  await page.getByRole('button', { name: 'Generate audio overview', exact: true }).click();
  const audioDialog = page.getByRole('dialog', { name: 'Review audio script' });
  await expect(audioDialog).toBeVisible({ timeout: 20_000 });
  await expect(audioDialog.getByRole('region', { name: 'Transcript' })).toHaveAttribute('tabindex', '0');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Home: Weekly digest button is outside the section heading; StudyDialog is labelled and returns focus on Escape.
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Recently edited', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Weekly digest', exact: true })).toBeVisible();
  const dueCard = page.getByRole('button', { name: 'Flashcards due: 2', exact: true });
  await dueCard.click();
  const homeStudyDialog = page.getByRole('dialog', { name: 'Study flashcards' });
  await expect(homeStudyDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(dueCard).toBeFocused();
});

test('sync between PCs: set up an encrypted folder with a sync code, sync, pause and leave', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Synced note');
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Sync between PCs' }).click();
  const turnOn = page.getByRole('button', { name: 'Turn on sync' });
  await expect(turnOn).toBeDisabled();
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await expect(page.getByTestId('sync-folder')).toContainText('Noesis Sync');
  await page.getByLabel('Name of this PC').fill('Desk');
  // An empty folder gets a new 24-word code that Noesis makes; the user confirms writing it down.
  const words = page.getByTestId('sync-code').getByRole('listitem');
  await expect(words).toHaveCount(24);
  const code = (await words.allInnerTexts()).map((w) => w.replace(/^\d+\.\s*/, '').trim()).join(' ');
  await expect(turnOn).toBeDisabled();
  await page.getByLabel('I have written down the sync code').check();
  await turnOn.click();
  await expect(page.getByText('On', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Desk')).toBeVisible();
  const pending = page.locator('dt', { hasText: 'Changes waiting to be sent' }).locator('xpath=following-sibling::dd[1]');
  await expect(pending).toHaveText('0');
  await expect(page.getByRole('alert')).toHaveCount(0);
  // The same code can be shown again to add another PC.
  await page.getByRole('button', { name: 'Show sync code' }).click();
  const shown = (await page.getByTestId('sync-code').getByRole('listitem').allInnerTexts()).map((w) => w.replace(/^\d+\.\s*/, '').trim()).join(' ');
  expect(shown).toBe(code);
  // A phone can scan the same code from a QR code.
  await expect(page.getByRole('img', { name: 'QR code of the sync code' })).toBeVisible();
  await page.getByRole('button', { name: 'Hide sync code' }).click();
  await expect(page.getByTestId('sync-code')).toHaveCount(0);

  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Paused', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeDisabled();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('On', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Stop syncing on this PC' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Stop syncing|Confirm|OK/ }).click();
  await expect(page.getByRole('button', { name: 'Turn on sync' })).toBeVisible();
  await expect(page.getByTestId('sync-folder')).toHaveText('No folder chosen');

  // Joining the folder again asks for its code: a wrong word is caught before anything changes.
  await page.getByRole('button', { name: 'Choose folder' }).click();
  const codeField = page.getByLabel('Sync code', { exact: true });
  await expect(codeField).toBeVisible();
  const wrong = code.split(' ');
  [wrong[0], wrong[1]] = [wrong[1], wrong[0]];
  await codeField.fill(wrong[0] === wrong[1] ? `${code} extra` : wrong.join(' '));
  await expect(page.getByText('This is not a valid sync code. Check the words and their order.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on sync' })).toBeDisabled();
  await codeField.fill(code.toUpperCase());
  await expect(page.getByText('The sync code is complete.')).toBeVisible();
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByText('On', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('Studio draws a mind map of the sources that folds, cites and is kept in the notebook', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await configureMockAi(page);
  await page.getByRole('button', { name: 'AI Notebooks' }).click();
  await page.getByRole('button', { name: 'New notebook' }).first().click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import files', exact: true }).first().click();
  await (await chooser).setFiles({ name: 'Dig notes.txt', mimeType: 'text/plain', buffer: Buffer.from('The excavation in Izmir recovered many ancient artefacts from the old harbour.') });
  await expect(page.getByLabel('Use Dig notes')).toBeEnabled({ timeout: 30000 });
  await page.getByRole('button', { name: 'Mind map', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const map = dialog.getByRole('img', { name: 'Mind map: Field report' });
  await expect(map).toBeVisible({ timeout: 20000 });
  await expect(map.getByRole('button', { name: 'Excavation' })).toBeVisible();
  await expect(map.locator('[data-node="Site in Izmir"]')).toHaveCount(1);
  await map.getByRole('button', { name: 'Excavation' }).click();
  await expect(map.locator('[data-node="Site in Izmir"]')).toHaveCount(0);
  await expect(map).toContainText('(+2)');
  await dialog.getByRole('button', { name: 'Expand all' }).click();
  await expect(map.locator('[data-node="Site in Izmir"]')).toHaveCount(1);
  await expect(map.getByRole('button', { name: 'Open source 1' }).first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Save to notebook' }).click();
  await expect(dialog.getByRole('button', { name: 'Save to notebook' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: /Mind map/ }).last().click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'Mind map: Field report' })).toBeVisible();
});

test('a page embed shows another page live, survives a restart and opens the source', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Embedded source');
  await editor(page).click();
  await page.keyboard.type('Shared paragraph from the source');
  await expect(page.getByText('Saved')).toBeVisible();

  await newPage(page, 'Host page');
  await editor(page).click();
  await page.keyboard.type('/embed');
  await page.keyboard.press('Enter');
  await page.getByLabel('Search pages').fill('Embedded');
  await editor(page).getByRole('button', { name: /Embedded source/ }).click();
  const embed = editor(page).locator('[data-type="page-embed"]');
  await expect(embed).toContainText('Shared paragraph from the source');
  await expect(page.getByText('Saved')).toBeVisible();

  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Host page/ }).click();
  await expect(editor(page).locator('[data-type="page-embed"]')).toContainText('Shared paragraph from the source');
  await editor(page).locator('[data-type="page-embed"]').getByRole('button', { name: 'Open' }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Embedded source');
});

test('a diagram block renders Mermaid text, shows errors and survives a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Process');
  await editor(page).click();
  await page.keyboard.type('/diagram');
  await page.keyboard.press('Enter');
  const block = editor(page).locator('[data-type="diagram"]');
  await expect(block.getByRole('img', { name: 'Diagram' }).locator('svg')).toBeVisible({ timeout: 20000 });
  await expect(block).toContainText('Review');

  await block.getByRole('button', { name: 'Edit' }).click();
  await block.getByLabel('Diagram source (Mermaid)').fill('flowchart TD\n  Alpha --> Beta');
  await expect(block.getByRole('img', { name: 'Diagram' })).toContainText('Beta');
  await block.getByLabel('Diagram source (Mermaid)').fill('flowchart TD\n  Alpha --> ');
  await expect(block.getByRole('alert')).toContainText('error');
  await block.getByLabel('Diagram source (Mermaid)').fill('flowchart TD\n  Alpha --> Gamma');
  await block.getByRole('button', { name: 'Done' }).click();
  await expect(block.getByRole('img', { name: 'Diagram' })).toContainText('Gamma');
  await expect(page.getByText('Saved')).toBeVisible();

  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Process/ }).click();
  await expect(editor(page).locator('[data-type="diagram"]').getByRole('img', { name: 'Diagram' })).toContainText('Gamma', { timeout: 20000 });
});

test('database chart view groups rows, switches to a donut and persists', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await page.getByRole('button', { name: 'Add view' }).click();
  await page.getByRole('menuitem', { name: 'Chart' }).click();
  const chart = page.getByRole('img', { name: /Count of rows by/ });
  await expect(chart).toBeVisible();
  const bars = await chart.locator('[data-point]').count();
  expect(bars).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  await page.getByLabel('Chart type').selectOption('donut');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('img', { name: /Count of rows by/ }).locator('path[data-point]').first()).toBeVisible();
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await page.getByRole('tab', { name: /Chart/ }).click();
  await expect(page.getByRole('img', { name: /Count of rows by/ }).locator('path[data-point]').first()).toBeVisible();
});

test('footnotes are numbered, listed under the page and survive a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Cited page');
  await editor(page).click();
  await page.keyboard.type('First claim');
  await page.keyboard.press('Control+Alt+f');
  await page.getByLabel('Footnote text').fill('Source one');
  await page.getByRole('button', { name: 'Done' }).click();
  await editor(page).press('End');
  await page.keyboard.type(' and a second claim ');
  await page.keyboard.type('/footnote');
  await page.keyboard.press('Enter');
  await page.getByLabel('Footnote text').fill('Source two');
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(editor(page).getByRole('button', { name: 'Footnote 2' })).toHaveText('[2]');
  const list = page.getByRole('region', { name: 'Footnotes' });
  await expect(list.getByRole('listitem')).toHaveText(['Source one', 'Source two']);
  await expect(page.getByText('Saved')).toBeVisible();
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Cited page/ }).click();
  await expect(page.getByRole('region', { name: 'Footnotes' }).getByRole('listitem')).toHaveText(['Source one', 'Source two']);
  await editor(page).getByRole('button', { name: 'Footnote 1' }).click();
  await expect(page.getByLabel('Footnote text')).toHaveValue('Source one');
});

test('a canvas holds note and page cards joined by arrows and survives a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Linked target');
  await newPage(page, 'Board');
  await editor(page).click();
  await page.keyboard.type('/canvas');
  await page.keyboard.press('Enter');
  const board = page.getByRole('application', { name: 'Canvas board' });
  await expect(board).toBeVisible();

  await page.getByRole('button', { name: 'Add note card' }).click();
  await page.getByLabel('Card text').fill('First idea');
  await board.click({ position: { x: 20, y: 20 } });
  await expect(board.locator('[data-card="First idea"]')).toBeVisible();
  // Move the first card aside, then add a page card in the middle.
  const first = board.locator('[data-card="First idea"]');
  const fb = (await first.boundingBox())!;
  await page.mouse.move(fb.x + 30, fb.y + 30);
  await page.mouse.down();
  await page.mouse.move(fb.x - 200, fb.y - 100, { steps: 5 });
  await page.mouse.up();

  await page.getByRole('button', { name: 'Add page card' }).click();
  await page.getByLabel('Search pages').fill('Linked');
  await page.getByRole('button', { name: /Linked target/ }).last().click();
  const pageCard = board.locator('[data-card*="Linked target"]');
  await expect(pageCard).toBeVisible();

  // Connect: drag from the first card's handle onto the page card.
  await first.hover();
  const handle = first.getByRole('button', { name: 'Drag to another card to connect' });
  const hb = (await handle.boundingBox())!;
  const pb = (await pageCard.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(board.locator('[data-edge]')).toHaveCount(1);
  await expect(page.getByText('Saved')).toBeVisible();

  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Board/ }).click();
  const again = page.getByRole('application', { name: 'Canvas board' });
  await expect(again.locator('[data-card="First idea"]')).toBeVisible();
  await expect(again.locator('[data-edge]')).toHaveCount(1);
  await again.locator('[data-card*="Linked target"]').getByRole('button', { name: 'Open' }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Linked target');
  // The canvas card counts as a link: the target shows the board in its backlinks.
  await expect(page.getByText('Board').first()).toBeVisible();
});

test('a page is presented as slides split by headings, with keyboard navigation', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Talk');
  await editor(page).click();
  await page.keyboard.type('# Opening');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Welcome everyone');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Middle part');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Details here');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Closing');
  await expect(page.getByText('Saved')).toBeVisible();
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Present as slides' }).click();
  const show = page.getByRole('dialog', { name: 'Slides: Talk' });
  await expect(show).toContainText('Slide 1 of 3');
  await expect(show).toContainText('Welcome everyone');
  await page.keyboard.press('ArrowRight');
  await expect(show).toContainText('Slide 2 of 3');
  await expect(show).toContainText('Details here');
  await expect(show).not.toContainText('Welcome everyone');
  await page.keyboard.press('End');
  await expect(show).toContainText('Slide 3 of 3');
  await show.getByRole('button', { name: 'Previous slide' }).click();
  await expect(show).toContainText('Slide 2 of 3');
  await page.keyboard.press('Escape');
  await expect(show).toHaveCount(0);
});

test('the local graph shows linked pages around the current page and opens them', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Leaf page');
  await newPage(page, 'Hub page');
  await editor(page).click();
  await page.keyboard.type('See @Leaf');
  await page.keyboard.press('Enter');
  await expect(editor(page).locator('[data-type="page-mention"]')).toContainText('Leaf page');
  await expect(page.getByText('Saved')).toBeVisible();
  const section = page.getByRole('region', { name: 'Local graph' });
  await section.getByRole('button', { name: 'Local graph' }).click();
  const graph = section.getByRole('img', { name: 'Local graph' });
  await expect(graph.getByRole('link', { name: /Leaf page/ })).toBeVisible();
  await graph.getByRole('link', { name: /Leaf page/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Leaf page');
});

test('a locked page opens read-only, and aliases find the page from @ mentions', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'New York');
  await editor(page).click();
  await page.keyboard.type('City notes');
  await expect(page.getByText('Saved')).toBeVisible();
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Aliases…' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Gotham, NYC');
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
  await expect(page.getByText('Also called: Gotham, NYC')).toBeVisible();

  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Lock page' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Locked' })).toBeVisible();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /New York/ }).click();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  await page.getByRole('status').filter({ hasText: 'Locked' }).getByRole('button', { name: 'Unlock' }).click();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');

  await newPage(page, 'Trip');
  await editor(page).click();
  await page.keyboard.type('Visit @Gotham');
  await expect(page.getByRole('option', { name: /New York/ }).or(page.getByRole('button', { name: /New York/ })).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editor(page).locator('[data-type="page-mention"]')).toContainText('New York');
});

test('a page from the web shows its source, and only the user removes the label', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await page.evaluate(async () => {
    type App = { getState(): { repos: Repos; workspaceId: string; bump(): void; navigate(route: { name: 'page'; id: string }): void } };
    const state = (window as unknown as { __noesis: App }).__noesis.getState();
    const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const clip = await state.repos.pages.create({ workspaceId: state.workspaceId, title: 'Clipped article', content: doc('Article text'), webOrigin: 'https://example.com/post' });
    await state.repos.pages.saveContent(clip.id, doc('Edited text'));
    state.bump();
    state.navigate({ name: 'page', id: clip.id });
  });
  const label = page.getByRole('note', { name: 'From the web' });
  await expect(label.getByRole('link', { name: 'example.com' })).toHaveAttribute('href', 'https://example.com/post');

  const check = label.getByRole('button', { name: 'I have checked this page' });
  await check.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(label).toBeVisible();
  await check.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove label' }).click();
  await expect(label).toHaveCount(0);
  await expect(editor(page)).toContainText('Edited text');

  // An older version brings the web text back, and the label with it.
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Version history' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Restore' }).first().click();
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(editor(page)).toContainText('Article text');
  await expect(label).toBeVisible();

  await newPage(page, 'My own note');
  await expect(page.getByLabel('Page title')).toHaveValue('My own note');
  await expect(label).toHaveCount(0);
});

test('a database form adds rows, checks required fields and can add several in a row', async ({ page }) => {
  await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  const before = Number((await page.getByText(/^\d+ rows?$/).first().textContent())!.split(' ')[0]);
  await page.getByRole('button', { name: 'Form', exact: true }).click();
  const form = page.getByRole('dialog', { name: /New entry in Reading list/ });
  await form.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('Fill in this field.');
  await form.getByLabel('Add another after this one').check();
  await form.getByRole('textbox').first().fill('The Dispossessed');
  await form.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(form.getByRole('textbox').first()).toHaveValue('');
  await form.getByRole('textbox').first().fill('Kindred');
  await form.getByLabel('Add another after this one').uncheck();
  await form.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByText(`${before + 2} rows`)).toBeVisible();
  await expect(page.getByText('The Dispossessed')).toBeVisible();
});

test('a block can be embedded in another page and its link scrolls to it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Source notes');
  await editor(page).click();
  await page.keyboard.type('First paragraph');
  await page.keyboard.press('Enter');
  await page.keyboard.type('The key insight');
  await expect(page.getByText('Saved')).toBeVisible();
  await editor(page).getByText('The key insight').hover();
  await page.getByRole('button', { name: /drag|Block/i }).first().click();
  await page.getByRole('menuitem', { name: 'Copy block embed' }).click();
  await expect(page.getByText('Block embed copied')).toBeVisible();
  await expect(page.getByText('Saved')).toBeVisible();

  await newPage(page, 'Summary');
  await editor(page).click();
  await page.keyboard.press('Control+v');
  const embed = editor(page).locator('[data-type="page-embed"]');
  await expect(embed).toContainText('Block from Source notes');
  await expect(embed).toContainText('The key insight');
  await expect(embed).not.toContainText('First paragraph');
  await embed.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Source notes');
  await expect(editor(page).locator('.noesis-block-target')).toContainText('The key insight');
});

test('columns put blocks side by side and survive a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Comparison');
  await editor(page).click();
  await page.keyboard.type('/columns');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Pros of plan A');
  const cols = editor(page).locator('[data-type="column"]');
  await cols.nth(1).click();
  await page.keyboard.type('Cons of plan A');
  const a = (await cols.nth(0).boundingBox())!;
  const b = (await cols.nth(1).boundingBox())!;
  expect(b.x).toBeGreaterThan(a.x + a.width - 1);
  expect(Math.abs(b.y - a.y)).toBeLessThan(4);
  await expect(page.getByText('Saved')).toBeVisible();
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Comparison/ }).click();
  await expect(editor(page).locator('[data-type="column"]').nth(0)).toHaveText('Pros of plan A');
  await expect(editor(page).locator('[data-type="column"]').nth(1)).toHaveText('Cons of plan A');
});

test('comments attach to selected text, are listed under the page, resolve and survive a restart', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await newPage(page, 'Draft');
  await editor(page).click();
  await page.keyboard.type('The budget needs review');
  // The editor puts its own selection back once, about 20 ms after it gets focus. Keys sent faster than a
  // person can press them land before that and lose the selection, so select after the text is saved.
  await expect(page.getByText('Saved')).toBeVisible();
  await page.keyboard.press('Shift+ArrowLeft');
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Ask finance by Friday');
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click();
  await expect(editor(page).locator('.noesis-comment')).toHaveText('review');
  const list = page.getByRole('region', { name: 'Comments' });
  await expect(list).toContainText('Ask finance by Friday');
  await expect(list).toContainText('“review”');
  await expect(page.getByText('Saved')).toBeVisible();
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Draft/ }).click();
  const again = page.getByRole('region', { name: 'Comments' });
  await expect(again).toContainText('Ask finance by Friday');
  await again.getByRole('button', { name: 'Resolve' }).click();
  await expect(again).toContainText('Show 1 resolved');
  await expect(editor(page).locator('.noesis-comment[data-resolved="true"]')).toHaveText('review');
});

test('keyboard shortcuts can be changed, turned off and reset in Settings', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  await page.getByRole('button', { name: 'Change shortcut for Open tasks' }).click();
  await page.keyboard.press('Control+Alt+T');
  await expect(page.getByLabel('Ctrl+Alt+T')).toBeVisible();
  await page.getByRole('button', { name: 'Turn off shortcut for Search' }).click();
  await page.getByRole('complementary', { name: 'Sidebar' }).getByRole('button', { name: 'Home' }).click();
  await page.keyboard.press('Control+Alt+T');
  await expect(page.getByRole('heading', { name: 'Tasks' }).first()).toBeVisible();
  await page.waitForTimeout(400);
  await page.goto(`/?db=${db}`);
  await page.getByRole('complementary', { name: 'Sidebar' }).getByRole('button', { name: 'Home' }).click();
  await page.keyboard.press('Control+Alt+T');
  await expect(page.getByRole('heading', { name: 'Tasks' }).first()).toBeVisible();
  await page.keyboard.press('Control+Shift+F');
  await expect(page.getByRole('heading', { name: 'Tasks' }).first()).toBeVisible();
});

test('a database button sets a status, and an automation stamps the date', async ({ page }) => {
  const db = await freshApp(page);
  await onboard(page, { sample: true });
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();

  await page.getByRole('button', { name: 'Add property' }).click();
  await page.getByRole('menuitem', { name: 'Button' }).click();
  const buttonDialog = page.getByRole('dialog');
  await buttonDialog.getByLabel('Button label').fill('Finish');
  await buttonDialog.getByRole('button', { name: 'Add action' }).click();
  await buttonDialog.getByLabel('Property', { exact: true }).selectOption({ label: 'Status' });
  await buttonDialog.getByLabel('Value').selectOption({ label: 'Done' });
  await buttonDialog.getByRole('button', { name: 'Save' }).click();
  await expect(buttonDialog).toBeHidden();

  await page.getByRole('button', { name: 'View options' }).click();
  await page.getByRole('menuitem', { name: 'Automations…' }).click();
  const autoDialog = page.getByRole('dialog');
  await autoDialog.getByRole('button', { name: 'Add automation' }).click();
  const rule = autoDialog.getByRole('region', { name: 'Automation 1' });
  await rule.getByLabel('Watched property').selectOption({ label: 'Status' });
  await rule.getByLabel('Condition').selectOption({ label: 'changes to' });
  await rule.getByLabel('Trigger value').selectOption({ label: 'Done' });
  await rule.getByRole('button', { name: 'Add action' }).click();
  await rule.getByLabel('Action').selectOption({ label: 'Set to today' });
  await expect(rule.getByLabel('Property', { exact: true })).toHaveValue(/.+/);
  await autoDialog.getByRole('button', { name: 'Save' }).click();
  await expect(autoDialog).toBeHidden();

  const today = await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  const row = page.locator('tr', { hasText: 'Thinking, Fast and Slow' });
  await expect(row.getByLabel('Date')).not.toHaveValue(today);
  await row.getByRole('button', { name: 'Finish' }).click();
  await expect(row.getByText('Done', { exact: true })).toBeVisible();
  await expect(row.getByLabel('Date')).toHaveValue(today);

  // Both survive a restart.
  await page.waitForTimeout(600);
  await page.goto(`/?db=${db}`);
  await page.getByRole('treeitem', { name: /Projects/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Reading list/ }).click();
  await expect(page.locator('tr', { hasText: 'The Structure of Scientific Revolutions' }).getByRole('button', { name: 'Finish' })).toBeVisible();
  await page.getByRole('button', { name: 'View options' }).click();
  await page.getByRole('menuitem', { name: 'Automations…' }).click();
  await expect(page.getByRole('dialog').getByRole('region', { name: 'Automation 1' }).getByLabel('Trigger value')).toHaveValue('done');
});

test('markdown folder: keep a live copy, follow a rename and stop', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'Alpha note');
  await editor(page).click();
  await page.keyboard.type('Copied to Markdown');
  await page.waitForTimeout(800);
  const mdFiles = () => page.evaluate(() => Object.keys((window as unknown as { __noesisMarkdownFiles(): Record<string, string> }).__noesisMarkdownFiles()).sort());
  const mdFile = (name: string) => page.evaluate((n) => (window as unknown as { __noesisMarkdownFiles(): Record<string, string> }).__noesisMarkdownFiles()[n], name);

  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Markdown folder' }).click();
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(page.getByTestId('md-folder')).toContainText('Noesis Markdown');
  await expect.poll(mdFiles).toContain('Alpha note.md');
  const count = await page.getByTestId('md-folder-files').innerText();
  expect(Number(count)).toBe((await mdFiles()).length);
  expect(await mdFile('Alpha note.md')).toMatch(/^---\nnoesis-id: [\w-]+\ntitle: "Alpha note"\n[\s\S]*# Alpha note\n\nCopied to Markdown\n$/);

  await page.getByRole('treeitem', { name: /Alpha note/ }).click();
  await page.getByLabel('Page title').fill('Beta note');
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Markdown folder' }).click();
  await page.getByRole('button', { name: 'Update now' }).click();
  await expect.poll(mdFiles).toContain('Beta note.md');
  expect(await mdFiles()).not.toContain('Alpha note.md');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Stop|Confirm|OK/ }).click();
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeVisible();
  expect(await mdFiles()).toContain('Beta note.md');
});

test('inbox folder: a dropped file becomes a note, a bad one is reported, then stop', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  type Inbox = { drop(name: string, text: string, modified?: number): void; inbox: Map<string, unknown>; processed: Map<string, unknown> };
  const drop = (name: string, text: string) => page.evaluate(([n, c]) => (window as unknown as { __noesisInbox: Inbox }).__noesisInbox.drop(n, c), [name, text]);
  const names = () =>
    page.evaluate(() => {
      const f = (window as unknown as { __noesisInbox: Inbox }).__noesisInbox;
      return { inbox: [...f.inbox.keys()], processed: [...f.processed.keys()] };
    });

  await drop('old.md', 'Already there');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Inbox folder' }).click();
  // Files that are already in the folder are taken only after a question.
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(page.getByRole('dialog')).toContainText('already holds 1 Markdown file');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeEnabled();
  expect(await names()).toEqual({ inbox: ['old.md'], processed: [] });
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Confirm|OK|Continue/ }).click();
  await expect(page.getByTestId('inbox-folder')).toContainText('Inbox');
  await expect(page.getByText('1 note added from the inbox folder')).toBeVisible();

  await drop('trip.md', '---\ntags: [travel]\nsource: https://example.org/trip\n---\n# Trip plan\n\nPack a **warm** coat');
  await drop('empty.md', '');
  await page.getByRole('button', { name: 'Scan now' }).click();
  await expect(page.getByTestId('inbox-failed')).toContainText('empty.md · The file is empty');
  await expect.poll(names).toEqual({ inbox: ['empty.md'], processed: ['old.md', 'trip.md'] });

  await page.getByRole('treeitem', { name: /Inbox/ }).getByRole('button', { name: 'Expand' }).click();
  await page.getByRole('treeitem', { name: /Trip plan/ }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Trip plan');
  await expect(editor(page)).toContainText('Pack a warm coat');
  await expect(editor(page).locator('strong')).toHaveText('warm');
  await expect(page.getByText('From the web')).toBeVisible();

  await page.getByRole('button', { name: 'Settings' }).first().click();
  await page.getByRole('button', { name: 'Inbox folder' }).click();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Stop|Confirm|OK/ }).click();
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeVisible();
  expect((await names()).inbox).toEqual(['empty.md']);
});

test('external database writes refresh lists, reload clean editors, and keep dirty editor edits with history recovery', async ({ page }) => {
  await freshApp(page);
  await onboard(page);
  await newPage(page, 'External Watch Note');
  await editor(page).click();
  await page.keyboard.type('Initial clean content.');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = '/src/app/pendingWrites.ts';
    const pending = await import(/* @vite-ignore */ modulePath);
    await pending.flushAllWrites();
  });

  // 1. External write while the open editor is clean reloads the editor and refreshes lists.
  const watchId = await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const { repos, workspaceId } = state;
    const pages = await repos.pages.listTree(workspaceId);
    const target = pages.find((p) => p.title === 'External Watch Note')!;
    await repos.pages.create({ workspaceId, title: 'Created Outside' });
    await repos.tasks.create({ workspaceId, title: 'External Task' });
    await repos.pages.saveContent(target.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Reloaded external body.' }] }],
    });
    state.bump();
    return target.id;
  });

  await expect(page.getByRole('treeitem', { name: /Created Outside/ })).toBeVisible();
  await expect(editor(page)).toContainText('Reloaded external body.');
  await expect(editor(page)).not.toContainText('Initial clean content.');

  // 2. External write while the editor has unsaved edits keeps user text, preserves external snapshot, and toasts.
  await editor(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Unsaved local tail.');

  await page.evaluate(async (id) => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; bump(): void } } }).__noesis.getState();
    await state.repos.pages.saveContent(
      id,
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Conflicting external body.' }] }] },
      'External Watch Note (outside)',
    );
    state.bump();
  }, watchId);

  await expect(editor(page)).toContainText('Unsaved local tail.');
  await expect(page.getByRole('status').filter({ hasText: 'changed outside while you had unsaved edits' })).toBeVisible();

  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = '/src/app/pendingWrites.ts';
    const pending = await import(/* @vite-ignore */ modulePath);
    await pending.flushAllWrites();
  });
  await expect(editor(page)).toContainText('Unsaved local tail.');

  // External version is recoverable from Version history.
  await page.getByRole('button', { name: 'Page menu' }).click();
  await page.getByRole('menuitem', { name: 'Version history' }).click();
  const historyDlg = page.getByRole('dialog');
  await expect(historyDlg).toContainText('External Watch Note (outside)');
  await historyDlg.getByRole('button', { name: 'Restore' }).first().click();
  await page.getByRole('dialog').last().getByRole('button', { name: 'OK', exact: true }).click();
  await expect(editor(page)).toContainText('Conflicting external body.');

  // Cached task list also refreshed from the external write.
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await expect(page.getByText('External Task')).toBeVisible();
});

test('Note maintenance lists broken links, duplicates, untagged and stale notes, tags pages with Undo, and opens a note', async ({ page }) => {
  await freshApp(page);
  await onboard(page);

  await page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string; bump(): void } } }).__noesis.getState();
    const { repos, workspaceId } = state;
    const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const body = 'The same meeting notes, copied twice by mistake, with enough words to compare.';
    const gone = await repos.pages.create({ workspaceId, title: 'Old reference' });
    const overview = await repos.pages.create({ workspaceId, title: 'Overview' });
    await repos.pages.saveContent(overview.id, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Old reference', marks: [{ type: 'link', attrs: { href: `noesis://page/${gone.id}` } }] }] }],
    });
    await repos.pages.trash(gone.id);
    for (let i = 0; i < 2; i++) {
      const copy = await repos.pages.create({ workspaceId, title: 'Meeting copy' });
      await repos.pages.saveContent(copy.id, doc(body));
    }
    const old = await repos.pages.create({ workspaceId, title: 'Forgotten idea' });
    await repos.db.run('UPDATE pages SET updated_at = ? WHERE id = ?', [Date.now() - 200 * 86_400_000, old.id]);
    const tagged = await repos.pages.create({ workspaceId, title: 'Already filed' });
    await repos.pages.addTag(tagged.id, 'work');
    await repos.db.flushNow();
    state.bump();
  });

  // Reachable from the command palette.
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('Search or run a command…').fill('Note maint');
  await expect(page.getByRole('option', { name: 'Note maintenance' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Note maintenance', level: 1 })).toBeVisible();

  const count = (id: string) => page.getByTestId(`maint-count-${id}`);
  await expect(count('brokenLinks')).toHaveText('1');
  await expect(count('duplicates')).toHaveText('1');
  await expect(count('untagged')).toHaveText('4');
  await expect(count('stale')).toHaveText('1');
  await expect(page.getByRole('list', { name: 'Broken links' })).toContainText('Overview');
  await expect(page.getByRole('list', { name: 'Stale pages' })).toContainText('Forgotten idea');

  // The stale threshold is selectable.
  await page.getByLabel('Not edited for').selectOption('365');
  await expect(count('stale')).toHaveText('0');
  await page.getByLabel('Not edited for').selectOption('180');
  await expect(count('stale')).toHaveText('1');

  // Tag the two copies, then undo.
  const untagged = page.getByRole('region', { name: /Untagged pages/ });
  await untagged.getByRole('button', { name: 'Select first 4' }).click();
  await expect(untagged.getByText('4 selected')).toBeVisible();
  await untagged.getByRole('button', { name: 'Clear selection' }).click();
  await untagged.getByRole('checkbox', { name: 'Select “Meeting copy”' }).first().check();
  await untagged.getByRole('checkbox', { name: 'Select “Meeting copy”' }).last().check();
  await expect(untagged.getByText('2 selected')).toBeVisible();
  await untagged.getByLabel('Tag to add').fill('review');
  await untagged.getByRole('button', { name: 'Add tag' }).click();
  await expect(count('untagged')).toHaveText('2');
  await expect(page.getByText('Added “review” to 2 pages.').first()).toBeVisible();
  const names = () => page.evaluate(async () => {
    const state = (window as unknown as { __noesis: { getState(): { repos: Repos; workspaceId: string } } }).__noesis.getState();
    return (await state.repos.pages.listTags(state.workspaceId)).map((t) => t.name);
  });
  expect(await names()).toContain('review');
  await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(count('untagged')).toHaveText('4');
  expect(await names()).not.toContain('review');

  // Refresh keeps working and a row opens its page.
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(count('brokenLinks')).toHaveText('1');
  await page.getByRole('list', { name: 'Broken links' }).getByRole('button', { name: 'Overview', exact: true }).click();
  await expect(page.getByLabel('Page title')).toHaveValue('Overview');
});
