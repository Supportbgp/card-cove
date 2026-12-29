// Stands in for src/lib/supabase.js during the Playwright E2E suite only —
// swapped in by vite.config.js's alias, active exclusively under
// `vite --mode harness` (which only playwright.config.js's webServer ever
// invokes). The real app (main.jsx/App.jsx/BinderView.jsx/Login.jsx) runs
// completely unmodified against this; nothing here is imported by production
// code, so it can't ship. See CLAUDE.md's testing section.
//
// State lives on `window.__HARNESS_DB__` / `window.__HARNESS_SIGNED_IN__` so
// a Playwright spec can seed/inspect it via `page.addInitScript` before
// navigation, or `page.evaluate` afterward, without needing a bundler-level
// per-test config.

const PRIMARY_KEY = {
  catalog: 'sku',
  sync_queue: 'id',
  store_settings: 'id',
  catalog_public_view: 'sku',
  quotes: 'id',
  quote_settings: 'id',
  sorting_queue: 'id',
  sales: 'id',
  price_alerts: 'id',
  price_tracking_settings: 'id',
  inventory_losses: 'id',
  public_binders: 'location',
  public_binder_list: 'location',
  want_requests: 'id',
  public_want_list: 'id',
  catalog_history: 'id',
  meta_cards: 'name_key',
  hot_cards: 'id',
  price_movers: 'sku',
  market_movers: 'product_id',
  openings: 'id',
};

function defaultSeed() {
  return {
    catalog: [],
    sync_queue: [],
    store_settings: [{ id: 1, lp_pct: 85, mp_pct: 65, hp_pct: 45, dmg_pct: 25 }],
    catalog_public_view: [],
    quotes: [],
    quote_settings: [{ id: 1, tier1_pct: 50, tier2_pct: 60, tier3_pct: 70 }],
    sorting_queue: [],
    sales: [],
    price_alerts: [],
    price_tracking_settings: [{ id: 1, floor_price: 25, spike_pct: 20 }],
    inventory_losses: [],
    public_binders: [],
    public_binder_list: [],
    want_requests: [],
    meta_cards: [],
    hot_cards: [],
    price_movers: [],
    market_movers: [],
    catalog_history: [],
    openings: [],
  };
}

function getDb() {
  if (!window.__HARNESS_DB__) {
    window.__HARNESS_DB__ = window.__HARNESS_SEED__
      ? JSON.parse(JSON.stringify(window.__HARNESS_SEED__))
      : defaultSeed();
  }
  return window.__HARNESS_DB__;
}

function matchesFilters(row, filters) {
  return filters.every(([type, field, value]) => {
    if (type === 'eq') return row[field] === value;
    if (type === 'neq') return row[field] !== value;
    if (type === 'in') return value.includes(row[field]);
    // String comparison is enough here — every real caller compares ISO
    // timestamp strings (see db.js's dbLoadSales), which sort correctly as
    // plain strings the same way Postgres compares them as timestamps.
    if (type === 'gte') return row[field] >= value;
    if (type === 'lt') return row[field] < value;
    if (type === 'or') return orMatches(row, field);
    return true;
  });
}

// A JSON path like changes->location->>to, read the way PostgREST does.
function readPath(row, path) {
  return path.split(/->>?/).reduce((v, k) => (v == null ? undefined : v[k]), row);
}

// Just the "a.ilike.%x%,b.ilike.%y%" shape db.js sends (dbLoadRecentHistory).
function orMatches(row, expr) {
  return expr.split(',').some((part) => {
    const m = part.match(/^(.+?)\.ilike\."?%(.*)%"?$/);
    if (!m) return false;
    const v = readPath(row, m[1]);
    return typeof v === 'string' && v.toLowerCase().includes(m[2].toLowerCase());
  });
}

let harnessQuoteNumberCounter = 0;

// public_want_list is a view in the real database (phase20_want_list.sql):
// open requests staff chose to show, without the customer. Derived from
// want_requests here the same way, so a request added in a test shows up.
function publicWantList(db) {
  return (db.want_requests || [])
    .filter((w) => w.status === 'open' && w.show_public !== false)
    .map(({ id, game, name, set_name, number, rarity, printing, condition, image_url, created_at }) =>
      ({ id, game, name, set_name, number, rarity, printing, condition, image_url, created_at }));
}

