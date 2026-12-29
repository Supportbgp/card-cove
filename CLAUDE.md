# Card Cove: Board Game Paradise inventory app

Internal inventory, quoting and sales tool for a TCG/collectibles shop
(singles, graded slabs, bulk lots), plus public stock pages. A React SPA
talking directly to Supabase; there is no app server.

**This file holds what is true now. The full story behind each decision
(research, bugs, rejected options) is in [docs/history.md](docs/history.md),
under headings.** It's long: search its headings and read only the section
you need, e.g. `grep -n '^## ' docs/history.md`. Code comments that name a
CLAUDE.md section mean the heading in that file. Read the matching section
before changing an area marked "→ history" below.

## Architecture

- **Frontend**: Vite 8 + React 18, no router, no Redux. Deployed to GitHub
  Pages by `deploy.yml` on every push to `main`:
  https://supportbgp.github.io/card-cove/ (`base: '/card-cove/'`).
- **Backend**: Supabase: Postgres, Auth (one shared staff login), Realtime,
  Edge Functions (Deno).
- **Routing**: `src/main.jsx` checks the query string. `?binder=<location>`
  (public binder), `?shop=1` (public stock; `&view=wanted` for the Wanted
  list) and `?help=1` (staff docs) need no login and have no `UIProvider`.
  Anything else is the staff app.
- **State**: `App.jsx` owns top-level state and passes handlers down;
  `UIContext.jsx` has toasts, confirms and the lightbox; newer features keep
  theirs in `src/hooks/`.
- **Every tab stays mounted**, hidden with CSS. So a modal opened inside a
  hidden tab is invisible (switch tab first), and page-wide text matches in
  tests hit hidden tabs too.

### Directory map
- `src/lib/`: all non-React logic. `db.js`/`openingsDb.js` (Supabase and
  row mapping), `writeQueue.js` (retries), `cardUtils.js` (`normalizeCard`,
  games, conditions, rarity/printing lists), `cardSearch.js` (card lookups),
  `importParse.js`/`quoteImport.js`/`exportFormats.js`, `quoteUtils.js`,
  `openingUtils.js`, `reportUtils.js`, `hotCards.js`, `wantList.js`,
  `priceAlertUtils.js`, `safeUrl.js`, `stackStore.js`, `appEnv.js`.
- `src/components/<area>/`: one folder per tab or area. `docs/` is the staff
  docs page, `public/` the customer pages.
- `src/styles/`: `index.css` (tokens and shared rules) plus one file per
  area. New area styles go in their own file, not `index.css`. The Quote
  rows reuse `scanner.css`'s `.scan-*` classes.
- `supabase/functions/`: `scan-binder-page` (vision model for both scanner
  modes), `card-lookup-proxy` (SWU only), `price-check`, `meta-check`.
- `supabase/migrations/`: SQL run by hand, see Database.
- `scripts/`: staging scripts and `market-movers/` (daily TCGCSV job).

### Scheduled jobs (GitHub Actions, UTC)
| Workflow | When | What |
|---|---|---|
| `price-check.yml` | 13:07 | Calls `price-check` in batches: market price per tracked card, raises price alerts |
| `meta-check.yml` | 13:37 | Calls `meta-check` once per source: tournament play counts |
| `market-check.yml` | 21:17 | Runs `scripts/market-movers/run.js`: market climbs, and our own card copy |

They need the `SUPABASE_SERVICE_ROLE_KEY` repo secret and call production only.

## Database

- **Access**: every table has RLS and exactly one policy, `"staff full
  access"` using `public.is_staff()` (the login's `app_metadata.staff`
  flag). Exceptions: `catalog_history` and the `card_reference` tables are
  read-only for staff. Visitors read only the views `catalog_public_view`,
  `public_binder_list` and `public_want_list`, which must never show
  customer details, costs or notes. The browser-called Edge Functions check
  staff too (`callerIsStaff`). Full rules:
  `.claude/claude-security-guidance.md`; keep it current.
