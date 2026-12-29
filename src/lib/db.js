import { supabaseClient } from './supabase.js';
import { normalizeCard, DEFAULT_CONDITION_MULTIPLIERS } from './cardUtils.js';
import { DEFAULT_QUOTE_TIER_PCTS } from './quoteUtils.js';
import { DEFAULT_PRICE_TRACKING } from './priceAlertUtils.js';
import { rowToWant, wantToRow } from './wantList.js';
import { runWrite, pendingWriteCount } from './writeQueue.js';
import { rowToHistory } from './cardHistory.js';
import { rowToMetaCard, rowToHotCard, hotCardToRow, rowToPriceMover, rowToMarketMover } from './hotCards.js';

// Supabase/PostgREST caps a bare `.select()` at the project's configured
// Max Rows (1000 by default) — past that point a table's real total is
// silently truncated to that cap, with no error surfaced anywhere. Worse:
// without an explicit ORDER BY, which specific rows land inside that
// truncated window isn't guaranteed stable between requests, so a
// different arbitrary subset can come back next load even with nothing
// changed — looking exactly like a just-deleted row "reappearing," when
// it's really a different, previously-unfetched row now inside the
// window (this actually happened once the real catalog crossed 1000 rows
// — deletions looked like they were being undone because the visible
// count was pinned at the 1000-row cap, not because anything was
// un-deleted). Every full-table read in this file goes through this
// helper instead of trusting one bare `.select()` to have returned
// everything: it pages through with a stable ORDER BY (on a real,
// ideally-unique column) until a page comes back short of a full page.
const FETCH_PAGE_SIZE = 1000;

export async function fetchAllRows(table, orderColumn, { ascending = true, filter, columns = '*' } = {}) {
  const rows = [];
  let from = 0;
  for (;;) {
    let query = supabaseClient.from(table).select(columns).order(orderColumn, { ascending });
    if (filter) query = filter(query);
    const { data, error } = await query.range(from, from + FETCH_PAGE_SIZE - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < FETCH_PAGE_SIZE) break;
    from += FETCH_PAGE_SIZE;
  }
  return { data: rows, error: null };
}

export function rowToCard(r) {
  return normalizeCard({
    sku: r.sku, name: r.name, set: r.set_name, game: r.game, condition: r.condition,
    printing: r.printing, rarity: r.rarity, qty: r.qty, price: r.price, notes: r.notes,
    imageUrl: r.image_data ? "local" : (r.image_url || ""),
    imageData: r.image_data || "",
    itemType: r.item_type, grader: r.grader, grade: r.grade, certNumber: r.cert_number,
    sold: r.sold, sourceUrl: r.source_url, location: r.location,
    lastUpdated: r.last_updated ? new Date(r.last_updated).getTime() : Date.now(),
    posSynced: r.pos_synced, tcgplayerSynced: r.tcgplayer_synced, collectrSynced: r.collectr_synced,
    posChannel: r.pos_channel, tcgplayerChannel: r.tcgplayer_channel, collectrChannel: r.collectr_channel,
    basePrice: r.base_price,
    cost: r.cost,
    sourceQuoteId: r.source_quote_id || null,
    sourceOpeningId: r.source_opening_id || null,
    photoUrl: r.photo_data ? "local" : (r.photo_url || ""),
    photoData: r.photo_data || "",
    activeImage: r.active_image,
  });
}

export function cardToRow(c) {
  const row = {
    sku: c.sku, name: c.name, set_name: c.set, game: c.game, condition: c.condition,
    printing: c.printing, rarity: c.rarity, qty: c.qty, price: c.price, notes: c.notes,
    image_url: (c.imageUrl && c.imageUrl.startsWith('http')) ? c.imageUrl : '',
    image_data: c.imageUrl === 'local' ? (c.imageData || '') : '',
    item_type: c.itemType, grader: c.grader, grade: c.grade, cert_number: c.certNumber,
    sold: c.sold, source_url: c.sourceUrl, location: c.location,
    last_updated: new Date(c.lastUpdated).toISOString(),
    pos_synced: !!c.posSynced, tcgplayer_synced: !!c.tcgplayerSynced, collectr_synced: !!c.collectrSynced,
    pos_channel: c.posChannel !== false, tcgplayer_channel: c.tcgplayerChannel !== false, collectr_channel: c.collectrChannel !== false,
    base_price: c.basePrice ?? null,
    cost: c.cost ?? null,
    photo_url: (c.photoUrl && c.photoUrl.startsWith('http')) ? c.photoUrl : '',
    photo_data: c.photoUrl === 'local' ? (c.photoData || '') : '',
    active_image: c.activeImage === 'stock' ? 'stock' : 'photo',
  };
  // Only sent when there is a link (phase16_catalog_source_quote.sql). An
  // upsert leaves an omitted column as it was, so editing an item never
  // clears its link, and saving any other item keeps working even before
  // the migration has been run.
  if (c.sourceQuoteId) row.source_quote_id = c.sourceQuoteId;
  // Same for the opening a card was pulled in (phase24_openings.sql).
  if (c.sourceOpeningId) row.source_opening_id = c.sourceOpeningId;
  return row;
}

export function rowToTicket(r) {
  return {
    id: r.id, sku: r.sku, name: r.name, set: r.set_name, condition: r.condition, printing: r.printing,
    price: r.price, qtySold: r.qty_sold, timestamp: new Date(r.ts).getTime(),
    posDone: r.pos_done, tcgplayerDone: r.tcgplayer_done, collectrDone: r.collectr_done,
    posChannel: r.pos_channel, tcgplayerChannel: r.tcgplayer_channel, collectrChannel: r.collectr_channel,
    kind: r.kind === 'loss' ? 'loss' : 'sale',
  };
}

