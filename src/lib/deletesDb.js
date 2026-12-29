import { supabaseClient } from './supabase.js';
import { rowToCard, cardToRow } from './db.js';
import { rowToHistory } from './cardHistory.js';
import { runWrite } from './writeQueue.js';

// A deleted card as catalog_history kept it: the whole row at the moment it
// was deleted, minus pictures stored inside the row (phase22).
export function cardFromHistory(entry) {
  return rowToCard({ ...entry.changes, sku: entry.sku });
}

const SKUS_PER_REQUEST = 100;

// sku -> the card as it was when last deleted. A card that isn't found (or
// a failed load) is simply missing from the map.
export async function dbLoadDeletedCards(skus) {
  const found = new Map();
  for (let i = 0; i < skus.length; i += SKUS_PER_REQUEST) {
    const { data, error } = await supabaseClient.from('catalog_history').select('*')
      .eq('action', 'delete').in('sku', skus.slice(i, i + SKUS_PER_REQUEST))
      .order('changed_at', { ascending: false }).limit(1000);
    if (error) continue;
    for (const entry of (data || []).map(rowToHistory)) {
      if (!found.has(entry.sku)) found.set(entry.sku, cardFromHistory(entry));
    }
  }
  return found;
}

// Puts deleted cards back whole. A SKU that's already in the catalog is left
// alone, so a second restore (or a replay from the retry queue) can't undo
// changes made since the first one.
export async function dbRestoreCards(cards, toast) {
  return runWrite({
    table: 'catalog', action: 'upsert', rows: cards.map(cardToRow), onConflict: 'sku', ignoreDuplicates: true,
    label: cards.length === 1 ? `Restoring ${cards[0].name}` : `Restoring ${cards.length} items`,
  }, (msg) => toast(msg, true));
}
