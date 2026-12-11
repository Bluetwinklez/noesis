import { test, expect, type Page } from '@playwright/test';

// An iPhone-sized screen (iPhone 15/16: 390 × 844 CSS pixels) with touch.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const editor = (page: Page) => page.getByLabel('Page content');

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
  await page.getByRole('searchbox', { name: 'Search' }).fill('bus');
  await expect(notes.getByRole('button')).toHaveCount(1);

  await tabs.getByRole('button', { name: 'Today' }).click();
  await expect(page.getByLabel('Page title')).toBeVisible();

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