function ticketToRow(t) {
  const row = {
    id: t.id, sku: t.sku, name: t.name, set_name: t.set, condition: t.condition, printing: t.printing,
    price: t.price, qty_sold: t.qtySold, ts: new Date(t.timestamp).toISOString(),
    pos_done: t.posDone, tcgplayer_done: t.tcgplayerDone, collectr_done: t.collectrDone,
    pos_channel: t.posChannel !== false, tcgplayer_channel: t.tcgplayerChannel !== false, collectr_channel: t.collectrChannel !== false,
  };
  // Only a lost/stolen card's ticket says so (phase17); a sale relies on the
  // column's 'sale' default, so selling still works before that migration.
  if (t.kind === 'loss') row.kind = 'loss';
  return row;
}

export async function dbLoadAll(toast) {
  const { data: catRows, error: catErr } = await fetchAllRows('catalog', 'sku');
  let catalog = [];
  if (catErr) toast('Failed to load catalog: ' + catErr.message, true);
  else catalog = (catRows || []).map(rowToCard);

  const { data: qRows, error: qErr } = await fetchAllRows('sync_queue', 'id');
  let queue = [];
  if (qErr) toast('Failed to load sync queue: ' + qErr.message, true);
  else queue = (qRows || []).map(rowToTicket);

  return { catalog, queue };
}

// Catalog writes go through writeQueue.js: a save that can't reach the
// database is kept on this device and retried (CLAUDE.md "Change history
// and safer saves"). `toast` only hears about a failure that won't be
// retried; queued saves are announced by useWriteQueue.
const reportTo = (toast) => (msg) => toast(msg, true);

// The whole row. Only for a card that's new to the database (Add item, a
// duplicate, a quote's card placed from Sorting, an import). An existing
// card is saved with dbSaveCardChanges, so a device with an out-of-date copy
// can't put back fields it didn't change.
export async function dbUpsertCard(card, toast) {
  await runWrite({ table: 'catalog', action: 'upsert', rows: [cardToRow(card)], label: `Saving ${card.name}` }, reportTo(toast));
}

export async function dbUpsertCards(cards, toast) {
  if (!cards.length) return { ok: true, queued: false };
  return runWrite({ table: 'catalog', action: 'upsert', rows: cards.map(cardToRow), label: `Saving ${cards.length} item(s)` }, reportTo(toast));
}

function sameValue(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  return JSON.stringify(a) === JSON.stringify(b);
}

// The catalog columns that differ between two versions of a card, or null
// when nothing but the timestamp changed.
export function cardRowChanges(before, after) {
  const a = cardToRow(before);
  const b = cardToRow(after);
  const diff = {};
  for (const [col, val] of Object.entries(b)) {
    if (col === 'sku' || col === 'last_updated') continue;
    if (!sameValue(a[col], val)) diff[col] = val;
  }
  if (!Object.keys(diff).length) return null;
  diff.last_updated = b.last_updated;
  return diff;
}

// Saves an existing card by sending only what changed between `before`
// (the copy the change was made from) and `after`. Two devices editing
// different fields of the same card no longer undo each other, and a tab
// left open with an old copy can't move a card back to its old binder.
export async function dbSaveCardChanges(before, after, toast) {
  if (!before) return dbUpsertCard(after, toast);
  const values = cardRowChanges(before, after);
  if (!values) return;
  await runWrite({ table: 'catalog', action: 'update', values, match: { sku: after.sku }, label: `Saving ${after.name}` }, reportTo(toast));
}

// A few at a time: a Merge import can change hundreds of cards, and each is
// its own request. Every pair is a different card, so order between them
// doesn't matter (the retry queue still keeps any that wait in order).
const SAVE_CHANGES_CONCURRENCY = 6;

export async function dbSaveCardsChanges(pairs, toast) {
  let next = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const { before, after } = pairs[next++];
      await dbSaveCardChanges(before, after, toast);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SAVE_CHANGES_CONCURRENCY, pairs.length) }, worker));
}

export async function dbDeleteCard(sku, toast) {
  await runWrite({ table: 'catalog', action: 'delete', match: { sku }, label: 'Deleting an item' }, reportTo(toast));
}

// Returns { ok, queued }, so the caller can tell a refused delete apart.
export async function dbDeleteCards(skus, toast) {
  const list = Array.from(skus);
  if (!list.length) return { ok: true, queued: false };
  return runWrite({ table: 'catalog', action: 'delete', matchIn: { column: 'sku', values: list }, label: `Deleting ${list.length} item(s)` }, reportTo(toast));
}

export async function dbClearCatalog(toast) {
  const { error } = await supabaseClient.from('catalog').delete().neq('sku', '__never__');
  if (error) toast('Clear failed: ' + error.message, true);
}

export async function dbInsertTicket(ticket, toast) {
  const { error } = await supabaseClient.from('sync_queue').insert(ticketToRow(ticket));
  if (error) toast('Sync ticket failed: ' + error.message, true);
}

// An upsert on the ticket's own id, so replaying it from the retry queue
// can't add a second ticket.
export async function dbInsertTickets(tickets, toast) {
  if (!tickets.length) return;
  await runWrite({
    table: 'sync_queue', action: 'upsert', rows: tickets.map(ticketToRow), onConflict: 'id', ignoreDuplicates: true,
    label: 'Saving the Sync Queue ticket',
  }, reportTo(toast));
}

