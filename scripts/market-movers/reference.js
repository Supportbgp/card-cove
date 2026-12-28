// Card reference (CLAUDE.md "Card reference: our own copy"): the pure parts
// of keeping card_reference in step with TCGCSV, tested by
// reference.test.js. run.js does the downloading and writing.

import { productNumber } from './lib.js';

// TCGplayer category id -> the app's game name.
export const REFERENCE_GAMES = { 68: 'One Piece', 86: 'Gundam', 89: 'Riftbound' };

// TCGplayer's rarity names -> the app's (RARITY_OPTIONS_BY_GAME). Anything
// not listed is already the same in both. Gundam's "LR+"/"LR++" are
// alternate arts of an LR: the card's name says so.
const RARITY = {
  'One Piece': {
    C: 'Common', UC: 'Uncommon', R: 'Rare', SR: 'Super Rare', SEC: 'Secret Rare', L: 'Leader',
    SP: 'Special Rare', TR: 'Treasure Rare', MR: 'Manga Rare', PR: 'Promo',
  },
  Gundam: { C: 'Common', U: 'Uncommon', R: 'Rare', LR: 'Legend Rare', SP: 'Special', P: 'Promo' },
  Riftbound: { None: '' },
};

export function appRarity(game, raw, name = '') {
  // TCGplayer keeps the base card's rarity on these prints.
  if (game === 'One Piece' && /\(Manga\)/i.test(name)) return 'Manga Rare';
  if (/\(SP\)/i.test(name)) {
    if (game === 'One Piece') return 'Special Rare';
    if (game === 'Gundam') return 'Special';
  }
  const value = String(raw ?? '').trim().replace(/\+{1,2}$/, '');
  return RARITY[game]?.[value] ?? value;
}

// One set's prices file -> Map(product id -> Near Mint price). The plain
// finish when there is one, else foil; the market price (recent sales), else
// the listings' middle or lowest.
export function referencePrices(json) {
  const best = new Map();
  for (const r of Array.isArray(json?.results) ? json.results : []) {
    if (!r?.productId) continue;
    const price = [r.marketPrice, r.midPrice, r.lowPrice].find(p => typeof p === 'number' && p > 0) ?? null;
    const seen = best.get(r.productId);
    const plain = r.subTypeName === 'Normal';
    if (!seen || (seen.price == null && price != null) || (plain && !seen.plain && price != null)) {
      best.set(r.productId, { price, plain });
    }
  }
  return new Map([...best].map(([id, b]) => [id, b.price == null ? null : Math.round(b.price * 100) / 100]));
}

// The sets worth reading again: new, changed on TCGplayer, or with more
// priced products than last time. Everything else only needs its prices.
export function setsToRead(groups, stored, pricedCount) {
  const known = new Map(stored.map(s => [s.id, s]));
  return groups.filter((g) => {
    const s = known.get(g.groupId);
    return !s || s.modified_on !== String(g.modifiedOn ?? '') || pricedCount(g.groupId) > s.priced_products;
  });
}

// A set's products as card_reference rows. Sealed products have no card
// number, which is how they're left out.
export function referenceRows(products, game, prices) {
  const rows = [];
  for (const p of products) {
    const name = String(p?.name ?? '').trim();
    const number = productNumber(p);
    if (!p?.productId || !name || !number) continue;
    const rarity = (p.extendedData || []).find(e => e?.name === 'Rarity')?.value;
    rows.push({
      id: p.productId, name, number, rarity: appRarity(game, rarity, name), price: prices.get(p.productId) ?? null,
      has_picture: p.imageCount !== 0,
    });
  }
  return rows;
}
