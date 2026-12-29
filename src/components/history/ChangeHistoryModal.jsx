import { useEffect, useMemo, useState } from 'react';
import { useUI } from '../../context/UIContext.jsx';
import { dbLoadRecentHistory } from '../../lib/db.js';
import { dbLoadDeletedCards } from '../../lib/deletesDb.js';
import { latestDeleteIds, listNames, restoreOverlap } from '../../lib/deletedCards.js';
import CardHistoryList from './CardHistoryList.jsx';

const plural = (n) => (n === 1 ? '1 card' : `${n} cards`);

// Footer → "Change history": the latest changes across the whole catalog,
// searchable by card name, SKU or binder ("where did the Power Packs cards
// go?"). Deleted cards can be put back from here, one by one or several at
// once.
export default function ChangeHistoryModal({ catalog = [], onRestore, onClose }) {
  const { toast, showConfirm } = useUI();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [deletedOnly, setDeletedOnly] = useState(false);
  const [entries, setEntries] = useState(null);
  const [picked, setPicked] = useState(new Set());
  const [restoring, setRestoring] = useState(false);
  // Shown in the window: a toast would sit behind it.
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setEntries(null);
    setPicked(new Set());
    dbLoadRecentHistory(query, toast, { deletedOnly }).then((rows) => { if (live) setEntries(rows); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, deletedOnly]);

  const here = useMemo(() => new Set(catalog.map(c => c.sku)), [catalog]);
  const latest = useMemo(() => latestDeleteIds(entries || []), [entries]);
  const restorable = (entries || []).filter(e => latest.has(e.id) && !here.has(e.sku)).map(e => e.sku);
  const pickedNow = restorable.filter(sku => picked.has(sku));

  function togglePicked(sku) {
    setPicked(prev => {
      const next = new Set(prev);
      if (!next.delete(sku)) next.add(sku);
      return next;
    });
  }

  async function restore(skus) {
    if (restoring || !skus.length) return;
    setRestoring(true);
    setError('');
    try {
      // The newest deleted version of each, whatever the search is showing.
      const found = await dbLoadDeletedCards(skus);
      const cards = skus.map(sku => found.get(sku)).filter(Boolean);
      if (cards.length < skus.length) {
        setError("Couldn't load what was deleted, so nothing was restored. Try again.");
        return;
      }
      const { alreadyInStock, pickedTwice } = restoreOverlap(cards, catalog);
      if (cards.length > 1 || alreadyInStock.length) {
        const ok = await showConfirm((
          <>
            <span>{cards.length === 1 ? `${cards[0].name} goes back to the binder it was in.` : 'They go back to the binders they were in.'}</span>
            {alreadyInStock.length > 0 && (
              <span className="delete-warning">
                <strong>Already in stock: </strong>{listNames(alreadyInStock)}. Restoring adds another entry.
              </span>
            )}
            {pickedTwice.length > 0 && (
              <span className="delete-warning">
                <strong>Selected more than once: </strong>{listNames(pickedTwice)}. If they were duplicates, restore only one of each.
              </span>
            )}
          </>
        ), cards.length === 1 ? 'Restore this card?' : `Restore ${cards.length} cards?`, { confirmLabel: 'Restore', safe: true });
        if (!ok) return;
      }
      if (await onRestore(cards)) setPicked(new Set());
      else setError("Couldn't restore. Nothing was changed.");
    } finally {
      setRestoring(false);
    }
  }

  function renderActions(entry) {
    if (!onRestore || !latest.has(entry.id)) return null;
    if (here.has(entry.sku)) return <p className="history-back">Back in the catalog</p>;
    const label = entry.name || entry.sku;
    return (
      <div className="history-restore">
        {deletedOnly && (
          <label className="history-pick">
            <input type="checkbox" checked={picked.has(entry.sku)} onChange={() => togglePicked(entry.sku)} aria-label={`Select ${label}`} />
            Select
          </label>
        )}
        <button type="button" className="btn secondary small" disabled={restoring} aria-label={`Restore ${label}`}
          onClick={() => restore([entry.sku])}>Restore</button>
      </div>
    );
  }

  return (
    <div className="overlay show">
      <div className="modal xwide history-modal">
        <div className="modal-head">
          <div className="name">Change history</div>
          <div className="meta">
            Every change to a catalog card: added, moved, edited, sold or deleted, with the time. Newest first.
          </div>
        </div>
        <div className="modal-body">
          <form className="history-search" onSubmit={(e) => { e.preventDefault(); setQuery(search); }}>
            <label htmlFor="history_search">Card name, SKU or binder</label>
            <div className="history-search-row">
              <input id="history_search" type="search" value={search} placeholder="e.g. Kangaskhan or Power Packs"
                onChange={(e) => setSearch(e.target.value)} />
              <button type="submit" className="btn">Search</button>
              {query && <button type="button" className="btn ghost" onClick={() => { setSearch(''); setQuery(''); }}>Clear</button>}
            </div>
            <label className="history-pick history-deleted-only">
              <input type="checkbox" checked={deletedOnly} onChange={(e) => setDeletedOnly(e.target.checked)} />
              Only deleted cards
            </label>
          </form>
          {deletedOnly && <p className="history-empty">Photos uploaded from a device don't come back with a restored card.</p>}
          {deletedOnly && restorable.length > 0 && (
            <div className="history-bulk">
              <label className="history-pick">
                <input type="checkbox" checked={pickedNow.length === restorable.length}
                  onChange={(e) => setPicked(new Set(e.target.checked ? restorable : []))} />
                Select all {restorable.length}
              </label>
              <button type="button" className="btn" disabled={restoring || !pickedNow.length} onClick={() => restore(pickedNow)}>
                {restoring ? 'Restoring…' : pickedNow.length ? `Restore ${plural(pickedNow.length)}` : 'Restore selected'}
              </button>
            </div>
          )}
          {error && <div className="status-line err" role="alert">{error}</div>}
          {entries === null
            ? <p className="history-empty">Loading…</p>
            : <CardHistoryList entries={entries} showCard renderActions={renderActions}
                emptyText={query ? 'No changes match that search.' : deletedOnly ? 'No deleted cards recorded.' : 'No changes recorded yet.'} />}
        </div>
        <div className="modal-foot">
          <button className="btn secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