export async function dbDeleteTickets(ids, toast) {
  if (!ids.length) return;
  await runWrite({ table: 'sync_queue', action: 'delete', matchIn: { column: 'id', values: ids }, label: 'Removing the Sync Queue ticket' }, reportTo(toast));
}

// Undo support: removes the sales row written by the same sell action as a
// ticket. There's no link column between the two tables — every sell path
// (handleBatchSell/handleSellPartial/Edit's Mark as sold) stamps the ticket's
// `ts` and the sale's `sold_at` from the same timestamp, and the sync_queue
// backfill copied `ts` into `sold_at` too, so sku + that timestamp
// identifies the pair without a migration. Returns how many rows were
// removed (0 if the sale was edited to a different date in Reports, or
// never existed), so the caller can say so instead of claiming success.
export async function dbDeleteSaleForTicket(ticket, toast) {
  // While saves are waiting (this sale's own insert may be one of them),
  // the delete waits behind them too, so it can't run first and miss it.
  // The count isn't known until it goes through, so it's taken as found.
  if (pendingWriteCount()) {
    await runWrite({
      table: 'sales', action: 'delete', label: 'Removing the sale from Reports',
      match: { sku: ticket.sku, sold_at: new Date(ticket.timestamp).toISOString() },
    }, reportTo(toast));
    return 1;
  }
  const { data, error } = await supabaseClient.from('sales').delete()
    .eq('sku', ticket.sku)
    .eq('sold_at', new Date(ticket.timestamp).toISOString())
    .select('id');
  if (error) { toast('Removing sales record failed: ' + error.message, true); return 0; }
  return (data || []).length;
}

// One row per Mark Sold event (see phase12_sales_history.sql) — written
// alongside the sync_queue ticket, not instead of it; the two tables track
// different things (in-flight cross-platform cleanup vs. a durable sales
// record) and have different lifetimes (a ticket gets deleted once every
// platform's synced; a sale row never does).
function saleToRow(s) {
  const row = {
    sku: s.sku, name: s.name, game: s.game, condition: s.condition,
    qty_sold: s.qtySold, sale_price: s.salePrice, cost: s.cost ?? null,
    sold_at: new Date(s.soldAt).toISOString(),
  };
  // Only sent when set, so an Edit Sale keeps a refund and a new sale needs
  // no phase17 column; dbSetSaleRefunded is what sets or clears it.
  if (s.refundedAt) row.refunded_at = new Date(s.refundedAt).toISOString();
  return row;
}

function newId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
}

// Each sale gets its id here, not from the database, so replaying it from
// the retry queue can't record the same sale twice.
export async function dbInsertSales(sales, toast) {
  if (!sales.length) return;
  const rows = sales.map(s => ({ id: s.id || newId(), ...saleToRow(s) }));
  await runWrite({
    table: 'sales', action: 'upsert', rows, onConflict: 'id', ignoreDuplicates: true, label: 'Saving the sale for Reports',
  }, reportTo(toast));
}

// Corrects a past sale (a typo'd Name/Condition/Qty, a wrong Price/Cost, a
// misrecorded Sold date) from the Reports tab's own drill-down — the Edit
// Sale action. `sales` is deliberately described elsewhere in this app
// (phase12_sales_history.sql's own header comment) as "append-only, never
// updated or deleted"; that was about the app never silently rewriting a
// sale on its own (e.g. when the source catalog row later changes), not a
// hard rule against a staff member fixing a mistake they typed in by hand —
// the table's own RLS policy already grants `authenticated` full update
// access, so this needed no migration. Reuses `saleToRow` so an edit is
// mapped onto the same columns an insert already uses.
// Through the retry queue, so it can't run ahead of the sale's own insert.
export async function dbUpdateSale(sale, toast) {
  await runWrite({ table: 'sales', action: 'update', values: saleToRow(sale), match: { id: sale.id }, label: 'Updating the sale' }, reportTo(toast));
}

export function rowToSale(r) {
  return {
    id: r.id, sku: r.sku, name: r.name, game: r.game, condition: r.condition,
    qtySold: r.qty_sold, salePrice: r.sale_price, cost: r.cost,
    soldAt: r.sold_at ? new Date(r.sold_at).getTime() : Date.now(),
    refundedAt: r.refunded_at ? new Date(r.refunded_at).getTime() : null,
  };
}

// Deliberately NOT part of dbLoadAll's eager, always-on-sign-in load —
// unlike catalog/sync_queue/quotes/sorting_queue, `sales` only ever grows
// (every Mark Sold event adds a row, forever) with no natural cap the way
// an in-flight queue has, so pulling the whole table into memory on every
// app load doesn't scale the way it does for those. The Reports tab fetches
// just the date range it's actually showing, on demand. Still goes through
// fetchAllRows so a wide range (e.g. "this year") pages past 1000 rows
// correctly instead of silently truncating (see CLAUDE.md's "Known
// constraints" section on the original full-table-read bug this app
// already hit once).
export async function dbLoadSales(fromISO, toISO, toast) {
  const { data, error } = await fetchAllRows('sales', 'sold_at', {
    filter: (q) => q.gte('sold_at', fromISO).lt('sold_at', toISO),
  });
  if (error) { toast('Failed to load sales: ' + error.message, true); return []; }
  return (data || []).map(rowToSale);
}

// A card's own past sales, newest first, for "Report lost / stolen" on a
// card that was sold and then lost in shipment (pick which sale).
export async function dbLoadSalesForSku(sku, toast) {
  const { data, error } = await supabaseClient.from('sales').select('*')
    .eq('sku', sku).order('sold_at', { ascending: false }).limit(50);
  if (error) { toast('Failed to load this card\'s sales: ' + error.message, true); return []; }
  return (data || []).map(rowToSale);
}

