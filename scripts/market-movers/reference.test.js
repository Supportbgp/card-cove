import { describe, it, expect } from 'vitest';
import { appRarity, referencePrices, referenceRows, setsToRead } from './reference.js';

// Shapes copied from real TCGCSV responses (2026-12-27).
const ext = (number, rarity) => [{ name: 'Number', value: number }, { name: 'Rarity', value: rarity }];

describe('appRarity', () => {
  it("uses the app's rarity names", () => {
    expect(appRarity('One Piece', 'SEC')).toBe('Secret Rare');
    expect(appRarity('One Piece', 'PR')).toBe('Promo');
    expect(appRarity('Riftbound', 'Showcase')).toBe('Showcase');
    expect(appRarity('Riftbound', 'None')).toBe('');
    expect(appRarity('Gundam', 'Legend Rare')).toBe('Legend Rare');
  });

  it("drops Gundam's alternate-art plus signs", () => {
    expect(appRarity('Gundam', 'LR++')).toBe('Legend Rare');
    expect(appRarity('Gundam', 'C+')).toBe('Common');
  });

  it('reads SP and Manga prints from the name', () => {
    expect(appRarity('One Piece', 'SEC', 'Sanji (SP)')).toBe('Special Rare');
    expect(appRarity('One Piece', 'SR', 'Marshall.D.Teach (093) (Manga)')).toBe('Manga Rare');
    expect(appRarity('Gundam', 'Rare', 'Char Aznable (SP)')).toBe('Special');
  });
});

describe('referencePrices', () => {
  it('prefers the plain finish, then market over listing prices', () => {
    const prices = referencePrices({ results: [
      { productId: 1, subTypeName: 'Foil', marketPrice: 9 },
      { productId: 1, subTypeName: 'Normal', marketPrice: 2.499 },
      { productId: 2, subTypeName: 'Normal', marketPrice: null, midPrice: null, lowPrice: null },
      { productId: 2, subTypeName: 'Foil', marketPrice: null, midPrice: 4 },
      { productId: 3, subTypeName: 'Normal', marketPrice: null, midPrice: null, lowPrice: null },
    ] });
    expect([...prices]).toEqual([[1, 2.5], [2, 4], [3, null]]);
    expect(referencePrices(null).size).toBe(0);
  });
});

describe('setsToRead', () => {
  it('reads only sets that are new, changed, or have more priced products', () => {
    const groups = [1, 2, 3, 4].map(groupId => ({ groupId, modifiedOn: 'B' }));
    const stored = [
      { id: 1, modified_on: 'B', priced_products: 10 },
      { id: 2, modified_on: 'A', priced_products: 10 },
      { id: 3, modified_on: 'B', priced_products: 9 },
    ];
    expect(setsToRead(groups, stored, () => 10).map(g => g.groupId)).toEqual([2, 3, 4]);
  });
});

describe('referenceRows', () => {
  it('keeps single cards only, with the day\'s price', () => {
    const products = [
      { productId: 7, name: 'Usopp', imageCount: 1, extendedData: ext('EB06-042', 'C') },
      { productId: 8, name: 'Booster Box', extendedData: [] },
      { productId: 9, name: 'Nami', imageCount: 0, extendedData: ext('EB06-043', 'R') },
    ];
    expect(referenceRows(products, 'One Piece', new Map([[7, 0.5]]))).toEqual([
      { id: 7, name: 'Usopp', number: 'EB06-042', rarity: 'Common', price: 0.5, has_picture: true },
      { id: 9, name: 'Nami', number: 'EB06-043', rarity: 'Rare', price: null, has_picture: false },
    ]);
  });
});