// The real database logs every catalog change with a trigger
// (phase22_catalog_history.sql). Only deletes are mirrored here, for the
// undo/restore tests: the whole row, minus the inline pictures.
function logDeletes(db, removed) {
  const history = db.catalog_history || (db.catalog_history = []);
  for (const { image_data, photo_data, last_updated, ...changes } of removed) {
    history.push({
      id: history.length + 1001, sku: changes.sku, name: changes.name || '', action: 'delete',
      changes, changed_by: 'harness', changed_at: new Date().toISOString(),
    });
  }
}

function execute(table, op, filters, single, order, range) {
  // A test can make the next N writes fail as if the connection dropped
  // (window.__HARNESS_FAIL_WRITES__), the way postgrest-js reports it.
  if (op.type !== 'select' && window.__HARNESS_FAIL_WRITES__ > 0) {
    window.__HARNESS_FAIL_WRITES__ -= 1;
    return { data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 };
  }
  const db = getDb();
  const key = PRIMARY_KEY[table];
  const rows = table === 'public_want_list' ? publicWantList(db) : (db[table] || (db[table] = []));

  if (op.type === 'select') {
    let matched = rows.filter((r) => matchesFilters(r, filters));
    if (order) {
      matched = matched.slice().sort((a, b) => {
        const av = a[order.field], bv = b[order.field];
        if (av === bv) return 0;
        return (av < bv ? -1 : 1) * (order.ascending ? 1 : -1);
      });
    }
    // Mirrors real Supabase's .range(from, to) — inclusive of both bounds,
    // applied after filtering/sorting. db.js's fetchAllRows (see its
    // comment there) depends on this to page through a table larger than
    // one fetch's page size, same as it must against real Supabase.
    if (range) matched = matched.slice(range.from, range.to + 1);
    return { data: single ? matched[0] ?? null : matched, error: null };
  }
  if (op.type === 'upsert' || op.type === 'insert') {
    const payload = Array.isArray(op.payload) ? op.payload : [op.payload];
    const affected = [];
    for (const item of payload) {
      // Fake the DB-generated primary key (and, for `quotes`, the
      // auto-incrementing quote_number) a real insert-with-no-id would
      // produce in Postgres — dbUpsertQuote's .upsert(...).select().single()
      // round-trip depends on getting a real key/number back the same way
      // it would against real Supabase.
      let row = item;
      if (key && row[key] == null) {
        row = { ...row, [key]: `harness-${table}-${rows.length}-${Math.random().toString(36).slice(2, 8)}` };
      }
      const idx = rows.findIndex((r) => r[key] === row[key]);
      if (idx === -1) {
        if (table === 'quotes' && row.quote_number == null) {
          row = { ...row, quote_number: ++harnessQuoteNumberCounter };
        }
        if (table === 'openings' && row.opening_number == null) {
          row = { ...row, opening_number: (db.openings || []).length + 1 };
        }
        rows.push(row);
      } else if (op.ignoreDuplicates) {
        continue; // the row that's already there is left alone
      } else {
        // Like Postgres's upsert, an update only changes the columns sent;
        // the rest (e.g. quote_number, which the app never sends) is kept.
        row = { ...rows[idx], ...row };
        rows[idx] = row;
      }
      affected.push(row);
    }
    if (op.returning) return { data: single ? affected[0] ?? null : affected, error: null };
    return { data: null, error: null };
  }
  if (op.type === 'update') {
    const affected = [];
    for (const r of rows) {
      if (matchesFilters(r, filters)) { Object.assign(r, op.payload); affected.push(r); }
    }
    if (op.returning) return { data: single ? affected[0] ?? null : affected, error: null };
    return { data: null, error: null };
  }
  if (op.type === 'delete') {
    const removed = rows.filter((r) => matchesFilters(r, filters));
    db[table] = rows.filter((r) => !matchesFilters(r, filters));
    if (table === 'catalog') logDeletes(db, removed);
    if (op.returning) return { data: single ? removed[0] ?? null : removed, error: null };
    return { data: null, error: null };
  }
  return { data: null, error: null };
}

