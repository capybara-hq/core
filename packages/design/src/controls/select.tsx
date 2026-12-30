import { type JSX, type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { ConvMenu, type ConvMenuEntry, type ConvMenuItem } from "../conversation/menu";
import { Avatar } from "../display/avatar";
import { Icon } from "../icons/icon";
import { useHaptics } from "../native";
import { useOverlayHistory } from "../overlays/use-overlay-history";
import { useDesignT } from "../provider";
import { useClassForm } from "../shell/class-forms";
import { readTouch } from "../shell/touch";
import { type Density, useDensity } from "./density";

export type SelectOption = {
  value: string;
  label: string;
  disabled?: boolean;
  /**
   * A person (spec §6.2 "Options with a person"): a 16 circle `Avatar` before the label in the
   * trigger and the menu; `null` draws the initial of the label.
   */
  person?: { avatarUrl: string | null };
};

/**
 * A titled group of options (spec §6.2 "Option groups"): the list draws the title, small and
 * muted, over its options; the title is not an option (never picked, skipped by the arrows and
 * the typeahead), the filter matches it as well as the labels (a matching title keeps the whole
 * group). A whole-group choice ("All plugin actions")
 * is an ordinary first option of the group, given by the caller.
 */
export type SelectOptionGroup = { group: string; options: SelectOption[] };

/** One entry of `SelectProps.options`: an option, or a titled group of options. */
export type SelectEntry = SelectOption | SelectOptionGroup;

const isGroup = (e: SelectEntry): e is SelectOptionGroup => "group" in e;

/** Every option of the entries, in order (the groups' options in place). */
const flatOptions = (entries: SelectEntry[]): SelectOption[] =>
  entries.flatMap((e) => (isGroup(e) ? e.options : [e]));

/** The 16 circle avatar of an option's person. */
function optionAvatar(o: SelectOption) {
  if (!o.person) return undefined;
  const { avatarUrl } = o.person;
  return (
    <Avatar
      shape="circle"
      size={16}
      name={o.label}
      value={avatarUrl ? { kind: "image", src: avatarUrl } : null}
    />
  );
}

/** What `onChange` receives: the part of a native select's change event callers read. */
export type SelectChangeEvent = {
  target: { value: string; name: string };
  currentTarget: { value: string; name: string };
};

export type SelectProps = {
  /** Show a filter on short lists too. Only a listed value may be picked. */
  searchable?: boolean;
  /** The options, plain or in titled groups ({@link SelectOptionGroup}); values are unique across groups. */
  options: SelectEntry[];
  /** The chosen value (controlled); `defaultValue` for an uncontrolled one (default: the first option). */
  value?: string | undefined;
  defaultValue?: string | undefined;
  /** Called when a person picks another option (never for the current one), as a native change. */
  onChange?: ((e: SelectChangeEvent) => void) | undefined;
  disabled?: boolean | undefined;
  invalid?: boolean | undefined;
  /** Shown, `faint`, while the value matches no option. */
  placeholder?: string | undefined;
  /** A form field: a hidden native select carries the value, `required` and `form` for the form. */
  name?: string | undefined;
  required?: boolean | undefined;
  form?: string | undefined;
  density?: Density | undefined;
  /** Set by `Field` (the label's `for`, help or error, invalid, required). */
  id?: string | undefined;
  "aria-describedby"?: string | undefined;
  "aria-invalid"?: boolean | "true" | "false" | undefined;
  "aria-required"?: boolean | "true" | "false" | undefined;
  "aria-label"?: string | undefined;
  "aria-labelledby"?: string | undefined;
  /** Draw the list open in place (the reference set and the catalog only). */
  referenceOpen?: boolean | undefined;
};

function selectState(disabled?: boolean, invalid?: boolean): "disabled" | "error" | undefined {
  if (disabled) return "disabled";
  if (invalid) return "error";
  return undefined;
}

function SelectValueLabels({
  options,
  chosen,
  placeholder,
}: {
  options: SelectOption[];
  chosen: SelectOption | undefined;
  placeholder: string | undefined;
}) {
  return (
    <span className="cb-select-value" data-part="input-control">
      {options.map((o) => (
        <span
          key={o.value}
          className="cb-select-label"
          data-part="select-label"
          data-current={o === chosen ? "true" : undefined}
          data-person={o.person ? "true" : undefined}
          aria-hidden={o === chosen ? undefined : "true"}
        >
          {o.person ? (
            <>
              {optionAvatar(o)}
              <span className="cb-select-label-text">{o.label}</span>
            </>
          ) : (
            o.label
          )}
        </span>
      ))}
      {placeholder !== undefined ? (
        <span
          className="cb-select-label"
          data-part="select-label"
          data-placeholder="true"
          data-current={chosen ? undefined : "true"}
          aria-hidden={chosen ? "true" : undefined}
        >
          {placeholder}
        </span>
      ) : null}
    </span>
  );
}

function SelectFormProxy({
  name,
  required,
  form,
  disabled,
  current,
  chosen,
  options,
  onFocusTrigger,
}: {
  name?: string | undefined;
  required?: boolean | undefined;
  form?: string | undefined;
  disabled?: boolean | undefined;
  current: string;
  chosen: SelectOption | undefined;
  options: SelectOption[];
  onFocusTrigger: () => void;
}) {
  return (
    // the form's copy: submits the value, validates `required`; its options carry no text
    <select
      aria-hidden="true"
      tabIndex={-1}
      className="cb-sr-only"
      name={name}
      required={required}
      form={form}
      disabled={disabled}
      value={chosen ? current : ""}
      onChange={() => {}}
      // a failed validation focuses it: the person lands on the field
      onFocus={onFocusTrigger}
    >
      {chosen ? null : <option value="" />}
      {options.map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled} />
      ))}
    </select>
  );
}