// Marks a sale refunded (refundedAt = a time) or not (null): a refunded sale
// drops out of Reports' revenue/cost/units (see computeSalesReport).
export async function dbSetSaleRefunded(id, refundedAt, toast) {
  await runWrite({
    table: 'sales', action: 'update', match: { id }, label: 'Updating the sale',
    values: { refunded_at: refundedAt ? new Date(refundedAt).toISOString() : null },
  }, reportTo(toast));
}

// --- Lost / stolen cards (inventory_losses, phase17) ----------------------

export function rowToLoss(r) {
  return {
    id: r.id, sku: r.sku, name: r.name || '', game: r.game || '', condition: r.condition || '',
    qty: r.qty || 1, costEach: r.cost_each == null ? null : Number(r.cost_each),
    lossAmount: Number(r.loss_amount) || 0, reason: r.reason || 'other', notes: r.notes || '',
    saleId: r.sale_id || null, refunded: !!r.refunded,
    occurredAt: r.occurred_at ? new Date(r.occurred_at).getTime() : Date.now(),
  };
}

function lossToRow(l) {
  return {
    sku: l.sku, name: l.name, game: l.game, condition: l.condition || '', qty: l.qty,
    cost_each: l.costEach, loss_amount: l.lossAmount, reason: l.reason, notes: l.notes || '',
    sale_id: l.saleId || null, refunded: !!l.refunded,
    occurred_at: new Date(l.occurredAt).toISOString(),
  };
}

// Returns the saved loss (with its id, for Undo), or null on failure.
export async function dbInsertLoss(loss, toast) {
  const { data, error } = await supabaseClient.from('inventory_losses').insert(lossToRow(loss)).select().single();
  if (error) { toast('Saving the loss failed: ' + error.message, true); return null; }
  return rowToLoss(data);
}

// The loss behind a "Lost / stolen" Sync Queue ticket: handleReportLoss
// stamps both with the same time, so sku + that time finds it (same idea as
// dbDeleteSaleForTicket). Null if it's gone (already undone in Reports).
export async function dbFindLossForTicket(ticket, toast) {
  const { data, error } = await supabaseClient.from('inventory_losses').select('*')
    .eq('sku', ticket.sku).eq('occurred_at', new Date(ticket.timestamp).toISOString()).limit(1);
  if (error) { toast('Failed to find the loss: ' + error.message, true); return null; }
  return data && data.length ? rowToLoss(data[0]) : null;
}

export async function dbDeleteLoss(id, toast) {
  const { error } = await supabaseClient.from('inventory_losses').delete().eq('id', id);
  if (error) toast('Removing the loss failed: ' + error.message, true);
}

// Same on-demand, date-range-only load as dbLoadSales (losses only grow too).
export async function dbLoadLosses(fromISO, toISO, toast) {
  const { data, error } = await fetchAllRows('inventory_losses', 'occurred_at', {
    filter: (q) => q.gte('occurred_at', fromISO).lt('occurred_at', toISO),
  });
  if (error) { toast('Failed to load losses: ' + error.message, true); return []; }
  return (data || []).map(rowToLoss);
}

const TICKET_STAMP_COLUMNS = { posDone: 'pos_done', tcgplayerDone: 'tcgplayer_done', collectrDone: 'collectr_done' };

export async function dbUpdateTicketStamp(id, field, value, toast) {
  const col = TICKET_STAMP_COLUMNS[field];
  await runWrite({ table: 'sync_queue', action: 'update', values: { [col]: value }, match: { id }, label: 'Saving the Sync Queue stamp' }, reportTo(toast));
}

const PLATFORM_STATUS_COLUMNS = { posSynced: 'pos_synced', tcgplayerSynced: 'tcgplayer_synced', collectrSynced: 'collectr_synced' };

export async function dbUpdatePlatformStatus(sku, field, value, toast) {
  const col = PLATFORM_STATUS_COLUMNS[field];
  await runWrite({ table: 'catalog', action: 'update', values: { [col]: value }, match: { sku }, label: 'Saving the status chip' }, reportTo(toast));
}

export async function dbClearQueue(toast) {
  const { error } = await supabaseClient.from('sync_queue').delete().neq('id', '__never__');
  if (error) toast('Clear failed: ' + error.message, true);
}

// Condition-multiplier settings — a singleton row (id=1), created by the
// migration. Falls back to the app's own defaults if the row is somehow
// missing rather than failing the whole settings load.
export async function dbLoadSettings(toast) {
  const { data, error } = await supabaseClient.from('store_settings').select('*').eq('id', 1).maybeSingle();
  if (error) {
    toast('Failed to load settings: ' + error.message, true);
    return { ...DEFAULT_CONDITION_MULTIPLIERS };
  }
  if (!data) return { ...DEFAULT_CONDITION_MULTIPLIERS };
  return { LP: data.lp_pct, MP: data.mp_pct, HP: data.hp_pct, DMG: data.dmg_pct };
}

export async function dbSaveSettings(multipliers, toast) {
  const { error } = await supabaseClient.from('store_settings').update({
    lp_pct: multipliers.LP, mp_pct: multipliers.MP, hp_pct: multipliers.HP, dmg_pct: multipliers.DMG,
    updated_at: new Date().toISOString(),
  }).eq('id', 1);
  if (error) toast('Failed to save settings: ' + error.message, true);
}

