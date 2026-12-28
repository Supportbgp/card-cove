// Daily market climbs job (CLAUDE.md "Hot cards: market price climbs from
// TCGCSV"), run by .github/workflows/market-check.yml:
//   1. download TCGCSV's price archive for the latest day and for 30 days
//      before it, and unpack both with 7z (installed on GitHub's runners);
//   2. per game, find TCGplayer market prices that climbed (lib.js);
//   3. look up those cards' names, numbers and sets (one request per set,
//      with a pause, as TCGCSV asks);
//   4. replace that game's rows in market_movers (service role, PostgREST).
//
// Before that it refreshes card_reference, our own copy of the One Piece,
// Riftbound and Gundam cards (CLAUDE.md "Card reference: our own copy"),
// from the same price archive, so it costs no extra price download.
//
//   node scripts/market-movers/run.js            (needs SUPABASE_URL and
//                                                 SUPABASE_SERVICE_ROLE_KEY)
//   DRY_RUN=1 node scripts/market-movers/run.js  (prints, writes nothing)
//
// The service-role key is read from the environment only and never printed.

import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  GAME_BY_CATEGORY, WINDOW_DAYS, MAX_PER_GAME, parsePrices, findClimbers, moverRow, dayBefore,
} from './lib.js';
import { REFERENCE_GAMES, referencePrices, referenceRows, setsToRead } from './reference.js';

const TCGCSV = 'https://tcgcsv.com';
const UA = 'card-cove-market-check';
const PAUSE_MS = 250;
const DRY_RUN = process.env.DRY_RUN === '1';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function get(url, as = 'json') {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (res.ok) return as === 'json' ? res.json() : Buffer.from(await res.arrayBuffer());
    if (res.status === 404) return null;
    if (res.status < 500 && res.status !== 429) throw new Error(`${res.status} for ${url}`);
    await sleep(2000 * (attempt + 1));
  }
  throw new Error(`Gave up on ${url}`);
}

// TCGCSV's set and product lists, read at most once per run and with the
// pause it asks for between requests.
const listCache = new Map();
async function getList(path) {
  if (!listCache.has(path)) {
    await sleep(PAUSE_MS);
    const json = await get(`${TCGCSV}/tcgplayer/${path}`);
    listCache.set(path, Array.isArray(json?.results) ? json.results : []);
  }
  return listCache.get(path);
}

// Downloads and unpacks one day's archive; returns its folder, or null if
// that day has no archive (yet).
async function unpackDay(day, dir) {
  const file = join(dir, `prices-${day}.ppmd.7z`);
  const data = await get(`${TCGCSV}/archive/tcgplayer/prices-${day}.ppmd.7z`, 'buffer');
  if (!data) return null;
  writeFileSync(file, data);
  const out = spawnSync('7z', ['x', '-y', `-o${dir}`, file], { stdio: 'ignore' });
  if (out.status !== 0) throw new Error(`7z could not unpack ${day}`);
  const folder = join(dir, day);
  return existsSync(folder) ? folder : null;
}

