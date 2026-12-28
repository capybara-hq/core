import { type JSX, useId } from "react";
import { Button } from "../../controls/button";
import { Badge } from "../../display/basic";
import { Icon } from "../../icons/icon";
import type { PickerItem, PickerProps } from "../composer";
import { SegmentedItems } from "../effort-track";
import { UnavailableRows } from "./unavailable-rows";

function OptionsRadioItem({
  item: it,
  name,
  itemId,
  disabled,
  onPick,
}: {
  item: PickerItem;
  name: string;
  itemId: string;
  disabled: boolean;
  onPick(id: string): void;
}): JSX.Element {
  // a described item: named by its label and tag, its sentence the description
  const described = it.description !== undefined;
  const labelledBy = it.tag ? `${itemId}-label ${itemId}-tag` : `${itemId}-label`;
  const head = (
    <>
      <span className="cb-options-text" id={`${itemId}-label`}>
        {it.label}
      </span>
      {it.tag ? (
        <span className="cb-cmenu-tag" id={`${itemId}-tag`}>
          {it.tag}
        </span>
      ) : null}
      {it.badge ? <Badge tone={it.badgeTone ?? "warn"}>{it.badge}</Badge> : null}
    </>
  );
  return (
    <label
      className="cb-options-item"
      data-part="options-item"
      data-checked={it.checked ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      data-described={described ? "true" : undefined}
    >
      <input
        type="radio"
        className="cb-sr-only"
        name={name}
        value={it.id}
        checked={it.checked === true}
        disabled={disabled}
        onChange={() => onPick(it.id)}
        {...(described
          ? {
              "aria-labelledby": labelledBy,
              "aria-describedby": `${itemId}-desc`,
            }
          : {})}
      />
      {it.icon ? <Icon name={it.icon} size={14} /> : null}
      {described ? (
        <span className="cb-options-body">
          <span className="cb-options-head">{head}</span>
          <span className="cb-options-desc" data-part="options-desc" id={`${itemId}-desc`}>
            {it.description}
          </span>
        </span>
      ) : (
        head
      )}
      <span className="cb-grow" />
      {it.checked ? (
        <span className="cb-options-check">
          <Icon name="check" size={14} />
        </span>
      ) : null}
    </label>
  );
}

function OptionsGroupBody({
  id,
  titleId,
  title,
  segmented,
  picker,
  onInspect,
}: {
  id: string;
  titleId: string;
  title: string;
  segmented: boolean;
  picker: PickerProps;
  onInspect(): void;
}): JSX.Element {
  if (picker.locked) {
    return (
      <p tabIndex={-1} className="cb-options-locked" data-part="options-locked" data-locked="true">
        <span className="cb-options-locked-value">{picker.value}</span>
        <span className="cb-options-hint">{picker.locked.hint}</span>
        {picker.locked.warning ? (
          <Button variant="ghost" density="dense" onClick={onInspect}>
            <span className="cb-picker-warning">
              <Icon name="circle-alert" size={12} />
              {picker.locked.warning.label}
            </span>
          </Button>
        ) : null}
      </p>
    );
  }
  const canSegment =
    segmented &&
    picker.groups.length === 1 &&
    !picker.groups[0]?.unavailable?.length &&
    !picker.groups[0]?.items.some((it) => it.disabled || it.description || it.tag);
  if (canSegment) {
    return <SegmentedItems title={title} picker={picker} />;
  }
  return (
    <div className="cb-options-list" role="radiogroup" aria-labelledby={titleId}>
      {picker.groups.map((g, gi) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the picker's groups have no ids; their order is fixed
        <div key={gi} className="cb-options-sub">
          {g.label ? <div className="cb-options-label">{g.label}</div> : null}
          {g.items.map((it, index) => (
            <OptionsRadioItem
              key={it.id}
              item={it}
              name={id}
              itemId={`${id}-${gi}-${index}`}
              disabled={picker.disabled === true || it.disabled === true}
              onPick={picker.onPick}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/** One group of the options sheet: a picker's items as radios, or its locked value read-only. */
export function OptionsGroup({
  group,
  segmented,
  title,
  picker,
  onInspect,
  onAction,
}: {
  group: string;
  /** Plain effort choices as one segmented control (thinking low / medium / high). */
  segmented: boolean;
  title: string;
  picker: PickerProps;
  onInspect(): void;
  /** The picker's action: the sheet closes first. */
  onAction(action: PickerProps["action"]): void;
}): JSX.Element {
  const id = useId();
  const titleId = `${id}-title`;
  return (
    <section
      className="cb-options-group"
      data-part="options-group"
      data-group={group}
      aria-labelledby={titleId}
    >
      <h3 className="cb-options-title" id={titleId}>
        {title}
      </h3>
      {picker.notice ? (
        <p className="cb-options-sheet-note" data-part="options-notice">
          {picker.notice}
        </p>
      ) : null}
      <OptionsGroupBody
        id={id}
        titleId={titleId}
        title={title}
        segmented={segmented}
        picker={picker}
        onInspect={onInspect}
      />
      {!picker.locked ? (
        <UnavailableRows items={picker.groups.flatMap((g) => g.unavailable ?? [])} />
      ) : null}
      {picker.action && !picker.locked ? (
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
      {picker.note && !picker.locked ? <p className="cb-options-note">{picker.note}</p> : null}
    </section>
  );
}
