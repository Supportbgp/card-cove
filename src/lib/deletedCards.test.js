import { describe, it, expect } from 'vitest';
import { deleteImpact, restoreOverlap, latestDeleteIds, listNames } from './deletedCards.js';

const card = (sku, name, extra = {}) => ({ sku, name, itemType: 'single', game: 'Magic', set: 'OTJ', qty: 1, sold: false, location: 'Backlog', ...extra });

describe('deleteImpact', () => {
  const a1 = card('a1', 'Kambal');
  const a2 = card('a2', ' kambal ', { condition: 'LP', location: 'Show' });
  const b = card('b', 'Icetill');

  it('flags a card whose every copy is selected', () => {
    expect(deleteImpact([a1, a2], [a1, a2, b])).toEqual({ allCopies: ['Kambal'], onlyCopies: [] });
  });
  it('is quiet when a copy stays', () => {
    expect(deleteImpact([a1], [a1, a2, b])).toEqual({ allCopies: [], onlyCopies: [] });
  });
  it('separates single copies, and a different set is a different card', () => {
    const other = card('b2', 'Icetill', { set: 'EOE' });
    expect(deleteImpact([b], [b, other])).toEqual({ allCopies: [], onlyCopies: ['Icetill'] });
  });
  it('a slab left behind is not a copy of the raw card', () => {
    expect(deleteImpact([b], [b, card('b3', 'Icetill', { itemType: 'slab' })]).onlyCopies).toEqual(['Icetill']);
  });
  it('sold or empty rows neither count as a copy left nor raise a warning', () => {
    const sold = card('a3', 'Kambal', { sold: true, qty: 0 });
    expect(deleteImpact([a1], [a1, sold]).onlyCopies).toEqual(['Kambal']);
    expect(deleteImpact([sold], [sold])).toEqual({ allCopies: [], onlyCopies: [] });
  });
});

describe('restoreOverlap', () => {
  it('says when the copy in the catalog was sold, preferring one in stock', () => {
    const sold = card('m1', 'Magda', { sold: true, qty: 0 });
    expect(restoreOverlap([card('y', 'Magda')], [sold]).alreadyHere).toEqual(['Magda (sold)']);
    expect(restoreOverlap([card('y', 'Magda')], [sold, card('m2', 'Magda')]).alreadyHere).toEqual(['Magda (Backlog)']);
  });
  it('names cards already in stock and cards picked twice', () => {
    const r = restoreOverlap([card('x1', 'Oko'), card('x2', 'Oko'), card('y', 'Magda')], [card('m', 'Magda')]);
    expect(r).toEqual({ alreadyHere: ['Magda (Backlog)'], pickedTwice: ['Oko'] });
  });
});

describe('latestDeleteIds', () => {
  it('keeps only the newest delete of each card', () => {
    const list = [
      { id: 4, sku: 'a', action: 'delete' }, { id: 3, sku: 'a', action: 'insert' },
      { id: 2, sku: 'a', action: 'delete' }, { id: 1, sku: 'b', action: 'delete' },
    ];
    expect([...latestDeleteIds(list)]).toEqual([4, 1]);
  });
});

describe('listNames', () => {
  it('shortens a long list', () => {
    expect(listNames(['a', 'b'])).toBe('a, b');
    expect(listNames(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('a, b, c, d and 2 more');
  });
});