- **Migrations** are run by hand in the SQL Editor, staging first, and must
  be re-runnable. End one that adds a table or column with `notify pgrst,
  'reload schema'`. **Never re-run a file headed `-- DO NOT RE-RUN`**: it
  would reopen tables or public pages.
- **1000-row cap**: a bare Supabase `.select()` silently stops at 1000 rows.
  Load tables through `fetchAllRows`.
- **Realtime** covers `catalog`, `sync_queue`, `quotes` and `sorting_queue`
  only (each must be added to the `supabase_realtime` publication by hand).
  Other tables load at sign-in or on demand.

### Saving (→ history "Change history and safer saves")
- An existing card is saved with only the columns that changed
  (`dbSaveCardChanges`), diffed against the copy the edit started from.
  Never write a whole row from a device's copy: it undoes other people's
  changes. Whole rows are for new cards only.
- Catalog, ticket and sales writes go through `runWrite`, which keeps
  failed ones on the device and retries. Queue only writes that are safe to
  send twice.
- `catalog_history` logs every catalog change by trigger, SQL Editor
  included, with the whole row on delete (inline images excluded), so a
  deleted card can be restored. It starts in November 2026.
- **Deletes can be undone** (`useDeletes`): Undo in the toast, or Restore in
  Change history. Restoring never overwrites a card that's in the catalog,
  and deleting warns when no copy would be left (→ history "Undo and
  restore deleted cards").
- **Every async confirm button needs a `saving` guard** (disabled and
  relabeled). Unguarded ones saved whole batches twice.
- Once a quote or opening is sent to Sorting it stays sent (phase25
  triggers), and the app re-reads it before sending.

## Data model

- `catalog.item_type`: `single`, `slab` (unique: grader/grade/cert) or
  `bulk`. A bulk row is one pile per (location, game): no set, rarity, price
  or channels, and never public. There is no collector number column; it
  often ends up inside `name`.
- `price` is Our Price and `cost` is what we paid, **both per copy**.
  `base_price` is a Near Mint reference: Market Value is computed from it and
  the condition multipliers (`store_settings`), never stored.
- **Bulk lots and misc. items on a quote or opening are flat prices**: Qty
  is only a record there, never a multiplier.
- **Images**: a stock slot (`image_*`) and a real-photo slot (`photo_*`);
  `active_image` picks one. Always read through `activeImageSrc`.
- **Channels** (`*_channel`) say where an item is sold; **status chips**
  (`*_synced`, P/T/C) say it's listed there. Price, qty, condition or sold
  changes reset the chips.
- **Selling** writes a `sync_queue` ticket and a `sales` row with the same
  sku and timestamp. Undo finds the pair by those two, so keep them equal.
  Lost/stolen (`inventory_losses`) works the same way with `kind: 'loss'`.
  Lowering Qty by hand in Edit records no sale.
- `sales` snapshots what it needs, so a report never changes when a card is
  edited or deleted. Reports loads only the date range on screen.
- `game` is canonicalized on read; an unknown one becomes "Other", which is
  never searched or price-checked. Quotes can't be accepted, nor openings
  finished, with a card that has no Game.
- `quotes.converted_to_catalog` is `movedToSorting` in JS: it means "sent to
  Sorting", not "in Catalog".

## Features

- **Quote → Sorting → Catalog**: accepting a quote (cash or credit) moves
  its cards to `sorting_queue` with their Cost worked out from the payout.
  Staff then place each one, or several at once, in a binder or in Bulk.
  Misc. add-ons never become inventory. Offer tiers skip bulk and add-ons;
  each of those can have its own percentage. Condition is never pre-filled
  on a quote. Openings (sealed product the store opens) use the same path.
- **Scanner**: Binder page (one photo, many cards) and Stack (one card per
  photo, kept in IndexedDB on the device). Both end in the shared
  `ScanReview`. Duplicates merge only when game, name **and** number match.
- **Import**: Merge changes only the fields a row fills in, and the batch
  binder and channels apply to new cards only. A row with no SKU is always a
  new card, with a made-up SKU no other import reuses. Replace swaps the
  whole catalog. The Quotes import reads the shop's old spreadsheet layout.
- **Price alerts**: `price-check` compares Our Price with the market price
  for that condition, for in-stock cards at or above a floor (Pricing
  settings). It never changes a price, and a spike on a guessed print is
  logged but not alerted. Japanese Pokemon cards are skipped.
- **Hot cards**: tournament play, our recent sales, price climbs and a hand
  list. Notices on quote rows explain why and never change a price. Sales
  and climbs match the exact print. Every source is credited with a link
  wherever its data shows.
- **Public pages** show only binders staff ticked in Import/Export → Public
  binders; every binder starts private.
- **Want list**: customer requests, staff-managed, no accounts. It replaced
  the Discord bounties, which were dropped.
- **Staff docs** (`src/components/docs/sections/`, one file per topic):
  update the matching section whenever staff-visible behavior changes.

### Card data sources (→ history before changing a provider)
| Game | Source |
|---|---|
| Magic | Scryfall. At most 2 searches a second; `price-check` uses batch lookups (`scryfall.ts`) |
| Pokemon | TCGdex: GraphQL to search, REST for prices. Its rarities are translated to our names |
| Yugioh | YGOPRODeck (one entry per card, printings in `card_sets`) |
| Lorcana | Lorcast (set filter is a number) |
| One Piece, Riftbound, Gundam | Our own daily copy of TCGCSV: `card_reference`, searched with `card_reference_search` |
| SWU | swu-db through `card-lookup-proxy` (no CORS) |
| Sports Singles | None exists |

- Set, rarity and number hints only narrow or reorder results; a wrong hint
  must never empty them. A failed request must throw, not look like "no
  matches".
- No free source has prices per condition, and TCGPlayer's own API is closed
  to us. TCGPlayer, eBay and PriceCharting are plain links for staff.
- Code shared between the browser and an Edge Function is duplicated on
  purpose (`hotNameKey`, `cardCode`, condition aliases): change both copies.
- Rarity and Printing lists in `cardUtils.js` include values added at
  staff's request that no API confirms (e.g. "Promo"). Don't "fix" them out.
- Egman's API blocked us on 2026-12-24. Don't use it or work around it.

## UI rules

- **Look**: "Card Cove" alone in the topbar and login; "by Board Game
  Paradise" only in footers. Colors are tokens in `index.css` `:root` with
  fixed meanings (amber = pending/warning, green = success, rust =
  danger/sold, purple = slab, blue = information, teal = primary action).
  Text on them needs 4.5:1 contrast. Each game has its own tag color.
- **Modals close only with their own buttons**: no backdrop tap, no
  back-button handling. Both were tried and caused accidents. The image
  lightbox is the exception.
- **Never overwrite something staff typed.** Price checks and suggestions
  inform; the person decides.
- **Phones matter**: public pages, Catalog, Scanner and Import/Export must
  work well at 390px. Shared breakpoint 640px (`CatalogTable` swaps to cards
  at 700px through `useIsMobile`). Touch targets are 44px on phones.
- Traps that already bit us:
  - An inline `style` (e.g. `flex: 2`) beats every media query. Use classes.
  - Flex children need `min-width: 0`, and wide tables a `.table-scroll`
    wrapper, or the page overflows and clicks land in the wrong place.
  - The toast needs `pointer-events: none`; only its button takes clicks.
  - Buttons inside a clickable row or preview need `stopPropagation()`.
  - Every field needs a real label (`htmlFor` or `aria-label`).
- Links built from stored, imported or API data go through `safeHttpUrl`.
- Printing uses a hidden `.print-sheet` outside the modal overlay, no PDF
  library.

## Testing

- `npm test`: Vitest and Testing Library, jsdom (Node 22; tests import
  `describe`/`it`/`expect`). Edge Function logic goes in files with no Deno
  APIs so Vitest can test it.
- `npm run test:e2e`: Playwright, Desktop and Mobile, on the real app with a
  mock Supabase (`src/test/harness/mockSupabaseClient.js`, `vite --mode
  harness`). Seed data with `e2e/fixtures.js`. A new table needs an entry in
  both. Scope locators to a container, not the whole page.
- `test.yml` runs both on every PR and push to `main`.
- The e2e suite runs on the dev server. After a Vite upgrade also run it on
  built files: `npx vite build --mode harness --outDir <tmp>`, then `npx
  vite preview` with the same `--mode`/`--outDir` and `--port 5183`.
- SQL is worth running on a throwaway local Postgres before handing it over.

## Staging (→ history "Staging environment")

- https://supportbgp.github.io/card-cove/staging/, a second Supabase project
  (`.env.staging`). Off unless something is being tested.
- **The user runs** `npm run deploy-staging` (copies production's data, runs
  the branch's new migrations, publishes the current commit) and `npm run
  staging-down` (takes it offline and empties the copy).
- Edge Functions are deployed separately: `supabase functions deploy <name>`,
  with `--project-ref` for staging.
- Never open, print or commit `.staging-db.local` or `.staging-copy/`.
- A VPN that blocks port 5432 makes the scripts fail to connect.

## Dependencies

- `xlsx` comes from `cdn.sheetjs.com` (the npm version has known holes), so
  installs need access to that host.
- **Updating**: npm 10's `npm update` and `npm audit fix` crash here. Run
  `npx npm@11 update --save --package-lock-only`, then `npm install
  --package-lock-only`, then `npm ci`.
- Keep `build.target` in `vite.config.js`: Vite 8's default drops iPhones
  before iOS 16.4.

## Workflow

- Features and fixes go through a PR. A one-line fix, or a docs change the
  user asks to commit directly, may go to `main`.
- Branch from a freshly fetched `origin/main`; after a merge, sync before
  continuing.
- **Never guess** an outside platform's file format, API or limits. Get a
  real sample or test it live first.
- **Every push**: `npm test` and `npm run build`, plus the e2e files for the
  area touched. **Right before merging**: the full e2e suite.
- **Before merging**: `/code-review` at `high` and `/security-review`; fix or
  answer each finding. `/simplify` after big structural changes. A full
  security review of the codebase after big features and at least quarterly.
- **UI changes**: a `quick` Make Interfaces Feel Better review of the
  changed screens. New screens start from Frontend Design. For both: plain
  CSS, our palette and fonts, no motion library, no dark mode.
- **Order for a release**: test on staging; run migrations on production;
  merge; deploy the changed Edge Functions. Follow the PR if it says
  otherwise.
- **File size**: keep files under 1,000 lines. `App.jsx`, `db.js` and
  `cardSearch.js` are close; split something out instead of growing them.
- **Documentation**: keep this file short. When a change alters a rule here,
  edit the rule; put the reasoning in a new section at the end of
  `docs/history.md`.

## Backlog

- **TCG Player draft-catalog export**: it accepts bulk uploads of new
  products. Needs their real column layout first.
- **Stack scanner**: auto-capture, a cheaper model for single cards, and
  more compact review rows on phones.
- **Hot cards**: notices on Sorting and Catalog rows if staff want them.
  Lorcana has no usable tournament source.
- **Japanese prices**: TCGCSV's Pokemon Japan category (85) is the most
  likely source. Until then those cards are skipped.
- **Magic price check** uses a name's default print, not the copy's own Set.
- **Set-symbol recognition** in scans is poor; a real fix needs an icon
  library.
- **`catalog_history`** grows forever; clean up old rows if it gets big.
- Dropped by the user, don't bring back: Cumulus import, Collectr bulk
  export, TCGPlayer's Pricing API, and the phone sheet-picker issue for
  multi-sheet `.xlsx` files.
