import { type JSX, useId, useRef } from "react";
import { Button } from "../../controls/button";
import { useFocusFallback } from "../../display/focus-fallback";
import type { PickerUnavailableItem } from "../composer";

/**
 * A picker's unavailable rows in the sheet (§6.16.3 "Unavailable rows"): after the choices, each
 * its name, its status and at most one real button (named by its label and the row's name), which
 * keeps the sheet open: the row's status changes in place once the action is done.
 */
export function UnavailableRows({ items }: { items: PickerUnavailableItem[] }): JSX.Element | null {
  const id = useId();
  if (items.length === 0) return null;
  return (
    <ul className="cb-options-unavailable" data-part="options-unavailable">
      {items.map((it, i) => (
        // by position: an item id may hold any character (a model's provider and name)
        <UnavailableRow key={it.id} item={it} rowId={`${id}-${i}`} />
      ))}
    </ul>
  );
}

/**
 * One unavailable row: its button shows `loading` while the action runs; once it goes (asked),
 * focus moves to the row's status, which takes focus programmatically only.
 */
function UnavailableRow({ item: it, rowId }: { item: PickerUnavailableItem; rowId: string }) {
  const status = useRef<HTMLSpanElement>(null);
  const { region } = useFocusFallback<HTMLLIElement>(() => status.current);
  return (
    <li className="cb-options-unavailable-row" data-part="options-unavailable-row" {...region}>
      <span className="cb-options-body">
        <span className="cb-options-text" id={`${rowId}-label`}>
          {it.label}
        </span>
        <span
          ref={status}
          className="cb-options-desc"
          data-part="options-desc"
          id={`${rowId}-status`}
          tabIndex={-1}
        >
          {it.status}
        </span>
      </span>
      {it.action ? (
        <Button
          density="dense"
          aria-label={`${it.action.label} · ${it.label}`}
          aria-describedby={`${rowId}-status`}
          loading={it.action.loading === true}
          onClick={it.action.onSelect}
        >
          {it.action.label}
        </Button>
      ) : null}
    </li>
  );
}
