import { describe, it, expect, vi } from 'vitest';
import { createScryfall, pickByName, scryfallPrice } from './scryfall.ts';

const card = (name: string, usd: string | null = '10.00') => ({
  name, set_name: 'Test Set', collector_number: '7', prices: { usd },
  image_uris: { normal: 'https://img/x.jpg' }, purchase_uris: { tcgplayer: 'https://www.tcgplayer.com/product/1' },
});
const reply = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function setup(handler: (url: string, init: any) => Response | Promise<Response>) {
  const fetchFn = vi.fn(async (url: string, init?: any) => handler(url, init));
  const sleep = vi.fn(async (_ms: number) => {});
  return { client: createScryfall({ fetchFn, sleep }), fetchFn, sleep };
}

describe('scryfallPrice / pickByName', () => {
  it('falls back to the foil price', () => {
    expect(scryfallPrice({ prices: { usd: null, usd_foil: '26.10' } })).toBe(26.1);
    expect(scryfallPrice({ prices: { usd: null } })).toBeNull();
  });
  it('prefers the exact name, including a front face', () => {
    expect(pickByName([card('Searing Soloist'), card('Sol Ring')], 'sol ring').name).toBe('Sol Ring');
    expect(pickByName([card('A'), card('Birgi // Harnfel')], 'Birgi').name).toBe('Birgi // Harnfel');
    expect(pickByName([], 'x')).toBeNull();
  });
});

describe('createScryfall', () => {
  it('prices every card in a batch from one request', async () => {
    const { client, fetchFn } = setup(() => reply({ data: [card('Natural Order', '34.98'), card('Birgi // Harnfel')] }));
    await client.loadNames(['Natural Order', 'natural order', 'Birgi']);
    expect((await client.lookup(['Natural Order'])).price).toBe(34.98);
    expect((await client.lookup(['Birgi'])).match.name).toBe('Birgi // Harnfel');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).identifiers).toHaveLength(2);
    expect(fetchFn.mock.calls[0][1].headers['User-Agent']).toMatch(/CardCove/);
  });

  it('splits more than 75 names into several requests', async () => {
    const { client, fetchFn } = setup(() => reply({ data: [] }));
    await client.loadNames(Array.from({ length: 80 }, (_, i) => `Card ${i}`));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('searches names the batch did not find, broader name last, never two at once', async () => {
    let inFlight = 0, most = 0;
    const { client, fetchFn, sleep } = setup(async (url) => {
      most = Math.max(most, ++inFlight);
      await Promise.resolve();
      inFlight--;
      if (url.includes('/collection')) return reply({ data: [] });
      return url.endsWith(encodeURIComponent("Helm's Deep")) ? reply({ data: [card('Shinka')] }) : reply({}, 404);
    });
    await client.loadNames(["Helm's Deep"]);
    const [found, missing] = await Promise.all([
      client.lookup(["Helm's Deep - Shinka", "Helm's Deep"]),
      client.lookup(['Not A Card']),
    ]);
    expect(found.match.name).toBe('Shinka');
    expect(missing).toMatchObject({ price: null, reason: 'no_match' });
    expect(most).toBe(1);
    expect(sleep).toHaveBeenCalledTimes(fetchFn.mock.calls.length - 1);
    expect(client.errors).toEqual({});
  });

  it('waits as long as Scryfall asks after a 429, then retries', async () => {
    let n = 0;
    const { client, sleep } = setup(() => (n++ === 0 ? reply({}, 429, { 'retry-after': '3' }) : reply({ data: [card('Opt')] })));
    expect((await client.lookup(['Opt'])).price).toBe(10);
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(client.errors).toEqual({ 429: 1 });
  });

  it('stops asking for the rest of the run when still refused', async () => {
    const { client, fetchFn } = setup(() => reply({}, 429, { 'retry-after': '9999' }));
    await client.loadNames(['A', 'B']);
    expect(await client.lookup(['A'])).toMatchObject({ price: null, reason: 'fetch_failed' });
    expect(await client.lookup(['B'])).toMatchObject({ reason: 'fetch_failed' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('falls back to searching when the batch lookup fails', async () => {
    const { client } = setup((url) => (url.includes('/collection') ? reply({}, 500) : reply({ data: [card('Opt', null)] })));
    await client.loadNames(['Opt']);
    expect(await client.lookup(['Opt'])).toMatchObject({ price: null, reason: 'no_price' });
    expect(client.errors).toEqual({ 500: 2 });
  });

  it('survives an unreadable batch reply', async () => {
    const { client } = setup((url) => (url.includes('/collection') ? new Response('<html>') : reply({ data: [card('Opt')] })));
    await client.loadNames(['Opt']);
    expect((await client.lookup(['Opt'])).price).toBe(10);
    expect(client.errors).toEqual({ unreadable: 1 });
  });

  it('gives every request a time limit', async () => {
    const { client, fetchFn } = setup(() => reply({ data: [card('Opt')] }));
    await client.loadNames(['Opt']);
    await client.lookup(['Other']);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchFn.mock.calls) expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('counts a dropped connection as a failure, not a missing card', async () => {
    const { client } = setup(() => { throw new Error('offline'); });
    expect((await client.lookup(['Opt'])).reason).toBe('fetch_failed');
    expect(client.errors).toEqual({ network: 2 });
  });
});
