import {
  closestCorners,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  type DragStartEvent,
  MouseSensor,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { guardRowActivation } from "../../controls/activation";
import { useDesignT } from "../../provider";
import { CardContent, Lane } from "./parts";
import {
  arrange,
  BOARD_ACTIVATION,
  type BoardCard,
  type BoardColumn,
  COLUMN_DROP,
  type FormProps,
  fill,
  type Held,
  type Lanes,
  type Over,
  reducedMotion,
  SILENT,
  where,
} from "./types";

// ── Wide: pointer drag (dnd-kit) and the keyboard model by position ─────────

function WideLane(props: Parameters<typeof Lane>[0]) {
  const { setNodeRef } = useDroppable({
    id: `${COLUMN_DROP}${props.column.id}`,
    data: { type: "column", columnId: props.column.id },
  });
  return <Lane {...props} laneRef={setNodeRef} />;
}

function SortableCard({
  id,
  columnId,
  register,
  tabStop,
  held,
  placeholder,
  describedBy,
  onKeyDown,
  onFocus,
  onClick,
  children,
}: {
  id: string;
  columnId: string;
  register(id: string, el: HTMLElement | null): void;
  tabStop: boolean;
  held: boolean;
  placeholder: boolean;
  describedBy: string;
  onKeyDown(e: KeyboardEvent<HTMLElement>): void;
  onFocus(): void;
  onClick(): void;
  children: ReactNode;
}) {
  const { setNodeRef, setActivatorNodeRef, listeners, transform, transition } = useSortable({
    id,
    data: { type: "card", columnId },
  });
  const activator = useCallback(
    (el: HTMLElement | null) => {
      setActivatorNodeRef(el);
      register(id, el);
    },
    [id, register, setActivatorNodeRef],
  );
  const style: CSSProperties | undefined = transform
    ? {
        transform: `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)`,
        // reduced motion: the cards make room without the slide (spec §6.69)
        ...(transition && !reducedMotion() ? { transition } : {}),
      }
    : undefined;
  return (
    <li ref={setNodeRef} className="cb-board-item" style={style}>
      {/* biome-ignore lint/a11y/useSemanticElements: the caller's content may hold blocks */}
      <div
        ref={activator}
        className="cb-board-card"
        data-part="board-card"
        data-card-id={id}
        data-drag-handle="true"
        data-held={held ? "true" : undefined}
        data-placeholder={placeholder ? "true" : undefined}
        role="button"
        tabIndex={tabStop ? 0 : -1}
        aria-describedby={describedBy}
        {...listeners}
        onKeyDownCapture={guardRowActivation}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onClick={onClick}
      >
        {children}
      </div>
    </li>
  );
}

function handleHeldKey<C extends BoardCard>({
  e,
  held,
  columns,
  lanes,
  moveHeld,
  drop,
  cancel,
}: {
  e: KeyboardEvent<HTMLElement>;
  held: Held;
  columns: BoardColumn[];
  lanes: Lanes<C>;
  moveHeld(next: Held): void;
  drop(final: { columnId: string; index: number }): void;
  cancel(): void;
}) {
  const lane = lanes.get(held.columnId) ?? [];
  const col = columns.findIndex((c) => c.id === held.columnId);
  switch (e.key) {
    case "ArrowUp":
    case "ArrowDown": {
      const index = Math.max(
        0,
        Math.min(lane.length - 1, held.index + (e.key === "ArrowUp" ? -1 : 1)),
      );
      if (index !== held.index) moveHeld({ ...held, index });
      break;
    }
    case "ArrowLeft":
    case "ArrowRight": {
      const target = columns[col + (e.key === "ArrowLeft" ? -1 : 1)];
      if (target) {
        const size = lanes.get(target.id)?.length ?? 0;
        moveHeld({ ...held, columnId: target.id, index: Math.min(held.index, size) });
      }
      break;
    }
    case " ":
    case "Enter":
      drop(held);
      break;
    case "Escape":
      cancel();
      break;
    case "Tab":
      cancel();
      return;
    default:
      return;
  }
  e.preventDefault();
}

function focusAdjacentColumn<C extends BoardCard>(
  columns: BoardColumn[],
  lanes: Lanes<C>,
  at: { columnId: string; index: number },
  step: -1 | 1,
  focusCard: (id: string | undefined) => void,
) {
  const col = columns.findIndex((c) => c.id === at.columnId);
  for (let i = col + step; i >= 0 && i < columns.length; i += step) {
    const next = lanes.get(columns[i]?.id ?? "") ?? [];
    if (next.length > 0) {
      focusCard(next[Math.min(at.index, next.length - 1)]?.id);
      break;
    }
  }
}

function handleIdleKey<C extends BoardCard>({
  e,
  id,
  columns,
  lanes,
  pick,
  onOpen,
  focusCard,
}: {
  e: KeyboardEvent<HTMLElement>;
  id: string;
  columns: BoardColumn[];
  lanes: Lanes<C>;
  pick(id: string, via: Held["via"]): void;
  onOpen: ((cardId: string) => void) | undefined;
  focusCard(id: string | undefined): void;
}) {
  const at = where(lanes, id);
  if (!at) return;
  const lane = lanes.get(at.columnId) ?? [];
  switch (e.key) {
    case " ":
      pick(id, "keyboard");
      break;
    case "Enter":
      onOpen?.(id);
      break;
    case "ArrowUp":
      focusCard(lane[at.index - 1]?.id);
      break;
    case "ArrowDown":
      focusCard(lane[at.index + 1]?.id);
      break;
    case "Home":
      focusCard(lane[0]?.id);
      break;
    case "End":
      focusCard(lane[lane.length - 1]?.id);
      break;
    case "ArrowLeft":
    case "ArrowRight":
      focusAdjacentColumn(columns, lanes, at, e.key === "ArrowLeft" ? -1 : 1, focusCard);
      break;
    default:
      return;
  }
  e.preventDefault();
}

function laneOverState(
  overColumn: BoardColumn | undefined,
  columnId: string,
  refused: boolean,
): Over {
  if (overColumn?.id !== columnId) return undefined;
  return refused ? "refused" : "true";
}

function resolveOverTarget<C extends BoardCard>(lanes: Lanes<C>, e: DragOverEvent | DragEndEvent) {
  const over = e.over;
  if (!over || over.id === e.active.id) return null;
  const data = over.data.current as { type?: string; columnId?: string } | undefined;
  if (data?.type === "column" && data.columnId) {
    return { columnId: data.columnId, card: null as string | null };
  }
  const at = where(lanes, String(over.id));
  return at ? { columnId: at.columnId, card: String(over.id) } : null;
}

export function WideBoard<C extends BoardCard>(p: FormProps<C> & { instructionsId: string }) {
  const { columns, cards, renderCard, canMove, onOpen, committed, commit, say } = p;
  const t = useDesignT();
  const [held, setHeld] = useState<Held | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const focusNext = useRef<string | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: BOARD_ACTIVATION.mouse }),
    useSensor(TouchSensor, { activationConstraint: BOARD_ACTIVATION.touch }),
  );

  const lanes = arrange(columns, cards, [committed, held]);
  const register = useCallback((id: string, el: HTMLElement | null) => {
    if (el) elements.current.set(id, el);
    else elements.current.delete(id);
  }, []);
  const first = columns.map((c) => lanes.get(c.id)?.[0]).find(Boolean);
  const stop = focusId && where(lanes, focusId) ? focusId : (first?.id ?? null);

  // A keyboard move remounts the card in its new column: give it the focus back.
  useLayoutEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    const el = elements.current.get(id);
    if (el && document.activeElement !== el) el.focus();
  });

  // Holding with the keyboard, a pointer press elsewhere puts the card back.
  useLayoutEffect(() => {
    if (held?.via !== "keyboard") return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && elements.current.get(held.cardId)?.contains(e.target)) return;
      cancel();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  });

  const columnById = (id: string) => columns.find((c) => c.id === id);
  const position = (columnId: string, index: number) => ({
    column: columnById(columnId)?.title ?? "",
    position: index + 1,
  });
  const cardById = (id: string) => cards.find((c) => c.id === id);
  const refusedAt = (cardId: string, columnId: string, origin: string) => {
    const card = cardById(cardId);
    return columnId !== origin && !!card && !!canMove && !canMove(card, columnId);
  };

  const sayOver = (next: Held) => {
    const column = columnById(next.columnId);
    const parts = [fill(t("board.position"), position(next.columnId, next.index))];
    if (refusedAt(next.cardId, next.columnId, next.origin.columnId)) {
      parts.push(t("board.refusedHere"));
    } else if (column?.locked && next.columnId !== next.origin.columnId) {
      parts.push(fill(t("board.locked"), { column: column.title }));
      if (column.hint) parts.push(column.hint);
    }
    say(parts.join(" "));
  };

  const pick = (id: string, via: Held["via"]) => {
    const at = where(lanes, id);
    if (!at) return;
    setHeld({ cardId: id, ...at, via, origin: at });
    say(fill(t("board.pickedUp"), position(at.columnId, at.index)));
  };

  const cancel = () => {
    if (!held) return;
    focusNext.current = held.via === "keyboard" ? held.cardId : null;
    setHeld(null);
    say(fill(t("board.cancelled"), position(held.origin.columnId, held.origin.index)));
  };

  const drop = (final: { columnId: string; index: number }) => {
    if (!held) return;
    const { origin, cardId } = held;
    focusNext.current = held.via === "keyboard" ? cardId : null;
    setHeld(null);
    if (final.columnId === origin.columnId && final.index === origin.index) {
      say(fill(t("board.cancelled"), position(origin.columnId, origin.index)));
      return;
    }
    if (refusedAt(cardId, final.columnId, origin.columnId)) {
      say(fill(t("board.refused"), { column: columnById(final.columnId)?.title ?? "" }));
      return;
    }
    commit({ cardId, columnId: final.columnId, index: final.index });
    say(fill(t("board.movedTo"), position(final.columnId, final.index)));
  };

  const moveHeld = (next: Held) => {
    focusNext.current = next.cardId;
    setHeld(next);
    sayOver(next);
  };

  const focusCard = (id: string | undefined) => {
    if (!id) return;
    setFocusId(id);
    elements.current.get(id)?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLElement>, id: string) => {
    if (held?.via === "keyboard" && held.cardId === id) {
      handleHeldKey({ e, held, columns, lanes, moveHeld, drop, cancel });
      return;
    }
    if (held) return;
    handleIdleKey({ e, id, columns, lanes, pick, onOpen, focusCard });
  };

  const onDragStart = (e: DragStartEvent) => {
    if (held) return;
    pick(String(e.active.id), "pointer");
  };
  const onDragOver = (e: DragOverEvent) => {
    if (held?.via !== "pointer") return;
    const target = resolveOverTarget(lanes, e);
    if (!target || target.columnId === held.columnId) return;
    const lane = lanes.get(target.columnId) ?? [];
    const index = target.card
      ? Math.max(
          0,
          lane.findIndex((c) => c.id === target.card),
        )
      : lane.length;
    const next = { ...held, columnId: target.columnId, index };
    setHeld(next);
    sayOver(next);
  };
  const onDragEnd = (e: DragEndEvent) => {
    if (held?.via !== "pointer") return;
    if (!e.over) {
      cancel();
      return;
    }
    const target = resolveOverTarget(lanes, e);
    let index = held.index;
    if (target?.card && target.columnId === held.columnId) {
      index = (lanes.get(held.columnId) ?? []).findIndex((c) => c.id === target.card);
    }
    drop({ columnId: held.columnId, index: Math.max(0, index) });
  };

  const overColumn =
    held && held.columnId !== held.origin.columnId ? columnById(held.columnId) : undefined;
  const refused = held ? refusedAt(held.cardId, held.columnId, held.origin.columnId) : false;
  const hint = overColumn?.locked && !refused ? overColumn.hint : undefined;
  const heldCard = held ? cardById(held.cardId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={cancel}
      accessibility={{ announcements: SILENT, screenReaderInstructions: { draggable: "" } }}
    >
      <div className="cb-board" data-part="board" data-dragging={held ? held.via : undefined}>
        {columns.map((column) => {
          const lane = lanes.get(column.id) ?? [];
          return (
            <WideLane
              key={column.id}
              column={column}
              over={laneOverState(overColumn, column.id, refused)}
              empty={lane.length === 0}
            >
              <SortableContext
                id={column.id}
                items={lane.map((c) => c.id)}
                strategy={verticalListSortingStrategy}
              >
                {lane.map((card) => {
                  const isHeld = held?.cardId === card.id;
                  return (
                    <SortableCard
                      key={card.id}
                      id={card.id}
                      columnId={column.id}
                      register={register}
                      tabStop={card.id === stop}
                      held={isHeld && held?.via === "keyboard"}
                      placeholder={isHeld && held?.via === "pointer"}
                      describedBy={p.instructionsId}
                      onKeyDown={(e) => onKey(e, card.id)}
                      onFocus={() => setFocusId(card.id)}
                      onClick={() => {
                        if (!held) onOpen?.(card.id);
                      }}
                    >
                      <CardContent hint={isHeld && held?.via === "keyboard" ? hint : undefined}>
                        {renderCard(card)}
                      </CardContent>
                    </SortableCard>
                  );
                })}
              </SortableContext>
            </WideLane>
          );
        })}
      </div>
      <DragOverlay dropAnimation={null}>
        {held?.via === "pointer" && heldCard ? (
          <div
            className="cb-board-card"
            data-part="board-card"
            data-held="true"
            data-overlay="true"
          >
            <CardContent hint={hint}>{renderCard(heldCard)}</CardContent>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
