-- Our own copy of card data for One Piece, Riftbound and Gundam. Run in the
-- Supabase SQL Editor, after phase18_staff_only_access.sql (this uses its
-- public.is_staff()). Re-runnable. Then run the "Daily market price climbs"
-- workflow once by hand to fill it.
--
-- Replaces Egman's deckbuilder, which started answering 403 on 2026-12-24.
-- Source: TCGCSV (TCGplayer's catalog and prices), refreshed daily by
-- scripts/market-movers/run.js (CLAUDE.md "Card reference: our own copy").
--
-- Kept small on purpose (~11,500 cards, about 2 MB): nothing that can be
-- worked out is stored. The picture and the TCGplayer link both come from
-- the product id, and set names live once in card_reference_sets. No index
-- besides the primary key: a search reads the whole table in milliseconds,
-- and daily price updates stay cheap.

create table if not exists public.card_reference_sets (
  id int primary key,               -- TCGplayer group id
  game text not null,               -- canonical app game name
  name text not null,
  code text not null default '',    -- 'OP09', 'OGN', 'GD01'
  -- When TCGplayer last changed the set, and how many of its products had
  -- a price when we read it: the daily job re-reads a set only when either
  -- one moves.
  modified_on text not null default '',
  priced_products int not null default 0
);

create table if not exists public.card_reference (
  id int primary key,               -- TCGplayer product id
  set_id int not null references public.card_reference_sets(id) on delete cascade,
  price numeric(9, 2),              -- Near Mint market price
  name text not null,
  number text not null,             -- as printed: 'OP09-001', '109a/167'
  rarity text not null default '',  -- the app's own rarity names
  -- TCGplayer has no picture for about 3% of cards (mostly event promos).
  has_picture boolean not null default true
) with (fillfactor = 90);           -- room to update a price in place

alter table public.card_reference_sets enable row level security;
alter table public.card_reference enable row level security;
drop policy if exists "staff full access" on public.card_reference_sets;
drop policy if exists "staff full access" on public.card_reference;
create policy "staff full access" on public.card_reference_sets
  for all to authenticated
  using ((select public.is_staff())) with check ((select public.is_staff()));
create policy "staff full access" on public.card_reference
  for all to authenticated
  using ((select public.is_staff())) with check ((select public.is_staff()));
-- Staff only read it; the daily job writes with the service role.
revoke all on public.card_reference_sets, public.card_reference from anon, authenticated;
grant select on public.card_reference_sets, public.card_reference to authenticated;
grant select, insert, update, delete on public.card_reference_sets, public.card_reference to service_role;

-- Saves one set and its cards in one go, writing only rows that changed and
-- removing cards TCGplayer dropped.
create or replace function public.card_reference_save_set(p_set jsonb, p_cards jsonb)
returns int
language plpgsql
set search_path = ''
as $$
declare
  n int;
begin
  insert into public.card_reference_sets as s (id, game, name, code, modified_on, priced_products)
  values ((p_set->>'id')::int, p_set->>'game', p_set->>'name', coalesce(p_set->>'code', ''),
          coalesce(p_set->>'modified_on', ''), coalesce((p_set->>'priced_products')::int, 0))
  on conflict (id) do update set
    game = excluded.game, name = excluded.name, code = excluded.code,
    modified_on = excluded.modified_on, priced_products = excluded.priced_products;

  insert into public.card_reference as c (id, set_id, price, name, number, rarity, has_picture)
  select x.id, (p_set->>'id')::int, x.price, x.name, x.number, coalesce(x.rarity, ''), coalesce(x.has_picture, true)
  from jsonb_to_recordset(p_cards) as x(id int, price numeric, name text, number text, rarity text, has_picture boolean)
  on conflict (id) do update set
    set_id = excluded.set_id, price = coalesce(excluded.price, c.price),
    name = excluded.name, number = excluded.number, rarity = excluded.rarity,
    has_picture = excluded.has_picture
  where (c.set_id, c.price, c.name, c.number, c.rarity, c.has_picture) is distinct from
        (excluded.set_id, coalesce(excluded.price, c.price), excluded.name, excluded.number, excluded.rarity, excluded.has_picture);
  get diagnostics n = row_count;

  delete from public.card_reference c
  where c.set_id = (p_set->>'id')::int
    and not exists (select 1 from jsonb_array_elements(p_cards) e where (e->>'id')::int = c.id);
  return n;
end $$;

-- The day's prices as [[product id, price], ...]; only changed ones are
-- written, so nothing has to be read back to compare.
create or replace function public.card_reference_set_prices(p_prices jsonb)
returns int
language plpgsql
set search_path = ''
as $$
declare
  n int;
begin
  update public.card_reference c
  set price = p.price
  from (select (e->>0)::int as id, (e->>1)::numeric(9, 2) as price from jsonb_array_elements(p_prices) e) p
  where c.id = p.id and p.price is not null and c.price is distinct from p.price;
  get diagnostics n = row_count;
  return n;
end $$;

-- Comparable form of a name: case, accents, spaces and punctuation don't
-- count, so "Monkey D. Luffy" finds "Monkey.D.Luffy".
-- (No "set search_path" here: that would stop Postgres from folding it into
-- the search, which runs it for every card. It only calls built-ins, by
-- their full names.)
create or replace function public.card_reference_key(t text)
returns text
language sql
immutable
as $$
  select pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.normalize(coalesce(t, ''), 'NFKD')), '[^a-z0-9]+', '', 'g')
