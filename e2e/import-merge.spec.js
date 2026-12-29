import { test, expect } from '@playwright/test';
import { seedHarness, catalogSeed, makeCardRow } from './fixtures.js';

// Import / Export → Cards, Merge: a row whose SKU is already in the catalog
// only changes what that row fills in. Blank cells and skipped columns keep
// the card's current value (CLAUDE.md "Merge imports keep what the file
// leaves out").

const charizard = makeCardRow({
  sku: 'c1', name: 'Charizard', set_name: 'Base Set', game: 'Pokemon', qty: 2, price: 300,
  cost: 120, notes: 'top loader', location: 'Case A', photo_data: 'data:image/jpeg;base64,AAA',
  pos_channel: false,
});
const other = makeCardRow({ sku: 'o1', name: 'Pikachu', location: 'Binder B' });

test('a Merge import only changes what the file fills in', async ({ page }) => {
  await seedHarness(page, { seed: catalogSeed([charizard, other]) });
  await page.goto('./');
  await page.locator('.tab', { hasText: 'Import / Export' }).click();
  // Another device moves the card; this page doesn't hear about it (the
  // harness has no live updates). The import mustn't move it back.
  await page.evaluate(() => {
    window.__HARNESS_DB__.catalog.find(r => r.sku === 'c1').location = 'Power Packs';
  });

  // Price for the existing card (its SKU cell has a stray space), a blank
  // Cost cell, no Notes/Qty columns, plus one new card.
  const csv = [
    'SKU,Name,Game,Price,Cost',
    '"c1 ",Charizard,Pokemon,350,',
    'n1,Sol Ring,Magic,3,1.50',
  ].join('\n');
  await page.locator('input[accept=".csv,.xlsx"]').setInputFiles({
    name: 'stock.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
  });
  await expect(page.locator('.import-merge-note')).toBeVisible();
  // The batch's Binder / case goes on new cards only.
  await page.locator('.field-group', { hasText: 'Binder / case / collection for this import' })
    .locator('select').selectOption('Binder B');
  await page.locator('#imp_posChannel').check();
  await page.locator('#imp_skipImageSearch').check();
  await page.getByRole('button', { name: 'Import rows' }).click();

  await expect.poll(async () => page.evaluate(() => window.__HARNESS_DB__.catalog.length)).toBe(3);
  const rows = await page.evaluate(() => window.__HARNESS_DB__.catalog);
  expect(rows.find(r => r.sku === 'c1')).toMatchObject({
    price: 350, cost: 120, qty: 2, notes: 'top loader', location: 'Power Packs',
    photo_data: 'data:image/jpeg;base64,AAA', pos_channel: false,
  });
  expect(rows.find(r => r.sku === 'n1')).toMatchObject({ name: 'Sol Ring', qty: 1, cost: 1.5, pos_channel: true, location: 'Binder B' });
  await expect(page.getByText('1 was already in the catalog')).toBeVisible();
});

test('files without SKUs only add cards, never replace the ones from an earlier file', async ({ page }) => {
  const old = makeCardRow({ sku: 'noSKU-0', name: 'Magda', price: 3 });
  await seedHarness(page, { seed: catalogSeed([old]) });
  await page.goto('./');
  await page.locator('.tab', { hasText: 'Import / Export' }).click();

  async function importFile(name, lines) {
    await page.locator('input[accept=".csv,.xlsx"]').setInputFiles({
      name, mimeType: 'text/csv', buffer: Buffer.from(lines.join('\n')),
    });
    await expect(page.locator('.import-merge-note')).toContainText('A row with no SKU is always added as a new card');
    await page.locator('#imp_posChannel').check();
    await page.locator('#imp_skipImageSearch').check();
    await page.getByRole('button', { name: 'Import rows' }).click();
    await expect(page.locator('.import-merge-note')).toHaveCount(0);
  }
  await importFile('a.csv', ['Name,Game,Price', 'Oko,Magic,10', 'Sol Ring,Magic,2']);
  // A SKU column with a blank cell counts as no SKU too.
  await importFile('b.csv', ['SKU,Name,Game,Price', ',Charizard,Pokemon,300']);

  const rows = await page.evaluate(() => window.__HARNESS_DB__.catalog.map(r => [r.name, r.price, r.sku]));
  expect(rows.map(r => [r[0], r[1]])).toEqual([['Magda', 3], ['Oko', 10], ['Sol Ring', 2], ['Charizard', 300]]);
  expect(new Set(rows.map(r => r[2])).size).toBe(4);
});

test('an import made offline says it is waiting, shows its cards, and saves them once', async ({ page }) => {
  await seedHarness(page, { seed: catalogSeed([other]) });
  await page.goto('./');
  await page.locator('.tab', { hasText: 'Import / Export' }).click();
  await page.locator('input[accept=".csv,.xlsx"]').setInputFiles({
    name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Game,Price\nOko,Magic,10\nSol Ring,Magic,2'),
  });
  await page.locator('#imp_posChannel').check();
  await page.locator('#imp_skipImageSearch').check();
  await page.evaluate(() => { window.__HARNESS_FAIL_WRITES__ = 1000; });
  await page.getByRole('button', { name: 'Import rows' }).click();
  await expect(page.getByText("Don't import the file again, or you'll get copies.")).toBeVisible();
  await expect(page.locator('.tab', { hasText: 'Catalog' })).toContainText('3');

  await page.evaluate(() => { window.__HARNESS_FAIL_WRITES__ = 0; });
  await page.locator('.waiting-saves-badge').click();
  await expect(page.locator('.waiting-saves-badge')).toHaveCount(0);
  expect(await page.evaluate(() => window.__HARNESS_DB__.catalog.map(r => r.name))).toEqual(['Pikachu', 'Oko', 'Sol Ring']);
});