// Price-spike alerts — written by the daily price-check Edge Function, read
// and acknowledged here (see priceAlertUtils.js). Only unacknowledged alerts
// are loaded: a dismissed alert is kept in the table as history (never
// deleted), but nothing in the app shows it anymore.
export function rowToPriceAlert(r) {
  return {
    id: r.id,
    sku: r.sku,
    name: r.name || '',
    game: r.game || '',
    previousPrice: r.previous_price != null ? Number(r.previous_price) : null,
    newPrice: r.new_price != null ? Number(r.new_price) : null,
    pctChange: r.pct_change != null ? Number(r.pct_change) : null,
    detectedAt: r.detected_at,
    acknowledged: !!r.acknowledged,
    // The condition tier the market price was adjusted to, and the raw NM
    // price before that adjustment — both null on alerts raised before
    // condition-aware checking (those compared against NM directly).
    condition: r.condition || null,
    marketNmPrice: r.market_nm_price != null ? Number(r.market_nm_price) : null,
    // Which card the check compared against (phase15_price_alert_match.sql)
    // — null for an alert raised before those columns existed.
    match: r.matched_name
      ? {
        name: r.matched_name, set: r.matched_set || '', number: r.matched_number || '',
        image: r.matched_image || '', url: r.matched_url || '', basis: r.match_basis || '',
      }
      : null,
  };
}

export async function dbLoadPriceAlerts(toast) {
  const { data, error } = await fetchAllRows('price_alerts', 'detected_at', {
    ascending: false,
    filter: (q) => q.eq('acknowledged', false),
  });
  if (error) {
    toast('Failed to load price alerts: ' + error.message, true);
    return [];
  }
  return data.map(rowToPriceAlert);
}

export async function dbAcknowledgePriceAlerts(ids, toast) {
  if (!ids || !ids.length) return;
  const { error } = await supabaseClient.from('price_alerts').update({ acknowledged: true }).in('id', ids);
  if (error) toast('Failed to dismiss price alert: ' + error.message, true);
}

// price_tracking_settings — a singleton row (id=1), same pattern as
// store_settings/quote_settings. The daily price-check reads these same two
// columns, so a change here applies from its next run onward.
export async function dbLoadPriceTrackingSettings(toast) {
  const { data, error } = await supabaseClient.from('price_tracking_settings').select('*').eq('id', 1).maybeSingle();
  if (error) {
    toast('Failed to load price-alert settings: ' + error.message, true);
    return { ...DEFAULT_PRICE_TRACKING };
  }
  if (!data) return { ...DEFAULT_PRICE_TRACKING };
  return { floorPrice: Number(data.floor_price), spikePct: Number(data.spike_pct) };
}

export async function dbSavePriceTrackingSettings(settings, toast) {
  const { error } = await supabaseClient.from('price_tracking_settings').update({
    floor_price: settings.floorPrice, spike_pct: settings.spikePct,
    updated_at: new Date().toISOString(),
  }).eq('id', 1);
  if (error) toast('Failed to save price-alert settings: ' + error.message, true);
}

// Quote tab — one row is both a "collection" (in-progress) and, once
// offer_status is set, the finalized transaction record. items is a jsonb
// array, passed straight through untouched (supabase-js encodes/decodes
// jsonb columns transparently, same as any other column).
export function rowToQuote(r) {
  return {
    id: r.id,
    quoteNumber: r.quote_number,
    collectionName: r.collection_name,
    customerName: r.customer_name || '',
    customerId: r.customer_id || '',
    phone: r.phone || '',
    // Release Form intake fields (phase9_quote_intake_release.sql) —
    // hasExpectedPrice stays a real tri-state (null = not asked yet), not
    // coerced to false, since the paper form's Yes/No is genuinely unset
    // until staff actually asks the customer.
    customerEmail: r.customer_email || '',
    hasExpectedPrice: r.has_expected_price,
    expectedPriceAmount: r.expected_price_amount || '',
    intakeNotes: r.intake_notes || '',
    dateQuoted: r.date_quoted,
    employee: r.employee || '',
    timeTaken: r.time_taken || '',
    items: Array.isArray(r.items) ? r.items : [],
    offerStatus: r.offer_status || null,
    payoutAmount: r.payout_amount,
    paidOut: !!r.paid_out,
    // Guards against re-moving an already-accepted quote's items into
    // sorting_queue if it's saved again — the column is still named
    // converted_to_catalog in the DB (unchanged from before the Sorting
    // stage existed, to avoid an unnecessary migration on an already-run
    // one), but its real meaning today is "moved to Sorting", not "in
    // Catalog" — items land in sorting_queue at accept time now, not
    // Catalog directly. Renamed here at the JS boundary to match.
    movedToSorting: !!r.converted_to_catalog,
    createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
  };
}

function quoteToRow(q) {
  // id/quote_number are DB-generated (gen_random_uuid()/bigserial) — only
  // included when already assigned (an existing quote being updated), same
  // "don't guess a server-generated value" discipline as everywhere else
  // in this file.
  const row = {
    collection_name: q.collectionName,
    customer_name: q.customerName || null,
    customer_id: q.customerId || null,
    phone: q.phone || null,
    customer_email: q.customerEmail || null,
    has_expected_price: q.hasExpectedPrice ?? null,
    expected_price_amount: q.expectedPriceAmount || null,
    intake_notes: q.intakeNotes || null,
    employee: q.employee || null,
    time_taken: q.timeTaken || null,
    items: q.items || [],
    offer_status: q.offerStatus || null,
    payout_amount: q.payoutAmount ?? null,
    paid_out: !!q.paidOut,
    converted_to_catalog: !!q.movedToSorting,
    updated_at: new Date().toISOString(),
  };
  if (q.id) row.id = q.id;
  if (q.dateQuoted) row.date_quoted = q.dateQuoted;
  return row;
}

