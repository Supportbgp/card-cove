import { dbClearCatalog, dbLoadAll, dbSaveCardsChanges, dbUpsertCards } from '../lib/db.js';
import { pendingWriteCount } from '../lib/writeQueue.js';

// Saves an Import / Export → Cards import to the catalog (docs/history.md
// "Merge imports keep what the file leaves out" and "Imports without SKUs no
// longer replace other cards").
export function useCatalogImport({ catalogRef, setCatalog, setQueue, toast }) {
  // mergeBases: sku -> the catalog copy ImportPanel merged that row from.
  // Resolves to 'refused' (new rows not saved), 'waiting' (kept on this
  // device until the connection is back) or 'saved'.
  async function handleImport(newRows, mode, mergeBases = new Map()) {
    if (mode === "replace") {
      await dbClearCatalog(toast);
      const added = await dbUpsertCards(newRows, toast);
      if (!added.ok && !added.queued) return reloadAfterImport('refused');
    } else {
      // A card already in the catalog saves only the columns it changed, diffed
      // against the copy it was merged from (like Edit); new rows go in whole.
      const bySku = new Map(catalogRef.current.map(c => [c.sku, c]));
      const pairs = [];
      const fresh = [];
      for (const row of newRows) {
        const before = mergeBases.get(row.sku) || bySku.get(row.sku);
        if (before) pairs.push({ before, after: row });
        else fresh.push(row);
      }
      // Nothing else is saved if the new cards are refused, so a retry is clean.
      const added = await dbUpsertCards(fresh, toast);
      if (!added.ok && !added.queued) return 'refused';
      await dbSaveCardsChanges(pairs, toast);
      // Reloading now would hide the waiting cards, and they'd get imported again.
      if (pendingWriteCount()) {
        const imported = new Map(newRows.map(r => [r.sku, r]));
        setCatalog(prev => prev.filter(c => !imported.has(c.sku)).concat([...imported.values()]));
      }
    }
    return pendingWriteCount() ? 'waiting' : reloadAfterImport('saved');
  }

  async function reloadAfterImport(result) {
    const { catalog: c, queue: q } = await dbLoadAll(toast);
    setCatalog(c);
    setQueue(q);
    return result;
  }

  return handleImport;
}
