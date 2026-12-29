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

// sku -> the card as the database has it now. Missing if it couldn't be read.
export async function dbLoadCardsBySku(skus) {
  const found = new Map();
  for (let i = 0; i < skus.length; i += SKUS_PER_REQUEST) {
    const { data } = await supabaseClient.from('catalog').select('*').in('sku', skus.slice(i, i + SKUS_PER_REQUEST));
    for (const row of data || []) found.set(row.sku, rowToCard(row));
  }
  return found;
}

async function goneIds(table, ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  const gone = new Set();
  for (let i = 0; i < wanted.length; i += SKUS_PER_REQUEST) {
    const chunk = wanted.slice(i, i + SKUS_PER_REQUEST);
    const { data, error } = await supabaseClient.from(table).select('id').in('id', chunk);
    if (error) continue; // unknown isn't gone: keep the links
    const found = new Set((data || []).map(r => r.id));
    for (const id of chunk) if (!found.has(id)) gone.add(id);
  }
  return gone;
}

// A quote or opening deleted since would make the database refuse the card,
// so a link to one that's gone is dropped. Asked of the database, not this
// device's lists: openings get no live updates, so a new one may be missing.
export async function dropDeadLinks(cards) {
  const [quotes, openings] = await Promise.all([
    goneIds('quotes', cards.map(c => c.sourceQuoteId)),
    goneIds('openings', cards.map(c => c.sourceOpeningId)),
  ]);
  return cards.map(c => ({
    ...c,
    sourceQuoteId: quotes.has(c.sourceQuoteId) ? null : c.sourceQuoteId,
    sourceOpeningId: openings.has(c.sourceOpeningId) ? null : c.sourceOpeningId,
  }));
}