export async function dbLoadQuotes(toast) {
  const { data, error } = await fetchAllRows('quotes', 'created_at', { ascending: false });
  if (error) {
    toast('Failed to load quotes: ' + error.message, true);
    return [];
  }
  return (data || []).map(rowToQuote);
}

// Returns the saved quote (via .select().single()) rather than void, since
// a brand-new quote needs its DB-generated id/quote_number back to keep
// working with it — every other dbUpsert* in this file writes a
// client-assigned key, so this is the one exception to the usual shape.
export async function dbUpsertQuote(quote, toast) {
  const { data, error } = await supabaseClient.from('quotes').upsert(quoteToRow(quote)).select().single();
  if (error) {
    toast('Save failed: ' + error.message, true);
    return null;
  }
  return rowToQuote(data);
}

// One quote as it is in the database right now: the quote, false if it no
// longer exists (deleted elsewhere), or null if it couldn't be read. Used
// right before a save, so a screen with an out-of-date copy can't send its
// cards to Sorting twice (phase25_sorting_sent_guard.sql).
export async function dbLoadQuote(id) {
  const { data, error } = await supabaseClient.from('quotes').select('*').eq('id', id).maybeSingle();
  if (error) return null;
  return data ? rowToQuote(data) : false;
}

export async function dbDeleteQuote(id, toast) {
  const { error } = await supabaseClient.from('quotes').delete().eq('id', id);
  if (error) toast('Delete failed: ' + error.message, true);
}

// Quote tier-percentage settings — same singleton-row pattern as
// dbLoadSettings/dbSaveSettings above, kept in its own quote_settings row
// rather than bolted onto store_settings (a different concern: quoting, not
// Catalog condition pricing).
export async function dbLoadQuoteSettings(toast) {
  const { data, error } = await supabaseClient.from('quote_settings').select('*').eq('id', 1).maybeSingle();
  if (error) {
    toast('Failed to load quote settings: ' + error.message, true);
    return { ...DEFAULT_QUOTE_TIER_PCTS };
  }
  if (!data) return { ...DEFAULT_QUOTE_TIER_PCTS };
  return { tier1: data.tier1_pct, tier2: data.tier2_pct, tier3: data.tier3_pct };
}

export async function dbSaveQuoteSettings(tiers, toast) {
  const { error } = await supabaseClient.from('quote_settings').update({
    tier1_pct: tiers.tier1, tier2_pct: tiers.tier2, tier3_pct: tiers.tier3,
    updated_at: new Date().toISOString(),
  }).eq('id', 1);
  if (error) toast('Failed to save quote settings: ' + error.message, true);
}

// Sorting stage — items land here the moment a quote is Accepted, before
// staff pick a final destination (a real binder/case, or Bulk). One row
// per quote line item (its own qty carries over as one unit of work);
// deleted once sorted — the resulting Catalog row (or the incremented
// Bulk row) is the durable record, not this table. See
// phase10_sorting_bulk.sql.
export function rowToSortingItem(r) {
  return {
    id: r.id,
    quoteId: r.quote_id,
    quoteCollectionName: r.quote_collection_name || '',
    // Set instead of quoteId when the card was pulled in an opening
    // (phase24_openings.sql); quoteCollectionName then holds the opening's
    // label ("Opening #3: Surging Sparks Booster Box").
    openingId: r.opening_id || null,
    name: r.name || '',
    game: r.game || '',
    set: r.set || '',
    number: r.number || '',
    rarity: r.rarity || '',
    printing: r.printing || '',
    condition: r.condition || '',
    price: r.price,
    basePrice: r.base_price,
    cost: r.cost,
    qty: r.qty || 1,
    notes: r.notes || '',
    imageUrl: r.image_data ? 'local' : (r.image_url || ''),
    imageData: r.image_data || '',
    photoUrl: r.photo_data ? 'local' : (r.photo_url || ''),
    photoData: r.photo_data || '',
    activeImage: r.active_image === 'stock' ? 'stock' : 'photo',
    sourceUrl: r.source_url || '',
    createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
  };
}

function sortingItemToRow(s) {
  const row = {
    quote_id: s.quoteId || null,
    quote_collection_name: s.quoteCollectionName || '',
    name: s.name,
    game: s.game || null,
    set: s.set || null,
    number: s.number || null,
    rarity: s.rarity || null,
    printing: s.printing || null,
    condition: s.condition || null,
    price: s.price ?? null,
    base_price: s.basePrice ?? null,
    cost: s.cost ?? null,
    qty: s.qty || 1,
    notes: s.notes || null,
    image_url: (s.imageUrl && s.imageUrl.startsWith('http')) ? s.imageUrl : '',
    image_data: s.imageUrl === 'local' ? (s.imageData || '') : '',
    photo_url: (s.photoUrl && s.photoUrl.startsWith('http')) ? s.photoUrl : '',
    photo_data: s.photoUrl === 'local' ? (s.photoData || '') : '',
    active_image: s.activeImage === 'stock' ? 'stock' : 'photo',
    source_url: s.sourceUrl || '',
  };
  // Only sent when set, so accepting a quote keeps working even before
  // phase24_openings.sql has been run.
  if (s.openingId) row.opening_id = s.openingId;
  return row;
}

