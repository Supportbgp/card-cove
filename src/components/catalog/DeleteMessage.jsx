import { deleteImpact, listNames } from '../../lib/deletedCards.js';

// The text of the "Delete?" question: what goes, whether any copy is left,
// and how to get it back.
export default function DeleteMessage({ cards, catalog }) {
  const { allCopies, onlyCopies } = deleteImpact(cards, catalog);
  return (
    <>
      <span>
        {cards.length === 1 ? `${cards[0].name} will leave the catalog.` : 'They will leave the catalog.'}
        {' '}You can undo this right after, or restore {cards.length === 1 ? 'it' : 'them'} later from Change history.
      </span>
      {allCopies.length > 0 && (
        <span className="delete-warning" role="alert">
          <strong>
            {allCopies.length === 1 ? 'You selected every copy of this card, so none will be left: '
              : `You selected every copy of ${allCopies.length} cards, so none will be left: `}
          </strong>
          {listNames(allCopies)}. If you're removing duplicates, cancel and keep one of each.
        </span>
      )}
      {onlyCopies.length > 0 && (
        <span className="delete-note">
          {cards.length === 1 ? "It's the only one in stock."
            : `${onlyCopies.length} of them ${onlyCopies.length === 1 ? 'is' : 'are'} the only copy in stock: ${listNames(onlyCopies)}.`}
        </span>
      )}
    </>
  );
}
