import { useRef } from 'react';
import { dbDeleteCards } from '../lib/db.js';
import { dbLoadCardsBySku, dbLoadDeletedCards, dbRestoreCards, dropDeadLinks } from '../lib/deletesDb.js';
import { pendingWriteCount } from '../lib/writeQueue.js';

const what = (cards) => (cards.length === 1 ? cards[0].name : `${cards.length} items`);

// Deleting catalog cards, with Undo in the toast, and restoring them later
// from Change history (docs/history.md "Undo and restore deleted cards").
export function useDeletes({ catalogRef, setCatalog, toast }) {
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

  // Resolves to whether the cards are back (or waiting to be saved).
  async function restoreCards(cards) {
    const here = new Set(catalogRef.current.map(c => c.sku));
    const now = Date.now();
    const wanted = cards.filter(c => !here.has(c.sku) && !restoring.current.has(c.sku))
      .map(c => ({ ...c, lastUpdated: now }));
    if (!wanted.length) return false;
    wanted.forEach(c => restoring.current.add(c.sku));
    try {
      const list = await dropDeadLinks(wanted);
      const result = await dbRestoreCards(list, toast);
      if (!result.ok && !result.queued) return false;
      // Someone else may have restored (and edited) one of these already; the
      // database kept theirs, so show that and not our copy.
      const saved = result.ok ? await dbLoadCardsBySku(list.map(c => c.sku)) : new Map();
      setCatalog(prev => {
        const have = new Set(prev.map(c => c.sku));
        return prev.concat(list.filter(c => !have.has(c.sku)).map(c => saved.get(c.sku) || c));
      });
      toast(`Restored ${what(list)}`);
      return true;
    } finally {
      wanted.forEach(c => restoring.current.delete(c.sku));
    }
  }

  return { deleteCards, restoreCards };
}
