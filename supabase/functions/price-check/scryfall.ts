// Magic prices from Scryfall, within its published limit of 2 searches (or
// batch lookups) per second. The check used to send one search per card, 3 at
// a time with no pause, so once a batch had many Magic cards most of them
// were refused. Now every name goes out in one or two batch lookups
// (/cards/collection, up to 75 names each), and only the names that finds
// nothing for are searched, one at a time.
//
// No Deno-only APIs, so the Vitest suite can test it (same as auth.ts).

const API = "https://api.scryfall.com";
const BATCH_SIZE = 75;
const GAP_MS = 600;
// How long to wait after a 429 when Scryfall doesn't say, and the most we'll
// wait when it does: the whole run has to fit in Supabase's 150 seconds.
const DEFAULT_WAIT_MS = 10000;
const MAX_WAIT_MS = 15000;
// Everything waits on these requests, so one that never answers must give up.
const TIMEOUT_MS = 10000;

// Scryfall requires a real User-Agent and an Accept header.
const HEADERS = { "User-Agent": "CardCove-PriceCheck/1.0", Accept: "application/json" };

const nameKey = (name: string) => String(name || "").trim().toLowerCase();

export function scryfallPrice(card: any): number | null {
  const p = (card && card.prices) || {};
  const usd = p.usd ?? p.usd_foil ?? p.usd_etched ?? p.usd_glossy;
  return usd == null ? null : Number(usd);
}

// Scryfall's search matches each word separately and sorts alphabetically
// ("Sol Ring" came back as "Searing Soloist" first), so prefer the card
// really called that, or whose front face is.
export function pickByName(cards: any[], name: string): any {
  const wanted = nameKey(name);
  return cards.find((c) => {
    const n = nameKey(c.name);
    return n === wanted || n.split(" // ")[0] === wanted;
  }) || cards[0] || null;
}

function toResult(card: any) {
  const price = scryfallPrice(card);
  const face = (card.card_faces && card.card_faces[0]) || {};
  return {
    price,
    reason: price == null ? "no_price" : null,
    match: {
      name: card.name || "", set: card.set_name || "", number: card.collector_number || "",
      image: (card.image_uris && card.image_uris.normal) || (face.image_uris && face.image_uris.normal) || "",
      url: (card.purchase_uris && card.purchase_uris.tcgplayer) || "", basis: null,
    },
  };
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// One per run. `errors` counts Scryfall's refusals by HTTP status, for the
// run's own report.
export function createScryfall({ fetchFn = fetch, sleep = defaultSleep }: {
  fetchFn?: (url: string, init?: any) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
} = {}) {
  const errors: Record<string, number> = {};
  const byName = new Map<string, any>();
  let blocked = false;
  let first = true;
  let queue: Promise<unknown> = Promise.resolve();

  async function send(url: string, init: any): Promise<Response | null> {
    // Still refused after waiting: stop asking for the rest of this run.
    if (blocked) return null;
    for (let attempt = 0; ; attempt++) {
      if (!first) await sleep(GAP_MS);
      first = false;
      let res: Response | null = null;
      try {
        res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        // Counted below as a network error.
      }
      if (res && (res.ok || res.status === 404)) return res;
      const status = res ? String(res.status) : "network";
      errors[status] = (errors[status] || 0) + 1;
      const limited = status === "429";
      const retryable = !res || limited || res.status >= 500;
      if (attempt > 0 || !retryable) {
        if (limited) blocked = true;
        return null;
      }
      if (limited) {
        const seconds = Number(res!.headers.get("retry-after"));
        await sleep(seconds > 0 ? Math.min(seconds * 1000, MAX_WAIT_MS) : DEFAULT_WAIT_MS);
      }
    }
  }

  // One request at a time, however many cards are being checked at once.
  function request(url: string, init: any = {}): Promise<Response | null> {
    const run = queue.then(() => send(url, { ...init, headers: { ...HEADERS, ...init.headers } }));
    queue = run.catch(() => null);
    return run;
  }

  // Looks every name up in as few requests as possible. A failed batch isn't
  // fatal: its names are searched one by one instead.
  async function loadNames(names: string[]) {
    const unique = [...new Map(names.filter((n) => nameKey(n)).map((n) => [nameKey(n), n])).values()];
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const identifiers = unique.slice(i, i + BATCH_SIZE).map((name) => ({ name }));
      const res = await request(`${API}/cards/collection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifiers }),
      });
      if (!res || !res.ok) continue;
      let cards = [];
      try {
        cards = (await res.json()).data || [];
      } catch {
        // This runs before any card of any game is checked, so an unreadable
        // reply must not stop the whole run.
        errors.unreadable = (errors.unreadable || 0) + 1;
      }
      for (const card of cards) {
        const full = nameKey(card.name);
        byName.set(full, card);
        const front = full.split(" // ")[0];
        if (!byName.has(front)) byName.set(front, card);
      }
    }
  }

  // `names`: the card's name first, then the broader one to try after it.
  async function lookup(names: string[]) {
    for (const name of names) {
      const card = byName.get(nameKey(name));
      if (card) return toResult(card);
    }
    let reason = "no_match";
    for (const name of names) {
      const res = await request(`${API}/cards/search?q=${encodeURIComponent(name)}`);
      if (!res) {
        reason = "fetch_failed";
        continue;
      }
      // 404 is Scryfall's "no cards match".
      const card = res.ok ? pickByName((await res.json()).data || [], name) : null;
      if (card) return toResult(card);
    }
    return { price: null, reason, match: null };
  }

  return { loadNames, lookup, errors };
}
