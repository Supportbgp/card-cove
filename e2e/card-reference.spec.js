import { test, expect } from '@playwright/test';
import { seedHarness, catalogSeed } from './fixtures.js';

// One Piece, Riftbound and Gundam searches read our own copy of
// TCGplayer's catalog (card_reference) instead of an outside site.
const nami = {
  id: 111, name: 'Nami (Alternate Art)', number: 'OP13-016', set_name: 'OP13: Carrying On His Will',
  rarity: 'Rare', price: 42.5, basis: 'number',
};

test('picking a One Piece result on a quote fills Set, Number, Rarity, price and the listing link', async ({ page }) => {
  await page.route('https://tcgplayer-cdn.tcgplayer.com/**', route => route.fulfill({ status: 200, contentType: 'image/jpeg', body: '' }));
  await seedHarness(page, { seed: catalogSeed([]) });
  await page.addInitScript((rows) => { window.__HARNESS_RPC__ = { card_reference_search: rows }; }, [nami]);
  await page.goto('./');
  await page.locator('.tab', { hasText: 'Quote' }).click();
  await page.getByRole('button', { name: '+ New Quote' }).click();
  await page.getByPlaceholder('e.g. Jake binder proposal').fill('Walk-in');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('button', { name: '+ Add card manually' }).click();

  const row = page.locator('.modal .scan-row').first();
  await row.getByPlaceholder('Card name').fill('Nami');
  await row.locator('select').first().selectOption('One Piece');
  await row.getByRole('button', { name: 'Find price' }).click();

  const result = row.locator('.img-candidates img');
  await expect(result).toHaveAttribute('src', /product\/111_200w\.jpg$/);
  await result.click({ force: true });
  await expect(row.getByPlaceholder('Set')).toHaveValue('OP13: Carrying On His Will');
  await expect(row.getByPlaceholder('Number')).toHaveValue('OP13-016');
  await expect(row.getByRole('link', { name: /Check live TCGPlayer listing/ })).toHaveAttribute('href', 'https://www.tcgplayer.com/product/111');
});
