-- Once a quote's or an opening's cards have been sent to Sorting, a save
-- can't take that back. Run in the Supabase SQL Editor. Re-runnable.
--
-- Why (Quote #138, 2026-11-29): a quote screen with an out-of-date copy
-- (open since before the quote was accepted, or a copy saved over it from
-- another device) saved the quote as "not sent to Sorting yet", and
-- accepting it again sent all 86 cards to Sorting a second time, though
-- they were already in Catalog. The app now re-reads the quote before
-- sending anything (App.jsx handleSaveQuote, useOpenings), and these
-- triggers make sure no save, from any version of the app, can clear the
-- flag or move an accepted quote back to in progress / rejected.

create or replace function public.keep_quote_sent_to_sorting()
returns trigger
language plpgsql
as $$
begin
  if old.converted_to_catalog then
    new.converted_to_catalog := true;
    -- Switching between Accepted Cash and Accepted Store Credit is still
    -- fine; anything else (blank, rejected) keeps the old status.
    if new.offer_status is distinct from old.offer_status
       and coalesce(new.offer_status, '') not in ('accepted_cash', 'accepted_store_credit') then
      new.offer_status := old.offer_status;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists keep_quote_sent_to_sorting on public.quotes;
create trigger keep_quote_sent_to_sorting
  before update on public.quotes
  for each row execute function public.keep_quote_sent_to_sorting();

create or replace function public.keep_opening_sent_to_sorting()
returns trigger
language plpgsql
as $$
begin
  if old.moved_to_sorting then
    new.moved_to_sorting := true;
    new.status := 'done';
  end if;
  return new;
end;
$$;

drop trigger if exists keep_opening_sent_to_sorting on public.openings;
create trigger keep_opening_sent_to_sorting
  before update on public.openings
  for each row execute function public.keep_opening_sent_to_sorting();
