import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cardFromHistory, dropDeadLinks } from './deletesDb.js';

const replies = vi.hoisted(() => ({}));
vi.mock('./supabase.js', () => ({
  supabaseClient: { from: (table) => ({ select: () => ({ in: async () => replies[table] }) }) },
}));

beforeEach(() => {
  replies.quotes = { data: [{ id: 'q1' }], error: null };
  replies.openings = { data: [], error: null };
});

describe('dropDeadLinks', () => {
  it('drops only links the database says are gone', async () => {
    const out = await dropDeadLinks([
      { sku: 'a', sourceQuoteId: 'q1', sourceOpeningId: null },
      { sku: 'b', sourceQuoteId: 'q2', sourceOpeningId: 'o1' },
    ]);
    expect(out.map(c => [c.sourceQuoteId, c.sourceOpeningId])).toEqual([['q1', null], [null, null]]);
  });
  it('keeps a link it could not check', async () => {
    replies.openings = { data: null, error: { message: 'offline' } };
    expect((await dropDeadLinks([{ sku: 'a', sourceQuoteId: null, sourceOpeningId: 'o1' }]))[0].sourceOpeningId).toBe('o1');
  });
});

describe('cardFromHistory', () => {
  it('rebuilds the whole card, without uploaded pictures', () => {
    const card = cardFromHistory({ sku: 'a', changes: {
      name: 'Oko', set_name: 'ELD', game: 'Magic', qty: 2, price: 12.5, cost: 6, base_price: 15, location: 'Case', notes: 'n',
      item_type: 'single', sold: false, pos_channel: false, photo_url: '', image_url: 'https://img/x.jpg', source_quote_id: 'q1',
    } });
    expect(card).toMatchObject({
      sku: 'a', name: 'Oko', set: 'ELD', qty: 2, price: 12.5, cost: 6, basePrice: 15, location: 'Case', notes: 'n',
      posChannel: false, imageUrl: 'https://img/x.jpg', photoUrl: '', photoData: '', sourceQuoteId: 'q1',
    });
  });
});