function buildSelectMenuEntries(
  entries: SelectEntry[],
  chosen: SelectOption | undefined,
  pick: (v: string) => void,
): ConvMenuEntry[] {
  const item = (o: SelectOption): ConvMenuItem => ({
    kind: "item",
    id: o.value,
    label: o.label,
    ...(o.person ? { icon: optionAvatar(o) } : {}),
    checked: o === chosen,
    ...(o.disabled ? { disabled: true } : {}),
    onSelect: () => pick(o.value),
  });
  return entries.map((e) =>
    isGroup(e) ? { kind: "group", label: e.group, items: e.options.map(item) } : item(e),
  );
}

// The open list has focus in a portal. A reflow can move the field out of the
// viewport without the browser scrolling the field back into view.
function followSelectAnchor(trigger: HTMLButtonElement, crossed: boolean, compact: boolean) {
  let frame = 0;
  const reveal = () => {
    frame = 0;
    const rect = trigger.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) {
      trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(reveal);
  };
  if (crossed) {
    // Entering compact must scroll before the overlay records the position in history.
    // Leaving compact touch can restore the previous position just after popstate.
    reveal();
    if (!compact && readTouch()) window.addEventListener("popstate", schedule, { once: true });
  }
  window.addEventListener("resize", schedule);
  return () => {
    window.removeEventListener("resize", schedule);
    window.removeEventListener("popstate", schedule);
    cancelAnimationFrame(frame);
  };
}

/**
 * A form select (spec §6.2): a field-like button (`combobox`) that opens the design system's own
 * list instead of the browser's popup: the anchored menu of §6.16.3 as a `listbox` (below the
 * field, above it when the room below is short, at least the field's width, its height capped at
 * `layout.menu-max-height` and the live room, a filter past ten options), the selected option
 * with a `check`. Arrows, Enter, Space, Escape and typeahead (without a filter) as a native select.
 * A `Field` names it through its label (`label[for]` reaches the button).
 */
