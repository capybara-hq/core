import { type JSX, type KeyboardEvent, type RefObject, useState } from "react";
import { guardActivation } from "../../controls/activation";
import { Button } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { SheetOptionList } from "../../overlays/bottom-sheet";
import { SheetGroup } from "../../overlays/sheet-parts";
import { useDesignT } from "../../provider";
import type { PickerProps } from "../composer";
import { ModelMark } from "../model-mark";
import {
  arrangePickerGroups,
  filterPickerGroups,
  LONG_PICKER_THRESHOLD,
  pickerItemCount,
} from "../picker-groups";
import { UnavailableRows } from "./unavailable-rows";

/**
 * The model page of the options sheet (§6.16.2, §6.59 "In-sheet drill-in"): above
 * {@link LONG_PICKER_THRESHOLD} models a search field over the list (matching the model and the
 * provider names), the current and pinned models in a group of their own, then one group per
 * provider, each a `SheetOptionList`. ↑/↓ move between the models (and up into the search
 * field) without picking; Space, Enter or a tap picks and goes back. Enter in the field picks the
 * first match.
 */
export function ModelPage({
  picker,
  pageRef,
  searchRef,
  onPicked,
  onAction,
}: {
  picker: PickerProps;
  pageRef: RefObject<HTMLDivElement | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  onPicked(): void;
  onAction(action: PickerProps["action"]): void;
}): JSX.Element {
  const t = useDesignT();
  const [query, setQuery] = useState("");
  const searchable = pickerItemCount(picker.groups) > LONG_PICKER_THRESHOLD;
  const groups = filterPickerGroups(
    arrangePickerGroups(picker.groups, t("composer.models.pinned")),
    searchable ? query : "",
  );
  const pick = (id: string) => {
    const item = picker.groups.flatMap((g) => g.items).find((it) => it.id === id);
    if (!item || item.disabled === true || picker.disabled === true) return;
    picker.onPick(id);
    onPicked();
  };
  const radios = () => [
    ...(pageRef.current?.querySelectorAll<HTMLInputElement>('input[type="radio"]:not(:disabled)') ??
      []),
  ];
  // The list is one column across its groups: ↑/↓ move the focus (a radio's own arrows would
  // pick, and stop at its group), Enter picks as Space does.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    guardActivation(e);
    if (e.isPropagationStopped()) return;
    const target = e.target;
    if (target === searchRef.current) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        radios()[0]?.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const first = groups.flatMap((g) => g.items).find((it) => it.disabled !== true);
        if (first) pick(first.id);
      }
      return;
    }
    if (!(target instanceof HTMLInputElement) || target.type !== "radio") return;
    const all = radios();
    const at = all.indexOf(target);
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      all[at + 1]?.focus();
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      if (at <= 0) searchRef.current?.focus();
      else all[at - 1]?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(target.value);
    }
  };
  const empty = groups.length === 0;
  return (
    <div
      ref={pageRef}
      className="cb-options-models"
      data-part="options-models"
      onKeyDownCapture={onKeyDownCapture}
    >
      {searchable ? (
        <input
          ref={searchRef}
          type="search"
          className="cb-cmenu-filter cb-options-search"
          data-part="options-model-search"
          value={query}
          placeholder={t("composer.models.search")}
          aria-label={t("composer.models.search")}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}
      {picker.notice ? (
        <p className="cb-options-sheet-note" data-part="options-notice">
          {picker.notice}
        </p>
      ) : null}
      {groups.map((g) => (
        <SheetGroup
          key={g.key}
          {...(g.label ? { heading: g.label } : { label: picker.label })}
          part={g.pinned ? "options-model-pinned" : "options-model-group"}
        >
          {g.items.length > 0 ? (
            <SheetOptionList
              label={g.label ?? picker.label}
              options={g.items.map((it) => ({
                leading: <ModelMark item={it} />,
                id: it.id,
                label: it.label,
                ...(it.tag ? { tag: it.tag } : {}),
                ...(it.badge ? { badge: it.badge } : {}),
                ...(it.badgeTone ? { badgeTone: it.badgeTone } : {}),
                ...(it.checked ? { checked: true } : {}),
                ...(it.disabled || picker.disabled ? { disabled: true } : {}),
              }))}
              onPick={pick}
            />
          ) : null}
          {/* after the group's choices, under its heading: what can only be asked for */}
          {g.unavailable ? <UnavailableRows items={g.unavailable} /> : null}
        </SheetGroup>
      ))}
      {/* always mounted, so a search that matches nothing is announced */}
      <div role="status" data-part="options-model-status">
        {empty ? <p className="cb-options-models-empty">{t("composer.models.noMatch")}</p> : null}
      </div>
      {picker.action ? (
        <Button
          variant="ghost"
          density="dense"
          className="cb-options-action"
          onClick={() => onAction(picker.action)}
        >
          {picker.action.icon ? <Icon name={picker.action.icon} size={14} /> : null}
          {picker.action.label}
        </Button>
      ) : null}
      {picker.note ? <p className="cb-options-sheet-note">{picker.note}</p> : null}
    </div>
  );
}