// Every group's prices for one category of one day, plus which group each
// product belongs to.
function readCategory(dayFolder, categoryId) {
  const prices = new Map();
  const groupOf = new Map();
  const catFolder = join(dayFolder, String(categoryId));
  if (!existsSync(catFolder)) return { prices, groupOf };
  for (const groupId of readdirSync(catFolder)) {
    const file = join(catFolder, groupId, 'prices');
    if (!existsSync(file)) continue;
    let json;
    try { json = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    for (const [key, price] of parsePrices(json)) {
      prices.set(key, price);
      groupOf.set(Number(key.slice(0, key.indexOf('|'))), Number(groupId));
    }
  }
  return { prices, groupOf };
}

async function restCall(method, path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(method === 'GET' || path.startsWith('rpc/') ? {}
        : { Prefer: method === 'POST' ? 'resolution=merge-duplicates,return=minimal' : 'return=minimal' }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return method === 'GET' || path.startsWith('rpc/') ? res.json() : null;
}

// One game's card_reference: reads only the sets that changed, then sends
// the day's prices for the rest (the database writes only the ones that
// differ, so nothing is downloaded from Supabase to compare).
async function syncReference(categoryId, game, dayFolder) {
  const pricesOf = (groupId) => {
    const file = join(dayFolder, String(categoryId), String(groupId), 'prices');
    return existsSync(file) ? referencePrices(JSON.parse(readFileSync(file, 'utf8'))) : new Map();
  };
  const groups = await getList(`${categoryId}/groups`);
  if (!groups.length) throw new Error('No sets listed');
  const prices = new Map(groups.map(g => [g.groupId, pricesOf(g.groupId)]));
  const stored = DRY_RUN ? []
    : await restCall('GET', `card_reference_sets?select=id,modified_on,priced_products&game=eq.${encodeURIComponent(game)}`);
  const read = setsToRead(groups, stored, id => prices.get(id).size);
  let cards = 0;
  let changed = 0;
  for (const g of read) {
    const products = await getList(`${categoryId}/${g.groupId}/products`);
    const rows = referenceRows(products, game, prices.get(g.groupId));
    cards += rows.length;
    // A set that had cards and suddenly lists none is a bad response, not
    // an empty set: leave what we have.
    if (DRY_RUN || (!products.length && stored.some(s => s.id === g.groupId))) continue;
    changed += await restCall('POST', 'rpc/card_reference_save_set', {
      p_set: {
        id: g.groupId, game, name: g.name, code: g.abbreviation || '',
        modified_on: String(g.modifiedOn ?? ''), priced_products: prices.get(g.groupId).size,
      },
      p_cards: rows,
    });
  }
  const done = new Set(read.map(g => g.groupId));
  const rest = [...prices].filter(([id]) => !done.has(id)).flatMap(([, m]) => [...m]).filter(([, p]) => p != null);
  const repriced = rest.length && !DRY_RUN
    ? await restCall('POST', 'rpc/card_reference_set_prices', { p_prices: rest }) : 0;
  return { sets: groups.length, setsRead: read.length, cardsRead: cards, cardsChanged: changed, pricesChanged: repriced };
}

async function saveGame(game, rows, runAt) {
  for (let i = 0; i < rows.length; i += 500) {
    await restCall('POST', 'market_movers?on_conflict=product_id,sub_type', rows.slice(i, i + 500));
  }
  // This game's rows this run didn't refresh (no longer climbing).
  await restCall('DELETE', `market_movers?game=eq.${encodeURIComponent(game)}&updated_at=lt.${encodeURIComponent(runAt)}`);
}

async function main() {
  if (!DRY_RUN && (!SUPABASE_URL || !SERVICE_KEY)) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const dir = mkdtempSync(join(tmpdir(), 'market-'));
  try {
    const stamp = String(await get(`${TCGCSV}/last-updated.txt`, 'buffer') || '').trim();
    let newDay = /^\d{4}-\d{2}-\d{2}/.test(stamp) ? stamp.slice(0, 10) : new Date().toISOString().slice(0, 10);
    let newFolder = await unpackDay(newDay, dir);
    if (!newFolder) {
      newDay = dayBefore(newDay, 1);
      newFolder = await unpackDay(newDay, dir);
    }
    if (!newFolder) throw new Error(`No archive for ${newDay}`);
    let failed = 0;
    const reference = {};
    for (const [categoryId, game] of Object.entries(REFERENCE_GAMES)) {
      try {
        reference[game] = await syncReference(categoryId, game, newFolder);
      } catch (e) {
        failed++;
        reference[game] = { error: String(e.message || e) };
      }
    }
    console.log(JSON.stringify({ day: newDay, cardReference: reference }, null, 2));
    // Set now, so a failure here still shows if the climbs below stop early.
    if (failed) process.exitCode = 1;

    const oldDay = dayBefore(newDay, WINDOW_DAYS);
    const oldFolder = await unpackDay(oldDay, dir);
    if (!oldFolder) throw new Error(`No archive for ${oldDay}`);
    console.log(`Comparing ${oldDay} -> ${newDay}`);

    const runAt = new Date().toISOString();
    const summary = {};
    for (const [categoryId, game] of Object.entries(GAME_BY_CATEGORY)) {
      try {
        const before = readCategory(oldFolder, categoryId);
        const now = readCategory(newFolder, categoryId);
        const climbers = findClimbers(before.prices, now.prices);
        // Group the climbers by set, biggest climb first, and look sets up
        // until there are enough single cards.
        const byGroup = new Map();
        for (const c of climbers) {
          const g = now.groupOf.get(c.productId);
          if (!byGroup.has(g)) byGroup.set(g, []);
          byGroup.get(g).push(c);
        }
        const groups = await getList(`${categoryId}/groups`);
        const groupName = new Map(groups.map(g => [g.groupId, g.name]));
        const rows = [];
        for (const [groupId, list] of byGroup) {
          if (rows.length >= MAX_PER_GAME) break;
          const products = await getList(`${categoryId}/${groupId}/products`);
          const byId = new Map(products.map(p => [p.productId, p]));
          for (const c of list) {
            const row = moverRow(c, byId.get(c.productId), groupName.get(groupId), game, runAt);
            if (row) rows.push(row);
          }
        }
        rows.sort((a, b) => (b.new_price - b.old_price) - (a.new_price - a.old_price));
        const kept = rows.slice(0, MAX_PER_GAME);
        summary[game] = { climbers: climbers.length, singles: rows.length, saved: kept.length };
        if (DRY_RUN) {
          summary[game].top = kept.slice(0, 3).map(r => `${r.name} (${r.set_name}) ${r.sub_type} $${r.old_price}->$${r.new_price}`);
        } else {
          await saveGame(game, kept, runAt);
        }
      } catch (e) {
        failed++;
        summary[game] = { error: String(e.message || e) };
      }
    }
    console.log(JSON.stringify({ oldDay, newDay, summary }, null, 2));
    if (failed) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(String(e.message || e));
  process.exitCode = 1;
});