$$;

-- The words that tell versions of one card apart, from the notes in a name
-- ("(Alternate Art)", "(SP)") or a Printing value. Codes and numbers are
-- left out. TCGplayer writes some of them differently per game.
create or replace function public.card_reference_notes(t text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct w), '{}')
  from (
    select case m[1] when 'parallel' then 'alternate' else m[1] end as w
    from regexp_matches(
      -- Gundam: "LR+" is an alternate art, "LR++" the case-hit one.
      regexp_replace(regexp_replace(lower(coalesce(t, '')),
        '\m[a-z]{1,2}\+\+', ' alternate case hit ', 'g'),
        '\m[a-z]{1,2}\+', ' alternate ', 'g'),
      '(?:^|[^a-z0-9-])([a-z]{2,})(?![a-z0-9]*-?[0-9])', 'g') m
  ) x
  where w not in ('normal', 'art', 'the', 'of', 'and', 'near', 'mint', 'nm', 'foil', 'tcg', 'card', 'link', 'rare')
$$;

-- The search behind both the app and the daily price check: best match
-- first, at most p_limit rows. Every hint after the name only narrows or
-- orders; one that matches nothing is ignored.
--
-- basis says how surely the FIRST row is the right print: 'number', 'set',
-- 'only_print', or 'guess' when others fit just as well.
create or replace function public.card_reference_search(
  p_game text, p_name text, p_number text default '', p_set text default '',
  p_rarity text default '', p_printing text default '', p_limit int default 20
)
returns table (id int, name text, number text, set_name text, rarity text, price numeric, has_picture boolean, basis text)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
declare
  code_re constant text := '\m((?:[A-Z]{2,4}[0-9]{2}|P|PR|R|RP|T|EXB|EXR|EXBP|EXRP)-[0-9]{3})\M';
  raw text := trim(coalesce(p_name, ''));
  code text;       -- a full printed code: 'OP12-030'
  num text;        -- just the number part: '30'
  base text;       -- the name without notes, code or number
  k text; k_dash text; k_whole text;
  raw_key text := public.card_reference_key(p_name);
  set_key text := public.card_reference_key(regexp_replace(coalesce(p_set, ''), '\([^)]*\)', ' ', 'g'));
  set_codes text[];
  want text[];
  want_rarity text := lower(trim(coalesce(p_rarity, '')));
