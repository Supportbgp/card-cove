import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDeletes } from './useDeletes.js';
import { dbDeleteCards } from '../lib/db.js';
import { dbLoadDeletedCards, dbRestoreCards } from '../lib/deletesDb.js';
import { pendingWriteCount } from '../lib/writeQueue.js';

vi.mock('../lib/db.js', () => ({ dbDeleteCards: vi.fn() }));
vi.mock('../lib/deletesDb.js', () => ({ dbLoadDeletedCards: vi.fn(), dbRestoreCards: vi.fn() }));
vi.mock('../lib/writeQueue.js', () => ({ pendingWriteCount: vi.fn(() => 0) }));

const card = (sku, extra = {}) => ({ sku, name: `Card ${sku}`, location: 'Old binder', imageUrl: '', imageData: '', photoUrl: '', photoData: '', ...extra });

function setup(start, links = {}) {
  const catalogRef = { current: start };
  const setCatalog = vi.fn((fn) => { catalogRef.current = fn(catalogRef.current); });
  const toast = vi.fn();
  const { result } = renderHook(() => useDeletes({ catalogRef, setCatalog, toast, quotes: links.quotes || [], openings: [] }));
  const undo = () => act(() => toast.mock.calls.at(-1)[2].action.onClick());
  return { catalogRef, toast, api: result.current, undo };
}

beforeEach(() => {
  vi.clearAllMocks();
  pendingWriteCount.mockReturnValue(0);
  dbDeleteCards.mockResolvedValue({ ok: true });
  dbRestoreCards.mockResolvedValue({ ok: true });
  dbLoadDeletedCards.mockResolvedValue(new Map());
});

describe('useDeletes', () => {
  it('undo puts back the row the database deleted, with this device\'s picture', async () => {
    const t = setup([card('a', { photoUrl: 'local', photoData: 'data:x' }), card('b')]);
    dbLoadDeletedCards.mockResolvedValue(new Map([['a', card('a', { location: 'New binder' })]]));
    await act(() => t.api.deleteCards(['a']));
    expect(t.catalogRef.current.map(c => c.sku)).toEqual(['b']);
    await t.undo();
    expect(dbRestoreCards.mock.calls[0][0]).toMatchObject([{ sku: 'a', location: 'New binder', photoUrl: 'local', photoData: 'data:x' }]);
    expect(t.catalogRef.current).toHaveLength(2);
  });

  it('undo uses this device\'s copy while saves are waiting', async () => {
    const t = setup([card('a')]);
    dbDeleteCards.mockResolvedValue({ ok: false, queued: true });
    pendingWriteCount.mockReturnValue(1);
    await act(() => t.api.deleteCards(['a']));
    await t.undo();
    expect(dbLoadDeletedCards).not.toHaveBeenCalled();
    expect(t.catalogRef.current[0]).toMatchObject({ sku: 'a', location: 'Old binder' });
  });

  it('keeps the cards on screen when the database refuses the delete', async () => {
    const t = setup([card('a')]);
    dbDeleteCards.mockResolvedValue({ ok: false, queued: false });
    await act(() => t.api.deleteCards(['a']));
    expect(t.catalogRef.current).toHaveLength(1);
    expect(t.toast).not.toHaveBeenCalled();
  });

  it('skips a card that is already back, and drops a link to a deleted quote', async () => {
    const t = setup([card('a')], { quotes: [{ id: 'q1' }] });
    let ok;
    await act(async () => { ok = await t.api.restoreCards([card('a')]); });
    expect(ok).toBe(false);
    expect(dbRestoreCards).not.toHaveBeenCalled();
    await act(() => t.api.restoreCards([card('b', { sourceQuoteId: 'gone' }), card('c', { sourceQuoteId: 'q1' })]));
    expect(dbRestoreCards.mock.calls[0][0].map(c => c.sourceQuoteId)).toEqual([null, 'q1']);
  });

  it('reports a refused restore and adds nothing', async () => {
    const t = setup([]);
    dbRestoreCards.mockResolvedValue({ ok: false, queued: false });
    let ok;
    await act(async () => { ok = await t.api.restoreCards([card('a')]); });
    expect(ok).toBe(false);
    expect(t.catalogRef.current).toHaveLength(0);
  });
});