export function Select({
  options: entries,
  searchable,
  value,
  defaultValue,
  onChange,
  disabled,
  invalid,
  placeholder,
  name,
  required,
  form,
  density,
  referenceOpen,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": describedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
}: SelectProps): JSX.Element {
  const step = useDensity(density);
  const options = flatOptions(entries);
  const autoId = useId();
  const triggerId = id ?? `${autoId}-select`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [own, setOwn] = useState(defaultValue ?? options[0]?.value ?? "");
  const [open, setOpen] = useState(false);
  // The list's name: the field's label (by id), else its text, else the trigger's aria-label.
  const [listName, setListName] = useState<{ labelledBy?: string; label?: string }>({});
  // Disabled closes it for good: a pick whose save disables the field (flushed inside Radix's
  // select event) must not reopen the list when the save settles.
  if (disabled && open) setOpen(false);
  const current = value ?? own;
  const chosen = options.find((o) => o.value === current);
  const isInvalid = invalid === true || ariaInvalid === true || ariaInvalid === "true";

  useLayoutEffect(() => {
    if (ariaLabelledBy) return setListName({ labelledBy: ariaLabelledBy });
    if (ariaLabel) return setListName({ label: ariaLabel });
    const label = triggerRef.current?.labels?.[0];
    if (!label) return setListName({});
    setListName(label.id ? { labelledBy: label.id } : { label: label.textContent ?? "" });
  }, [ariaLabel, ariaLabelledBy]);

  const t = useDesignT();
  const compact = useClassForm() === "compact";
  const anchored = open && !referenceOpen;
  const wasAnchored = useRef(false);
  useLayoutEffect(() => {
    const crossed = wasAnchored.current && anchored;
    wasAnchored.current = anchored;
    const trigger = triggerRef.current;
    if (anchored && trigger) return followSelectAnchor(trigger, crossed, compact);
  }, [anchored, compact]);
  useOverlayHistory(compact && open, () => setOpen(false));
  const fallbackLabel = placeholder || chosen?.label || t("select.title");

  const haptics = useHaptics();
  const pick = (v: string) => {
    if (value === undefined) setOwn(v);
    if (v === current) return;
    // a change plays the `selection` haptic (a native shell's)
    haptics("selection");
    const target = { value: v, name: name ?? "" };
    onChange?.({ target, currentTarget: target });
  };

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      id={triggerId}
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={referenceOpen === true || (!disabled && open)}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={describedBy}
      aria-invalid={isInvalid ? true : undefined}
      aria-required={required ? true : ariaRequired}
      disabled={disabled}
      value={current}
      className="cb-select"
      data-part="select"
      data-cap-part="input"
      data-density={step}
      data-state={selectState(disabled, isInvalid)}
      // a click on the Field's label reaches the button as a click without a pointer (detail 0):
      // it focuses the field, as a native select's label does (Radix opens on pointerdown)
      onClick={(e) => {
        if (e.detail === 0 && !open) triggerRef.current?.focus();
      }}
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        // ↓, Enter and Space open it (Radix); ↑ too, as a native select
        if (e.key === "ArrowUp" && !open) {
          e.preventDefault();
          setOpen(true);
        }
      }}
    >
      {/* every label in one grid cell, only the current one shown: the field is as wide as its
          widest option, as a native select, and does not jump when the value changes */}
      <SelectValueLabels options={options} chosen={chosen} placeholder={placeholder} />
      <span className="cb-input-affix" aria-hidden="true">
        <Icon name="chevron-down" size={14} />
      </span>
    </button>
  );

  const menuEntries = buildSelectMenuEntries(entries, chosen, pick);

  return (
    <div className="cb-select-root">
      <ConvMenu
        trigger={trigger}
        entries={menuEntries}
        {...(searchable
          ? { filter: { threshold: 0, label: t("menu.filter"), empty: t("menu.noMatch") } }
          : {})}
        anchored
        listbox
        {...(listName.labelledBy ? { labelledBy: listName.labelledBy } : {})}
        {...(!listName.labelledBy ? { label: listName.label || fallbackLabel } : {})}
        open={!disabled && open}
        onOpenChange={(next) => setOpen(next && !disabled)}
        {...(referenceOpen ? { inline: true } : {})}
      />
      {name !== undefined || required || form !== undefined ? (
        <SelectFormProxy
          name={name}
          required={required}
          form={form}
          disabled={disabled}
          current={current}
          chosen={chosen}
          options={options}
          onFocusTrigger={() => triggerRef.current?.focus()}
        />
      ) : null}
    </div>
  );
}
