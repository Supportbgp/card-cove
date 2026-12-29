// Deleting cards and putting them back (docs/history.md "Undo and restore
// deleted cards"). Pure helpers: what a delete would leave behind, and
// which history entries can be restored.

const norm = (v) => String(v || '').trim().toLowerCase();

// Copies of the same card, whatever their condition, binder or price. A
// graded slab isn't a copy of the raw card.
export function sameCardKey(c) {
  return [c.itemType, c.game, c.name, c.set].map(norm).join('|');
}

const inStock = (c) => !c.sold && Number(c.qty) > 0;

function groupByCard(cards) {
  const groups = new Map();
  for (const c of cards) {
    const key = sameCardKey(c);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return groups;
}

// What's left in stock after deleting `cards`:
//   allCopies: names with 2 or more entries selected and none left. This is
//     how a clean-up of duplicates wiped 70 cards out of the catalog.
//   onlyCopies: names whose single entry is selected.
export function deleteImpact(cards, catalog) {
  const going = new Set(cards.map(c => c.sku));
  const staying = new Set(catalog.filter(c => inStock(c) && !going.has(c.sku)).map(sameCardKey));
  const allCopies = [];
  const onlyCopies = [];
  for (const [key, group] of groupByCard(cards.filter(inStock))) {
    if (staying.has(key)) continue;
    (group.length > 1 ? allCopies : onlyCopies).push(group[0].name);
  }
  return { allCopies, onlyCopies };
}

// Before restoring: cards that already have a copy in the catalog, sold or
// not (changing a SKU logs a delete of the old one, and the renamed card may
// have sold since), and cards picked more than once (both deleted copies of
// a duplicate). An unsold copy is named before a sold one.
export function restoreOverlap(cards, catalog) {
  const copies = new Map();
  for (const c of catalog) {
    const known = copies.get(sameCardKey(c));
    if (!known || (!inStock(known) && inStock(c))) copies.set(sameCardKey(c), c);
  }
  const alreadyHere = [];
  const pickedTwice = [];
  for (const [key, group] of groupByCard(cards)) {
    const match = copies.get(key);
    const where = match && (inStock(match) ? match.location : 'sold');
    if (match) alreadyHere.push(where ? `${match.name} (${where})` : match.name);
    if (group.length > 1) pickedTwice.push(group[0].name);
  }
  return { alreadyHere, pickedTwice };
}

export function listNames(names, max = 4) {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

// The latest delete of each card in a newest-first history list. Only that
// one can be restored; an older delete of the same SKU is out of date.
export function latestDeleteIds(entries) {
  const seen = new Set();
  const ids = new Set();
  for (const e of entries) {
    if (e.action !== 'delete' || seen.has(e.sku)) continue;
    seen.add(e.sku);
    ids.add(e.id);
  }
  return ids;
}