function makeBuilder(table) {
  const filters = [];
  let op = { type: 'select' };
  let single = false;
  let order = null;
  let range = null;
  const builder = {
    select() {
      // Real supabase-js: .select() after a mutation means "return the
      // affected row(s)"; a bare .select() with no prior mutation is just a
      // normal read. Only the former should touch `op`.
      if (op.type !== 'select') op = { ...op, returning: true };
      return builder;
    },
    upsert(payload, opts) { op = { type: 'upsert', payload, ignoreDuplicates: !!(opts && opts.ignoreDuplicates) }; return builder; },
    insert(payload) { op = { type: 'insert', payload }; return builder; },
    update(payload) { op = { type: 'update', payload }; return builder; },
    delete() { op = { type: 'delete' }; return builder; },
    eq(field, value) { filters.push(['eq', field, value]); return builder; },
    neq(field, value) { filters.push(['neq', field, value]); return builder; },
    in(field, values) { filters.push(['in', field, values]); return builder; },
    gte(field, value) { filters.push(['gte', field, value]); return builder; },
    lt(field, value) { filters.push(['lt', field, value]); return builder; },
    or(expr) { filters.push(['or', expr]); return builder; },
    order(field, opts) { order = { field, ascending: !(opts && opts.ascending === false) }; return builder; },
    range(from, to) { range = { from, to }; return builder; },
    limit(n) { range = { from: 0, to: n - 1 }; return builder; },
    maybeSingle() { single = true; return builder; },
    single() { single = true; return builder; },
    then(resolve, reject) {
      return Promise.resolve().then(() => execute(table, op, filters, single, order, range)).then(resolve, reject);
    },
  };
  return builder;
}

function makeChannel() {
  const channel = {
    on() { return channel; },
    subscribe() { return channel; },
  };
  return channel;
}

// Matches Login.jsx's shared-password flow closely enough to exercise it for
// real in the Login E2E spec, without touching Supabase Auth. Exported so
// e2e/login.spec.js doesn't need to duplicate the literal.
export const HARNESS_PASSWORD = 'harness-test-password';

// The harness login is staff unless a test sets window.__HARNESS_STAFF__ =
// false (to show the "No staff access" screen), mirroring the real
// app_metadata.staff flag (CLAUDE.md "Staff-only access").
function harnessSession() {
  return { user: { id: 'harness-user', app_metadata: { staff: window.__HARNESS_STAFF__ !== false } } };
}

export const supabaseClient = {
  auth: {
    async getSession() {
      const signedIn = window.__HARNESS_SIGNED_IN__ !== false;
      return { data: { session: signedIn ? harnessSession() : null } };
    },
    async refreshSession() {
      const signedIn = window.__HARNESS_SIGNED_IN__ !== false;
      return { data: { session: signedIn ? harnessSession() : null }, error: null };
    },
    async signInWithPassword({ password }) {
      if (password === HARNESS_PASSWORD) {
        window.__HARNESS_SIGNED_IN__ = true;
        return { data: { session: harnessSession() }, error: null };
      }
      return { data: null, error: { message: 'Invalid login credentials' } };
    },
    async signOut() {
      window.__HARNESS_SIGNED_IN__ = false;
      return { error: null };
    },
    onAuthStateChange() {
      return { data: { subscription: { unsubscribe() {} } } };
    },
  },
  from(table) { return makeBuilder(table); },
  // Database functions: a test sets what each one returns in
  // window.__HARNESS_RPC__ ({ name: rows }); anything else returns no rows.
  async rpc(name) { return { data: (window.__HARNESS_RPC__ || {})[name] || [], error: null }; },
  channel() { return makeChannel(); },
  removeChannel() {},
  functions: {
    // No real card-search/scanner backend in the harness — every provider
    // resolves to "no matches" rather than hanging or erroring, which is
    // enough to exercise the surrounding UI (status text, empty states).
    // scan-binder-page can be scripted per test: each call takes the next
    // entry (an array of detected cards) off window.__HARNESS_SCAN_QUEUE__,
    // and returns no cards once it's empty. window.__HARNESS_SCAN_CALLS__
    // counts the calls (e.g. to prove "+1 same card" makes none).
    async invoke(name) {
      if (name === 'scan-binder-page') {
        window.__HARNESS_SCAN_CALLS__ = (window.__HARNESS_SCAN_CALLS__ || 0) + 1;
        const queue = window.__HARNESS_SCAN_QUEUE__;
        const cards = queue && queue.length ? queue.shift() : [];
        return { data: { cards }, error: null };
      }
      return { data: { results: [] }, error: null };
    },
  },
};

export const SUPABASE_URL = 'https://harness.invalid';
export const SUPABASE_ANON_KEY = 'harness-anon-key';
export const SHARED_LOGIN_EMAIL = 'harness@example.com';