export async function dbLoadSortingQueue(toast) {
  const { data, error } = await fetchAllRows('sorting_queue', 'created_at');
  if (error) {
    toast('Failed to load sorting queue: ' + error.message, true);
    return [];
  }
  return (data || []).map(rowToSortingItem);
}

// Returns the inserted rows (via .select()) so the caller gets their
// DB-generated ids back immediately — same reasoning as dbUpsertQuote's
// .select().single(), just for a batch insert instead of one row.
export async function dbInsertSortingItems(items, toast) {
  if (!items.length) return [];
  const { data, error } = await supabaseClient.from('sorting_queue').insert(items.map(sortingItemToRow)).select();
  if (error) {
    toast('Failed to move items to sorting: ' + error.message, true);
    return [];
  }
  return (data || []).map(rowToSortingItem);
}

export async function dbDeleteSortingItem(id, toast) {
  const { error } = await supabaseClient.from('sorting_queue').delete().eq('id', id);
  if (error) toast('Delete failed: ' + error.message, true);
}

// Public binder lookup (QR-code page) — reads from catalog_public_view, a
// restricted view exposing only browsing-relevant columns for unauthenticated
// access. No session/login involved; see supabase/migrations for the view
// definition and its anon grant.
export async function dbLoadPublicBinder(location) {
  // catalog_public_view has no primary key column exposed (see
  // phase10_sorting_bulk.sql's column list) — `name` isn't unique, but is
  // good enough for stable-in-practice pagination here, and a single
  // physical binder crossing 1000 distinct rows is a defensive case, not
  // the actual reported bug (see fetchAllRows above for the real story).
  const { data, error } = await fetchAllRows('catalog_public_view', 'name', {
    filter: (q) => q.eq('location', location),
  });
  if (error) throw error;
  return (data || []).map(rowToPublicItem);
}

function rowToPublicItem(r) {
  return {
    name: r.name, set: r.set_name, game: r.game, condition: r.condition, printing: r.printing,
    itemType: r.item_type, grader: r.grader, grade: r.grade,
    qty: r.qty, price: r.price, location: r.location,
    imageUrl: r.image_data ? "local" : (r.image_url || ""),
    imageData: r.image_data || "",
    photoUrl: r.photo_data ? "local" : (r.photo_url || ""),
    photoData: r.photo_data || "",
    activeImage: r.active_image,
  };
}

// The names of the binders staff have made public (public_binder_list view,
// readable without a login). Used by the public pages to tell a binder
// that isn't shared apart from one that's just empty.
export async function dbLoadPublicBinderList() {
  const { data, error } = await fetchAllRows('public_binder_list', 'location');
  if (error) throw error;
  return (data || []).map(r => r.location);
}

// Everything in stock in the public binders, for the public stock page.
// Leaves out image_data/photo_data: those are inline images (often 50-150 KB
// each), too heavy to load for a whole shop at once on a phone. The page
// fetches them for the cards it actually shows (dbLoadPublicImages).
const PUBLIC_LIST_COLUMNS = 'name,set_name,game,condition,printing,item_type,grader,grade,qty,price,image_url,location,photo_url,active_image';

export async function dbLoadPublicStock() {
  const { data, error } = await fetchAllRows('catalog_public_view', 'name', { columns: PUBLIC_LIST_COLUMNS });
  if (error) throw error;
  return (data || []).map(rowToPublicItem);
}

// A row of the public view has no id, so items are matched back up by what
// a visitor can see of them.
export function publicItemKey(item) {
  return [item.name, item.location, item.set, item.condition, item.printing, item.grader, item.grade]
    .map(v => v || '').join('|');
}

// The inline images for the given items (the ones on screen). Returns a map
// of publicItemKey -> { imageUrl, imageData, photoUrl, photoData, activeImage }.
export async function dbLoadPublicImages(items) {
  const names = Array.from(new Set(items.map(i => i.name)));
  const locations = Array.from(new Set(items.map(i => i.location)));
  if (!names.length) return {};
  const { data, error } = await supabaseClient.from('catalog_public_view')
    .select('name,set_name,condition,printing,grader,grade,location,image_url,image_data,photo_url,photo_data,active_image')
    .in('name', names).in('location', locations);
  if (error) throw error;
  const out = {};
  for (const r of data || []) {
    const it = rowToPublicItem(r);
    out[publicItemKey(it)] = {
      imageUrl: it.imageUrl, imageData: it.imageData,
      photoUrl: it.photoUrl, photoData: it.photoData, activeImage: it.activeImage,
    };
  }
  return out;
}

// Staff side: which binders are public (public_binders table, staff only).
export async function dbLoadPublicBinders(toast) {
  const { data, error } = await fetchAllRows('public_binders', 'location');
  if (error) {
    toast('Failed to load public binders: ' + error.message, true);
    return [];
  }
  return (data || []).map(r => r.location);
}

// Makes exactly `locations` public: adds the new ones, removes the rest.
// Returns true when both writes succeeded.
export async function dbSetPublicBinders(locations, previous, toast) {
  const want = new Set(locations);
  const had = new Set(previous);
  const add = locations.filter(l => !had.has(l));
  const remove = previous.filter(l => !want.has(l));
  if (add.length) {
    const { error } = await supabaseClient.from('public_binders').insert(add.map(location => ({ location })));
    if (error) { toast('Saving public binders failed: ' + error.message, true); return false; }
  }
  if (remove.length) {
    const { error } = await supabaseClient.from('public_binders').delete().in('location', remove);
    if (error) { toast('Saving public binders failed: ' + error.message, true); return false; }
  }
  return true;
}

