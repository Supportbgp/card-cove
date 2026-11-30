import { test, expect } from '@playwright/test';
import { seedHarness, catalogSeed } from './fixtures.js';

// Quote #138 (CLAUDE.md "Quote sent to Sorting twice"): a screen with an
// out-of-date copy of a quote must not send its cards to Sorting again.

const QUOTE_ID = 'q-138';
const OPENED_AT = '2026-11-27T21:52:51.000Z';

function quoteRow(o = {}) {
  return {
    id: QUOTE_ID, quote_number: 138, collection_name: 'Sam Rivera', customer_name: 'Sam Rivera',
    items: [{ id: 'i1', name: 'Blaziken - 192/182', game: 'Pokemon', price: 6, qty: 1, condition: 'Near Mint' }],
    offer_status: null, payout_amount: 4, paid_out: false, converted_to_catalog: false,
    created_at: OPENED_AT, updated_at: OPENED_AT, ...o,
  };
}

test.beforeEach(async ({ page }) => {
  await seedHarness(page, { seed: { ...catalogSeed([]), quotes: [quoteRow()] } });
  await page.goto('./');
  await page.locator('.tab', { hasText: 'Quote' }).click();
  // This screen opens the quote while it's still in progress...
  await page.locator('table tbody tr', { hasText: 'Sam Rivera' }).click();
  await expect(page.locator('.modal-head .name')).toContainText('Quote #138');
  // ...and meanwhile another device accepts it and sends the cards to Sorting.
  await page.evaluate(() => {
    const q = window.__HARNESS_DB__.quotes[0];
    q.offer_status = 'accepted_cash';
    q.converted_to_catalog = true;
    q.updated_at = '2026-11-28T18:45:00.000Z';
  });
  await page.locator('.field-group', { hasText: 'Offer status' }).locator('select').selectOption('accepted_cash');
  await page.getByRole('button', { name: 'Save' }).click();
});

test('saving an out-of-date copy asks first, and never sends the cards to Sorting again', async ({ page }) => {
  const confirm = page.locator('.modal', { hasText: 'Save over newer changes?' });
  await expect(confirm).toContainText('its cards were already sent to Sorting');
  await confirm.getByRole('button', { name: 'Confirm' }).click();

  await expect(page.getByText("so they weren't sent again")).toBeVisible();
  const db = await page.evaluate(() => window.__HARNESS_DB__);
  expect(db.sorting_queue).toHaveLength(0);
  expect(db.quotes[0]).toMatchObject({ offer_status: 'accepted_cash', converted_to_catalog: true });
});

test('cancelling leaves the quote screen open and saves nothing', async ({ page }) => {
  await page.locator('.modal', { hasText: 'Save over newer changes?' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.modal-head .name')).toContainText('Quote #138');
  const db = await page.evaluate(() => window.__HARNESS_DB__);
  expect(db.sorting_queue).toHaveLength(0);
  expect(db.quotes[0].updated_at).toBe('2026-11-28T18:45:00.000Z');
});
