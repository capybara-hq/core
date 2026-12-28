import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { useDesignT } from "../provider";
import { ClassForms } from "../shell/class-forms";
import { CompactBoard, LoadingBoard } from "./board/parts";
import { type BoardCard, type BoardPlace, type BoardProps, isPromise } from "./board/types";
import { WideBoard } from "./board/wide-board";

export { BoardFrame } from "./board/parts";
export {
  BOARD_ACTIVATION,
  type BoardCard,
  type BoardColumn,
  type BoardPlace,
  type BoardProps,
} from "./board/types";

/**
 * A kanban board (spec §6.69; plugin full pages design §6): columns of cards; pointer drag and a
 * keyboard model by position from 600 up, a Move to… menu per card on compact (`ClassForms`).
 */
export function Board<C extends BoardCard>(props: BoardProps<C>) {
  const { columns, cards, renderCard, onMove, canMove, onOpen, empty, loading } = props;
  const t = useDesignT();
  const instructionsId = useId();
  const [said, setSaid] = useState("");
  // A move waiting for its promise; once settled it stays applied until `cards` change.
  const [pending, setPending] = useState<{
    move: BoardPlace;
    token: object;
    settledWith?: C[];
  } | null>(null);
  const cardsRef = useRef(cards);
  useLayoutEffect(() => {
    cardsRef.current = cards;
  }, [cards]);
  const committed =
    pending && (pending.settledWith === undefined || pending.settledWith === cards)
      ? pending.move
      : null;

  const commit = useCallback(
    (move: BoardPlace) => {
      const result = onMove(move.cardId, move.columnId, move.index);
      if (!isPromise(result)) {
        setPending(null);
        return;
      }
      const token = {};
      setPending({ move, token });
      result.then(
        () => setPending((p) => (p?.token === token ? { ...p, settledWith: cardsRef.current } : p)),
        () => setPending((p) => (p?.token === token ? null : p)),
      );
    },
    [onMove],
  );

  const live = (
    <span className="cb-sr-only" data-part="board-live" role="status" aria-live="polite">
      {said}
    </span>
  );

  if (!loading && cards.length === 0 && empty !== undefined && empty !== null) {
    return (
      <div className="cb-board-root" data-part="board-root">
        {empty}
        {live}
      </div>
    );
  }

  const shared = { columns, cards, renderCard, canMove, onOpen, committed, commit, say: setSaid };
  return (
    <div className="cb-board-root" data-part="board-root">
      {loading ? (
        <ClassForms
          compact={<LoadingBoard columns={columns} form="compact" />}
          wide={<LoadingBoard columns={columns} form="wide" />}
        />
      ) : (
        <ClassForms
          compact={<CompactBoard {...shared} />}
          wide={<WideBoard {...shared} instructionsId={instructionsId} />}
        />
      )}
      <span id={instructionsId} className="cb-sr-only">
        {t("board.instructions")}
      </span>
      {live}
    </div>
  );
}