// Want list (CLAUDE.md "Want list"). Staff read and write want_requests
// directly (staff-only RLS); visitors read the public_want_list view.

export async function dbLoadWantRequests(toast) {
  const { data, error } = await fetchAllRows('want_requests', 'created_at', { ascending: false });
  if (error) {
    toast('Failed to load the want list: ' + error.message, true);
    return [];
  }
  return (data || []).map(rowToWant);
}

// Adds a request (no id) or saves an edit to one. Returns the saved
// request, or null when the write failed.
export async function dbSaveWantRequest(want, toast) {
  const row = wantToRow(want);
  const query = want.id
    ? supabaseClient.from('want_requests').update(row).eq('id', want.id)
    : supabaseClient.from('want_requests').insert({ ...row, status: 'open', created_at: new Date().toISOString() });
  const { data, error } = await query.select().single();
  if (error) {
    toast('Saving the request failed: ' + error.message, true);
    return null;
  }
  return rowToWant(data);
}

// Fulfilled / rejected close a request; open reopens it.
export async function dbSetWantStatus(id, status, toast) {
  const closedAt = status === 'open' ? null : new Date().toISOString();
  const { data, error } = await supabaseClient.from('want_requests')
    .update({ status, closed_at: closedAt }).eq('id', id).select().single();
  if (error) {
    toast('Updating the request failed: ' + error.message, true);
    return null;
  }
  return rowToWant(data);
}

// The public Wanted page: open requests staff chose to show, no customer
// details (public_want_list view, readable without a login).
export async function dbLoadPublicWantList() {
  const { data, error } = await fetchAllRows('public_want_list', 'created_at', { ascending: false });
  if (error) throw error;
  return (data || []).map(rowToWant);
}

// --- Hot cards (phase21) --------------------------------------------------

// Tournament play counts, rebuilt daily by the meta-check Edge Function.
// A failed load just means no meta reasons; nothing else depends on it.
export async function dbLoadMetaCards(toast) {
  const { data, error } = await fetchAllRows('meta_cards', 'name_key');
  if (error) { toast('Failed to load tournament data: ' + error.message, true); return []; }
  return (data || []).map(rowToMetaCard);
}

export async function dbLoadHotList(toast) {
  const { data, error } = await fetchAllRows('hot_cards', 'created_at', { ascending: false });
  if (error) { toast('Failed to load the hot list: ' + error.message, true); return []; }
  return (data || []).map(rowToHotCard);
}

// Returns the saved entry, or null when the write failed.
export async function dbAddHotCard(hot, toast) {
  const { data, error } = await supabaseClient.from('hot_cards')
    .insert({ ...hotCardToRow(hot), created_at: new Date().toISOString() }).select().single();
  if (error) { toast('Adding to the hot list failed: ' + error.message, true); return null; }
  return rowToHotCard(data);
}

export async function dbDeleteHotCard(id, toast) {
  const { error } = await supabaseClient.from('hot_cards').delete().eq('id', id);
  if (error) { toast('Removing from the hot list failed: ' + error.message, true); return false; }
  return true;
}

// Tracked cards whose market price moved this month (price_movers view).
export async function dbLoadPriceMovers(toast) {
  const { data, error } = await fetchAllRows('price_movers', 'sku');
  if (error) { toast('Failed to load price changes: ' + error.message, true); return []; }
  return (data || []).map(rowToPriceMover);
}

// TCGplayer market climbs (phase23, rebuilt daily from TCGCSV). Only the
// columns a notice uses.
const MARKET_COLUMNS = 'product_id,sub_type,game,name,name_key,set_name,number,old_price,new_price,pct_change,url,window_days,updated_at';
export async function dbLoadMarketMovers(toast) {
  const { data, error } = await fetchAllRows('market_movers', 'product_id', { columns: MARKET_COLUMNS });
  if (error) { toast('Failed to load market price climbs: ' + error.message, true); return []; }
  return (data || []).map(rowToMarketMover);
}

// --- Change history (phase22) ----------------------------------------------

// One card's history, newest first.
export async function dbLoadCardHistory(sku, toast) {
  const { data, error } = await supabaseClient.from('catalog_history').select('*')
    .eq('sku', sku).order('changed_at', { ascending: false }).limit(200);
  if (error) { toast('Failed to load the change history: ' + error.message, true); return []; }
  return (data || []).map(rowToHistory);
}

// The latest changes across the catalog, optionally only cards whose name,
// SKU or binder matches `search`. Includes deleted cards; `deletedOnly`
// lists nothing else.
export async function dbLoadRecentHistory(search, toast, { deletedOnly = false, limit = 300 } = {}) {
  let q = supabaseClient.from('catalog_history').select('*').order('changed_at', { ascending: false }).limit(limit);
  if (deletedOnly) q = q.eq('action', 'delete');
  // Each value is double-quoted, since names can hold characters PostgREST
  // reserves in or() (dots, colons: "Monkey.D.Luffy"); quotes, backslashes
  // and the structural characters are dropped from what was typed.
  const term = String(search || '').replace(/["\\%,()]/g, ' ').replace(/\s+/g, ' ').trim();
  // Binder: a card added or deleted there, or moved into or out of it.
  if (term) {
    q = q.or([
      'name', 'sku', 'changes->>location', 'changes->location->>to', 'changes->location->>from',
    ].map(col => `${col}.ilike."%${term}%"`).join(','));
  }
  const { data, error } = await q;
  if (error) { toast('Failed to load the change history: ' + error.message, true); return []; }
  return (data || []).map(rowToHistory);
}
