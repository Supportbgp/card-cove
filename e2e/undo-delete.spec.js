import { test, expect } from '@playwright/test';
import { seedHarness, catalogSeed, makeCardRow } from './fixtures.js';

// Undo and restore deleted cards (docs/history.md): the toast's Undo, the
// warning when no copy would be left, and Restore in Change history.

const kambal = (sku, extra = {}) => makeCardRow({
  sku, name: 'Kambal', game: 'Magic', set_name: 'OTJ', qty: 1, price: 10, location: 'Backlog', notes: 'signed', ...extra,
});
const sol = makeCardRow({ sku: 's1', name: 'Sol Ring', game: 'Magic', set_name: 'C21', qty: 1, price: 2, location: 'Backlog' });

async function select(page, testInfo, name) {
  const boxes = testInfo.project.name === 'Mobile'
    ? page.locator('.catalog-card-head').filter({ hasText: name }).locator('input[type="checkbox"]')
    : page.locator('table tbody tr').filter({ hasText: name }).locator('input[type="checkbox"]');
  for (let i = 0; i < await boxes.count(); i++) await boxes.nth(i).check();
}

const skus = (page) => page.evaluate(() => window.__HARNESS_DB__.catalog.map(r => r.sku).sort());
const modal = (page) => page.locator('.modal').filter({ hasText: /^Delete (this item|\d+ items)\?/ });

async function deleteSelected(page) {
  await page.locator('.batch-bar').getByRole('button', { name: 'Delete' }).click();
  await modal(page).getByRole('button', { name: 'Delete' }).click();
}

test('Undo puts back what the database deleted, not this screen\'s old copy', async ({ page }, testInfo) => {
  await seedHarness(page, { seed: catalogSeed([kambal('k1'), sol]) });
  await page.goto('./');
  // Moved on another device; this screen doesn't know.
  await page.evaluate(() => { window.__HARNESS_DB__.catalog.find(r => r.sku === 'k1').location = 'Power Packs'; });

  await select(page, testInfo, 'Kambal');
  await page.locator('.batch-bar').getByRole('button', { name: 'Delete' }).click();
  await expect(modal(page)).toContainText("It's the only one in stock.");
  await modal(page).getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => skus(page)).toEqual(['s1']);

  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => skus(page)).toEqual(['k1', 's1']);
  const row = await page.evaluate(() => window.__HARNESS_DB__.catalog.find(r => r.sku === 'k1'));
  expect(row).toMatchObject({ location: 'Power Packs', price: 10, notes: 'signed', qty: 1, sold: false, pos_synced: true });
});

test('deleting every copy warns; keeping one does not; both can be restored from Change history', async ({ page }, testInfo) => {
  await seedHarness(page, { seed: catalogSeed([kambal('k1'), kambal('k2'), sol]) });
  await page.goto('./');

  await select(page, testInfo, 'Kambal');
  await page.locator('.batch-bar').getByRole('button', { name: 'Delete' }).click();
  await expect(modal(page).locator('.delete-warning')).toContainText('You selected every copy of this card, so none will be left: Kambal');
  await modal(page).getByRole('button', { name: 'Cancel' }).click();
  expect(await skus(page)).toEqual(['k1', 'k2', 's1']);

  await deleteSelected(page);
  await expect.poll(() => skus(page)).toEqual(['s1']);

  await page.locator('.footnote').getByRole('link', { name: 'Change history' }).click();
  const history = page.locator('.history-modal');
  await history.getByLabel('Only deleted cards').check();
  await expect(history.locator('.history-entry')).toHaveCount(2);
  await history.getByLabel('Select all 2').check();
  await history.getByRole('button', { name: 'Restore 2 cards' }).click();
  const ask = page.locator('.modal').filter({ hasText: /^Restore (this card|2 cards)\?/ });
  await expect(ask).toContainText('Selected more than once: Kambal');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  expect(await skus(page)).toEqual(['s1']);

  // One of each: no question asked, and the other then warns.
  await history.getByRole('button', { name: 'Restore Kambal' }).first().click();
  await expect(history.getByText('Back in the catalog')).toHaveCount(1);
  expect(await skus(page)).toHaveLength(2);
  await history.getByRole('button', { name: 'Restore Kambal' }).click();
  await expect(ask).toContainText('Already in the catalog: Kambal (Backlog)');
  await ask.getByRole('button', { name: 'Restore' }).click();
  await expect(history.getByText('Back in the catalog')).toHaveCount(2);
  expect(await skus(page)).toEqual(['k1', 'k2', 's1']);
});

test('a delete made offline can be undone, and both go through later', async ({ page }, testInfo) => {
  await seedHarness(page, { seed: catalogSeed([kambal('k1'), sol]) });
  await page.goto('./');
  await page.evaluate(() => { window.__HARNESS_FAIL_WRITES__ = 1000; });
  await select(page, testInfo, 'Kambal');
  await deleteSelected(page);
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click();
  const badge = page.locator('.waiting-saves-badge');
  await expect(badge).toHaveText('2 changes waiting to save');
  await page.evaluate(() => { window.__HARNESS_FAIL_WRITES__ = 0; });
  await badge.click();
  await expect(badge).toHaveCount(0);
  expect(await skus(page)).toEqual(['k1', 's1']);
});
