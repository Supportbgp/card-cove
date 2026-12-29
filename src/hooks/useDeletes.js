import { useRef } from 'react';
import { dbDeleteCards } from '../lib/db.js';
import { dbLoadDeletedCards, dbRestoreCards } from '../lib/deletesDb.js';
import { pendingWriteCount } from '../lib/writeQueue.js';

const what = (cards) => (cards.length === 1 ? cards[0].name : `${cards.length} items`);

// Deleting catalog cards, with Undo in the toast, and restoring them later
// from Change history (docs/history.md "Undo and restore deleted cards").
export function useDeletes({ catalogRef, setCatalog, quotes, openings, toast }) {
  const restoring = useRef(new Set());

  async function deleteCards(skus) {
    const going = new Set(skus);
    const copies = catalogRef.current.filter(c => going.has(c.sku));
    const result = await dbDeleteCards(going, toast);
    // Rejected by the database (already reported): the cards are still there.
    if (!result.ok && !result.queued) return;
    setCatalog(prev => prev.filter(c => !going.has(c.sku)));
    if (copies.length) toast(`Deleted ${what(copies)}`, false, { action: { label: 'Undo', onClick: () => undoDelete(copies) } });
  }

  // This device's copies may be out of date, so what goes back is the row
  // the database deleted; the copy only fills in pictures, which the history
  // doesn't keep. While saves are waiting, the delete may not have reached
  // the database yet, so the copy is all there is.
  async function undoDelete(copies) {
    const deleted = pendingWriteCount() ? new Map() : await dbLoadDeletedCards(copies.map(c => c.sku));
    return restoreCards(copies.map((copy) => {
      const row = deleted.get(copy.sku);
      if (!row) return copy;
      return {
        ...row,
        ...(!row.imageUrl && copy.imageData ? { imageUrl: 'local', imageData: copy.imageData } : {}),
        ...(!row.photoUrl && copy.photoData ? { photoUrl: 'local', photoData: copy.photoData } : {}),
      };
    }));
  }

  // A quote or opening deleted since would make the database refuse the
  // card, so a link to one that's gone is dropped.
  function withLiveLinks(card) {
    const gone = (id, list) => id && list.length > 0 && !list.some(x => x.id === id);
    return {
      ...card,
      sourceQuoteId: gone(card.sourceQuoteId, quotes) ? null : card.sourceQuoteId,
      sourceOpeningId: gone(card.sourceOpeningId, openings) ? null : card.sourceOpeningId,
    };
  }

  // Resolves to whether the cards are back (or waiting to be saved).
  async function restoreCards(cards) {
    const here = new Set(catalogRef.current.map(c => c.sku));
    const now = Date.now();
    const list = cards.filter(c => !here.has(c.sku) && !restoring.current.has(c.sku))
      .map(c => ({ ...withLiveLinks(c), lastUpdated: now }));
    if (!list.length) return false;
    list.forEach(c => restoring.current.add(c.sku));
    try {
      const result = await dbRestoreCards(list, toast);
      if (!result.ok && !result.queued) return false;
      setCatalog(prev => {
        const have = new Set(prev.map(c => c.sku));
        return prev.concat(list.filter(c => !have.has(c.sku)));
      });
      toast(`Restored ${what(list)}`);
      return true;
    } finally {
      list.forEach(c => restoring.current.delete(c.sku));
    }
  }

  return { deleteCards, restoreCards };
}
