import { type ReactNode, useId } from "react";
import { guardRowActivation } from "../../controls/activation";
import { IconButton } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { Menu, type MenuItem } from "../../overlays/menus";
import { useDesignT } from "../../provider";
import { SkeletonBox, SkeletonGroup } from "../skeleton";
import {
  arrange,
  type BoardCard,
  type BoardColumn,
  type BoardPlace,
  type Form,
  type FormProps,
  fill,
  type Over,
} from "./types";

// ── The parts both forms draw ────────────────────────────────────────────────

export function Lane({
  column,
  over,
  empty,
  laneRef,
  children,
}: {
  column: BoardColumn;
  over?: Over;
  empty: boolean;
  laneRef?: (el: HTMLElement | null) => void;
  children?: ReactNode;
}) {
  const t = useDesignT();
  const titleId = useId();
  const lockLabel = column.locked
    ? [fill(t("board.locked"), { column: column.title }), column.hint].filter(Boolean).join(" ")
    : undefined;
  return (
    <section
      ref={laneRef}
      className="cb-board-column"
      data-part="board-column"
      data-column-id={column.id}
      data-over={over}
      aria-labelledby={titleId}
    >
      <div className="cb-board-head" data-part="board-column-head">
        <span id={titleId} className="cb-board-title" data-part="board-column-title">
          {column.title}
        </span>
        {column.count !== undefined ? (
          <span className="cb-board-count" data-part="board-column-count">
            {column.count}
          </span>
        ) : null}
        {column.locked ? (
          <span
            className="cb-board-lock"
            data-part="board-column-lock"
            role="img"
            aria-label={lockLabel}
            title={column.hint}
          >
            <Icon name="lock" size={14} />
          </span>
        ) : null}
      </div>
      <ul className="cb-board-list" aria-labelledby={titleId}>
        {empty ? (
          <li className="cb-board-item" aria-hidden="true">
            <span className="cb-board-empty" data-part="board-column-empty" />
          </li>
        ) : (
          children
        )}
      </ul>
    </section>
  );
}

export function CardContent({
  hint,
  children,
}: {
  hint?: string | undefined;
  children: ReactNode;
}) {
  return (
    <>
      {children}
      {hint ? (
        <span className="cb-board-card-hint" data-part="board-card-hint">
          <Icon name="lock" size={14} />
          {hint}
        </span>
      ) : null}
    </>
  );
}

export function LoadingBoard({ columns, form }: { columns: BoardColumn[]; form: Form }) {
  const t = useDesignT();
  const counts = [3, 2, 1];
  return (
    <SkeletonGroup label={t("table.loading")}>
      <div className="cb-board" data-part="board" data-form={form === "compact" ? form : undefined}>
        {columns.map((column, i) => (
          <Lane key={column.id} column={column} empty={false}>
            {Array.from({ length: counts[i] ?? 1 }, (_, n) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
              <li key={n} className="cb-board-item">
                <SkeletonBox part="block" height={72} />
              </li>
            ))}
          </Lane>
        ))}
      </div>
    </SkeletonGroup>
  );
}

/**
 * The board drawn still, one card held (`held`), for the reference blocks of the dragging, over
 * and locked-over states and the compact form (spec §6.69). It moves nothing.
 */
export function BoardFrame<C extends BoardCard>({
  columns,
  cards,
  renderCard,
  held,
  form = "wide",
}: {
  columns: BoardColumn[];
  cards: C[];
  renderCard(card: C): ReactNode;
  held?: BoardPlace;
  form?: Form;
}) {
  const lanes = arrange(columns, cards, [held]);
  const origin = held ? cards.find((c) => c.id === held.cardId)?.columnId : undefined;
  const overId = held && held.columnId !== origin ? held.columnId : undefined;
  const overColumn = columns.find((c) => c.id === overId);
  return (
    <div className="cb-board-root" data-part="board-root">
      <div className="cb-board" data-part="board" data-form={form === "compact" ? form : undefined}>
        {columns.map((column) => {
          const lane = lanes.get(column.id) ?? [];
          return (
            <Lane
              key={column.id}
              column={column}
              over={column.id === overId ? "true" : undefined}
              empty={lane.length === 0}
            >
              {lane.map((card) => {
                const isHeld = held?.cardId === card.id;
                const hint = isHeld && overColumn?.locked ? overColumn.hint : undefined;
                return (
                  <li key={card.id} className="cb-board-item">
                    {form === "compact" ? (
                      <CompactCard id={card.id}>{renderCard(card)}</CompactCard>
                    ) : (
                      <div
                        className="cb-board-card"
                        data-part="board-card"
                        data-card-id={card.id}
                        data-held={isHeld ? "true" : undefined}
                      >
                        <CardContent hint={hint}>{renderCard(card)}</CardContent>
                      </div>
                    )}
                  </li>
                );
              })}
            </Lane>
          );
        })}
      </div>
    </div>
  );
}

// ── Compact: no drag, a Move to… menu per card ──────────────────────────────

/** A compact card: its body (the button that opens it) and the Move to… menu button. */
function CompactCard({
  id,
  items,
  onOpen,
  children,
}: {
  id: string;
  /** The Move to… choices; none draws the button alone (a still board). */
  items?: MenuItem[];
  onOpen?: ((cardId: string) => void) | undefined;
  children: ReactNode;
}) {
  const t = useDesignT();
  const button = (
    <IconButton
      part="board-move"
      label={t("board.moveTo")}
      icon={<Icon name="more-horizontal" />}
    />
  );
  return (
    <div className="cb-board-card" data-part="board-card" data-card-id={id} data-form="compact">
      {onOpen ? (
        // biome-ignore lint/a11y/useSemanticElements: the caller's content may hold blocks
        <div
          className="cb-board-card-body"
          role="button"
          tabIndex={0}
          onClick={() => onOpen(id)}
          onKeyDownCapture={guardRowActivation}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen(id);
            }
          }}
        >
          {children}
        </div>
      ) : (
        <div className="cb-board-card-body">{children}</div>
      )}
      {items ? <Menu label={t("board.moveTo")} items={items} trigger={button} /> : button}
    </div>
  );
}

export function CompactBoard<C extends BoardCard>(p: FormProps<C>) {
  const t = useDesignT();
  const lanes = arrange(p.columns, p.cards, [p.committed]);
  const moveTo = (card: C, column: BoardColumn) => {
    p.commit({ cardId: card.id, columnId: column.id, index: 0 });
    p.say(fill(t("board.movedTo"), { column: column.title, position: 1 }));
  };
  return (
    <div className="cb-board" data-part="board" data-form="compact">
      {p.columns.map((column) => {
        const lane = lanes.get(column.id) ?? [];
        return (
          <Lane key={column.id} column={column} empty={lane.length === 0}>
            {lane.map((card) => {
              const items: MenuItem[] = p.columns
                .filter((c) => c.id !== column.id)
                .map((c) => ({
                  label: c.title,
                  onSelect: () => moveTo(card, c),
                  ...(c.locked ? { icon: "lock" as const } : {}),
                  ...(c.locked && c.hint ? { description: c.hint } : {}),
                  ...(p.canMove && !p.canMove(card, c.id) ? { disabled: true } : {}),
                }));
              return (
                <li key={card.id} className="cb-board-item">
                  <CompactCard id={card.id} items={items} onOpen={p.onOpen}>
                    {p.renderCard(card)}
                  </CompactCard>
                </li>
              );
            })}
          </Lane>
        );
      })}
    </div>
  );
}
