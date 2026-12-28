import { type ReactElement, useState } from "react";
import { Icon } from "../../icons/icon";
import { Popover } from "../../overlays/menus";
import { Avatar } from "../avatar";
import { EmptyState } from "../empty-state";
import { SkeletonBox } from "../skeleton";
import type {
  ScheduleCalendarCollapsed,
  ScheduleCalendarItem,
  ScheduleCalendarProps,
  ScheduleCalendarState,
} from "./types";
import { itemTitle, STATE_ICON, top } from "./utils";

export function StateIcon({ state }: { state: ScheduleCalendarState }) {
  return (
    <span className="cb-scal-icon" data-part="schedule-calendar-icon" data-state={state}>
      <Icon name={STATE_ICON[state]} size={12} />
    </span>
  );
}

/** Skeleton blocks in a loading week: one or two per day, at fixed times. */
export function SkeletonBlocks({ index }: { index: number }) {
  const at = [
    [9 * 60, 14 * 60],
    [9 * 60],
    [9 * 60, 14 * 60],
    [10 * 60],
    [9 * 60, 17 * 60],
    [],
    [10 * 60],
  ][index % 7] as number[];
  return (
    <>
      {at.map((m) => (
        <span key={m} className="cb-scal-skeleton" style={{ top: top(m) }}>
          <SkeletonBox part="block" />
        </span>
      ))}
    </>
  );
}

export function EmptyOver({
  empty,
  inline,
}: {
  empty: NonNullable<ScheduleCalendarProps["empty"]>;
  /** In the agenda's list instead of over the grid body. */
  inline?: boolean;
}) {
  return (
    <div
      className="cb-scal-empty"
      data-part="schedule-calendar-empty"
      data-inline={inline ? "true" : undefined}
    >
      <div className="cb-scal-empty-panel">
        <EmptyState
          size="panel"
          text={empty.text}
          {...(empty.hint ? { hint: empty.hint } : {})}
          {...(empty.action
            ? {
                action: {
                  label: empty.action.label,
                  variant: "default" as const,
                  onSelect: empty.action.onSelect,
                },
              }
            : {})}
        />
      </div>
    </div>
  );
}

export function ItemLine({ item }: { item: ScheduleCalendarItem }) {
  return (
    <>
      <StateIcon state={item.state} />
      <span className="cb-scal-time" data-part="schedule-calendar-time">
        {item.time}
      </span>
      <span className="cb-scal-title" data-part="schedule-calendar-title">
        {item.title}
      </span>
      {item.mark ? <span className="cb-scal-mark">{item.mark}</span> : null}
      {item.person ? (
        <span className="cb-scal-person" data-part="schedule-calendar-person">
          <Avatar
            shape="circle"
            size={16}
            name={item.person.initialFrom ?? item.person.name}
            value={item.person.avatarUrl ? { kind: "image", src: item.person.avatarUrl } : null}
          />
        </span>
      ) : null}
    </>
  );
}

export function ChipLine({ chip }: { chip: ScheduleCalendarCollapsed }) {
  return (
    <>
      <StateIcon state={chip.state} />
      {/* the name keeps up to half the line; the summary gives way first, with an ellipsis */}
      <span className="cb-scal-title cb-scal-chip-title" data-part="schedule-calendar-title">
        {chip.title}
      </span>
      <span className="cb-scal-tail" data-part="schedule-calendar-tail">
        <span className="cb-scal-summary" data-part="schedule-calendar-summary">
          {chip.summary}
        </span>
        {chip.failed ? (
          <span className="cb-scal-chip-failed" data-part="schedule-calendar-chip-failed">
            {" "}
            · {chip.failed}
          </span>
        ) : null}
      </span>
    </>
  );
}

/** The "+N" / "+N more" Popover: the hidden items as buttons (design §4.3, §4.4). */
export function MorePopover({
  trigger,
  head,
  items,
  collapsed = [],
  onSelect,
  selectedId,
}: {
  trigger: ReactElement<Record<string, unknown>>;
  head: string;
  items: ScheduleCalendarItem[];
  collapsed?: ScheduleCalendarCollapsed[];
  onSelect(id: string): void;
  selectedId?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  // a choice closes the list first, then opens the run (focus returns to the trigger)
  const choose = (id: string) => {
    setOpen(false);
    onSelect(id);
  };
  return (
    <Popover trigger={trigger} open={open} onOpenChange={setOpen}>
      {/* biome-ignore lint/a11y/useSemanticElements: a list of buttons named by the day */}
      <div
        className="cb-scal-pop"
        data-part="schedule-calendar-popover"
        role="group"
        aria-label={head}
      >
        <p className="cb-scal-pop-head">{head}</p>
        {collapsed.map((c) => (
          <button
            key={c.id}
            type="button"
            className="cb-scal-pop-item"
            data-part="schedule-calendar-pop-item"
            data-state={c.state}
            data-selected={c.id === selectedId ? "true" : undefined}
            aria-current={c.id === selectedId ? "true" : undefined}
            aria-label={c.label}
            onClick={() => choose(c.id)}
          >
            <ChipLine chip={c} />
          </button>
        ))}
        {items.map((it) => (
          <button
            key={it.id}
            type="button"
            className="cb-scal-pop-item"
            data-part="schedule-calendar-pop-item"
            data-state={it.state}
            data-selected={it.id === selectedId ? "true" : undefined}
            aria-current={it.id === selectedId ? "true" : undefined}
            aria-label={it.label}
            {...(it.person ? { title: itemTitle(it) } : {})}
            onClick={() => choose(it.id)}
          >
            <ItemLine item={it} />
          </button>
        ))}
      </div>
    </Popover>
  );
}