begin
  -- Staff often type the code or number into the name, since the catalog
  -- has no number field.
  code := upper(coalesce(
    (regexp_match(upper(coalesce(p_number, '')), code_re))[1],
    case when coalesce(trim(p_number), '') = '' then (regexp_match(raw, code_re))[1] end, ''));
  base := regexp_replace(raw, '\([^)]*\)|\[[^\]]*\]', ' ', 'g');
  -- "Dracule Mihawk OP12-030 Legacy of the Master": what follows the code
  -- is the set, not the name.
  if base ~ ('\S.*' || code_re) then
    base := regexp_replace(base, code_re || '.*$', '');
  end if;
  num := coalesce(nullif(trim(p_number), ''), nullif(code, ''));
  -- A number at the end is the collector number ("Nami 016"), unless a
  -- card is really called that ("Mr. 1", "Baby 5").
  k_whole := public.card_reference_key(base);
  if base !~ '[0-9]\s*$' or not exists (
    select 1 from public.card_reference c join public.card_reference_sets s on s.id = c.set_id
    where s.game = p_game and public.card_reference_key(regexp_replace(regexp_replace(
      c.name, '\([^)]*\)|\[[^\]]*\]', ' ', 'g'), code_re, ' ', 'g')) = k_whole
  ) then
    num := coalesce(num, (regexp_match(base, '\s-?\s*#?([0-9]+(?:/[0-9]+)?)\s*$'))[1]);
    base := regexp_replace(base, '\s*-?\s*#?[0-9]+(/[0-9]+)?\s*$', '');
  end if;
  num := coalesce(num, (regexp_match(raw, '\(([0-9]{1,4})\)'))[1], '');
  num := ltrim(lower(regexp_replace(split_part(num, '/', 1), '^.*-', '')), '0# ');

  k := public.card_reference_key(base);
  k_dash := public.card_reference_key(split_part(base, ' - ', 1));
  if k = '' and code = '' then return; end if;

  want := public.card_reference_notes(concat_ws(' ',
    (select string_agg(m[1], ' ') from regexp_matches(raw, '[(\[]([^)\]]*)[)\]]', 'g') m), p_printing));
  -- "(TR)", "(SP)" and "(Manga)" in a name are rarities.
  if want_rarity = '' then
    want_rarity := case when 'manga' = any(want) then 'manga rare' when 'tr' = any(want) then 'treasure rare'
      when 'sp' = any(want) and p_game = 'One Piece' then 'special rare'
      when 'sp' = any(want) then 'special' else '' end;
  end if;
  select coalesce(array_agg(lower(replace(m[1], '-', ''))), '{}') into set_codes
  from regexp_matches(upper(coalesce(p_set, '')), '\m([A-Z]{2,4}-?[0-9]{2})\M', 'g') m;

  return query
  -- Materialized so each card's key is worked out once, not once per use.
  with cards as materialized (
    select c.*, s.name as set_name, s.code as set_code,
      public.card_reference_key(regexp_replace(regexp_replace(c.name, '\([^)]*\)|\[[^\]]*\]', ' ', 'g'), code_re, ' ', 'g')) as key
    from public.card_reference c
    join public.card_reference_sets s on s.id = c.set_id
    where s.game = p_game
  ), found as (
    -- How the name matched: 5 exact including its notes (staff often paste
    -- TCGplayer's own name), 4 exact without them, 3 contains it, 2 only the part before
    -- " - ", 1 the card's name is inside ours ("Vinsmoke Sanji" / "Sanji"),
    -- 0 the full code alone. Only the best kind found is kept (3 to 5
    -- count as one kind).
    select x.*, case
        when k <> '' and key = k then
          case when public.card_reference_key(x.name) = raw_key then 5 else 4 end
        when k <> '' and strpos(key, k) > 0 then 3
        when k_dash <> '' and k_dash <> k and strpos(key, k_dash) > 0 then 2
        when length(key) >= 4 and strpos(k, key) > 0 then 1
        when code <> '' and upper(x.number) = code then 0
      end as name_match,
      case
        when code <> '' and upper(x.number) = code then 2
        when num <> '' and ltrim(lower(regexp_replace(split_part(x.number, '/', 1), '^.*-', '')), '0') = num then 1
        else 0
      end as number_match
    from cards x
  ), named as (
    select f.*, max(least(f.name_match, 3)) over () as best_name
    from found f where f.name_match is not null
  ), numbered as (
    select n.*, max(n.number_match) over () as best_number
    from named n where least(n.name_match, 3) = n.best_name or n.number_match = 2
  ), in_set as (
    select n.*, case
        when set_key = '' then 0
        when public.card_reference_key(n.set_code) = set_key
          or lower(replace(n.set_code, '-', '')) = any(set_codes)
          or public.card_reference_key(n.set_name) = set_key
          or public.card_reference_key(regexp_replace(n.set_name, '^[^:]*: ', '')) = set_key then 3
        when length(set_key) >= 4 and (
          strpos(public.card_reference_key(n.set_name), set_key) > 0
          or (length(n.set_name) >= 6
            and strpos(set_key, public.card_reference_key(regexp_replace(n.set_name, '^[^:]*: ', ''))) > 0)) then 2
        when lower(split_part(n.number, '-', 1)) = any(set_codes) then 1
        else 0
      end as set_match
    from numbered n
    -- When only part of our name matched, a bare number proves little, so it
    -- orders the results instead of narrowing them.
    where n.number_match = n.best_number or (n.best_name = 1 and n.best_number < 2)
  ), narrowed as (
    select i.*, max(i.set_match) over () as best_set from in_set i
  ), scored as (
    select n.*,
      -- Notes: +2 for each one asked for, -1 if the print has others. With
      -- none asked for, the plain print comes first.
      2 * (select count(*) from unnest(h.have) w where w = any(want))::int
        - (exists (select 1 from unnest(h.have) w where not w = any(want)))::int as notes_match,
      (want_rarity <> '' and lower(n.rarity) = want_rarity)::int as rarity_match
    from narrowed n
    cross join lateral (select public.card_reference_notes(
      (select string_agg(m[1], ' ') from regexp_matches(n.name, '[(\[]([^)\]]*)[)\]]', 'g') m)) as have) h
    where n.set_match = n.best_set
  ), ranked as (
    select s.*,
      rank() over w as place,
      count(*) over () as total
    from scored s
    -- A full-name match only counts first when the name says which version
    -- it is, or nothing (Printing) asks for another one.
    window w as (order by (case when s.name_match = 1 then length(s.key) else 0 end) desc, s.number_match desc,
      (s.name_match = 5 and (want = '{}' or raw ~ '[(\[]')) desc, (s.name_match = 4) desc, s.rarity_match desc, s.notes_match desc)
  )
  select r.id, r.name, r.number, r.set_name, r.rarity, r.price, r.has_picture,
    case
      when count(*) filter (where r.place = 1) over () > 1 then 'guess'
      -- We were given a number and no card with this name has it.
      when num <> '' and r.number_match = 0 then 'guess'
      when r.number_match = 2 and r.name_match > 0 or r.number_match = 1 and r.name_match > 1 then 'number'
      when r.name_match >= 3 and r.best_set > 0 then 'set'
      when r.name_match = 5 or (r.name_match >= 3 and r.total = 1) then 'only_print'
      else 'guess'
    end
  from ranked r
  order by r.place, (r.price is null), r.id
  limit least(greatest(coalesce(p_limit, 20), 1), 50);
end $$;

revoke all on function public.card_reference_save_set(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.card_reference_set_prices(jsonb) from public, anon, authenticated;
revoke all on function public.card_reference_search(text, text, text, text, text, text, int) from public, anon;
grant execute on function public.card_reference_save_set(jsonb, jsonb) to service_role;
grant execute on function public.card_reference_set_prices(jsonb) to service_role;
grant execute on function public.card_reference_search(text, text, text, text, text, text, int) to authenticated, service_role;

-- Prices logged for these games before 2026-12-24 came from Egman's first
-- name match, often another print, so comparing them with ours would show
-- climbs that never happened. Same view as phase21, without those rows.
create or replace view public.price_movers with (security_invoker = true) as
with recent as (
  select sku, name, game, price, checked_at
  from public.price_history
  where checked_at >= now() - interval '30 days'
    and (game not in ('One Piece', 'Riftbound', 'Gundam') or checked_at >= '2026-12-24')
),
first_seen as (
  select distinct on (sku) sku, price as first_price, checked_at as first_at
  from recent order by sku, checked_at asc
),
last_seen as (
  select distinct on (sku) sku, name, game, price as last_price, checked_at as last_at
  from recent order by sku, checked_at desc
)
select l.sku, l.name, l.game, f.first_price, l.last_price, f.first_at, l.last_at,
  round((l.last_price - f.first_price) / nullif(f.first_price, 0) * 100, 1) as pct_change
from last_seen l
join first_seen f using (sku)
where l.last_at - f.first_at >= interval '7 days';

revoke all on public.price_movers from anon;
grant select on public.price_movers to authenticated;

-- So the app sees the new table right away.
notify pgrst, 'reload schema';
