import * as RD from "@radix-ui/react-dialog";
import {
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "../controls/button";
import { Badge } from "../display/basic";
import { useFocusFallback } from "../display/focus-fallback";
import { Segmented } from "../display/tabs";
import { Icon } from "../icons/icon";
import { Text } from "../layout/index";
import { BottomSheetContent, BottomSheetFrame, SheetOptionList } from "../overlays/bottom-sheet";
import { focusOnOpen, lastInputWasKey } from "../overlays/quiet-focus";
import { SheetGroup, SheetRow } from "../overlays/sheet-parts";
import { useOverlayHistory } from "../overlays/use-overlay-history";
import { useDesignT } from "../provider";
import { useMobileSizes } from "../shell/touch";
import type { PickerItem, PickerProps, PickerUnavailableItem } from "./composer";
import type { ModeMenuProps } from "./mode-menu";
import { ModelMark, selectedModel } from "./model-mark";
import {
  arrangePickerGroups,
  filterPickerGroups,
  LONG_PICKER_THRESHOLD,
  pickerItemCount,
} from "./picker-groups";

// The composer's settings chip (spec §6.16.2, the touch form): the device (without the top
// strip), permission (without the mode button), model and effort pickers collapse into one chip
// with a bottom sheet group per picker; the model is one row that drills into a model page inside
// the sheet (§6.59 "In-sheet drill-in"), the effort a Segmented.

/**
 * A model's name for the options button: without a vendor path ("deepseek/…") and a date or
 * "latest" suffix; the CSS cuts what is still too long with an ellipsis.
 */
export function shortModelLabel(label: string): string {
  const s = label
    .replace(/^.*\//, "")
    .replace(/[-_ ]?(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/i, "")
    .trim();
  return s || label;
}

/** A device's name for the options button: without a trailing 「设备」 / "device". */
export function shortDeviceLabel(label: string): string {
  const s = label.replace(/\s*(设备|device)$/i, "").trim();
  return s || label;
}

/** The host applies changes. A successful request alone never changes the displayed value. */
export type ComposerSelectionResult =
  | { status: "applied" }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

type Choice = Pick<
  PickerItem,
  "providerIcon" | "id" | "label" | "icon" | "tag" | "pinned" | "detail"
> & {
  hint?: string;
  disabledReason?: string;
  /** Provider heading for a model. Keep adjacent options under the same heading. */
  group?: string;
};

export type ComposerSelector<Option extends Choice = Choice> = {
  label: string;
  selectedId: string | null;
  /** A recorded value absent from refreshed choices, or the host's unselected placeholder. */
  selectedLabel?: string;
  options: readonly Option[];
  /** Host-owned menu affordances. Unavailable rows can be requested but never selected. */
  menu?: Pick<PickerProps, "note" | "notice" | "action" | "onOpen">;
  unavailable?: readonly (PickerUnavailableItem & { group?: string })[];
  disabledReason?: string;
  onSelect(id: string): Promise<ComposerSelectionResult>;
};

type ModePolicy = {
  tier: "read-only" | "ask" | "edits" | "auto" | "full";
  requiresOwnerReview: boolean;
  canSwitch: boolean;
  restarts: boolean;
};

type ModeChoice = Choice &
  ({ policy: ModePolicy; tierLabel: string } | { policy?: never; tierLabel?: never });

type ModeSelector = ComposerSelector<ModeChoice> &
  Pick<ModeMenuProps, "hint" | "manage"> &
  ({ kind: "cloud" | "launch" } | { kind: "session"; unavailableReason: string });

/** One controlled target. Bind scope to org, target, device and draft or conversation. */
export type ComposerSelection = {
  scopeKey: string;
  model?: ComposerSelector;
  effort?: ComposerSelector;
  /** The host owns restart confirmation, owner review and revision checks. */
  mode?: ModeSelector;
};

/** Context and account limits are independent. A zero remaining ratio means depleted. */
export type ComposerUsage = {
  context?: { pct: number; over: boolean } | { used: number; total: number; over?: boolean };
  onCompact?(): Promise<void>;
  accountWindows?: readonly {
    id: string;
    label: string;
    remainingRatio: number;
    /** An ISO instant with an explicit time zone. */
    resetsAt?: string;
  }[];
};

function switchReason(selector: ModeSelector, option: ModeChoice) {
  if (option.disabledReason !== undefined || selector.kind !== "session")
    return option.disabledReason;
  const p = option.policy;
  if (
    p?.canSwitch !== true ||
    typeof p.restarts !== "boolean" ||
    typeof p.requiresOwnerReview !== "boolean" ||
    !["read-only", "ask", "edits", "auto", "full"].includes(p.tier) ||
    !option.tierLabel
  )
    return selector.unavailableReason;
  return undefined;
}

function selectedLabel(selector: ComposerSelector) {
  return (
    selector.options.find((o) => o.id === selector.selectedId)?.label ??
    selector.selectedLabel ??
    selector.label
  );
}

/** Project each render from the host. Only the pending request and the recovery line are local. */
export function useComposerSelection(selection?: ComposerSelection) {
  const t = useDesignT();
  const scopeKey = selection?.scopeKey;
  // A return to the same device creates a fresh scope. Native menu callbacks may outlive a render.
  const scope = useMemo(() => ({ scopeKey }), [scopeKey]);
  const active = useRef<{ scope: typeof scope; pending: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    active.current = { scope, pending: false };
    setPending(false);
    setError(undefined);
    return () => {
      active.current = null;
    };
  }, [scope]);

  async function pick(selector: ComposerSelector, id: string) {
    const request = active.current;
    if (
      request?.scope !== scope ||
      request.pending ||
      selector.disabledReason !== undefined ||
      selector.selectedId === id
    )
      return;
    request.pending = true;
    setPending(true);
    setError(undefined);
    try {
      const result = await selector.onSelect(id);
      if (active.current === request && result.status === "failed") {
        setError(result.message || t("overlay.actionFailed"));
      }
    } catch {
      if (active.current === request) setError(t("overlay.actionFailed"));
    } finally {
      if (active.current === request) {
        request.pending = false;
        setPending(false);
      }
    }
  }

  function picker(selector: ComposerSelector): PickerProps {
    const groups: PickerProps["groups"] = [];
    for (const { group, hint, disabledReason, ...option } of selector.options) {
      let last = groups.at(-1);
      if (!last || last.label !== group) {
        last = { ...(group !== undefined ? { label: group } : {}), items: [] };
        groups.push(last);
      }
      last.items.push({
        ...option,
        checked: selector.selectedId === option.id,
        ...(hint ? { description: hint } : {}),
        ...(disabledReason !== undefined ? { disabled: true, tag: disabledReason } : {}),
      });
    }
    for (const { group, ...row } of selector.unavailable ?? []) {
      const target = groups.find((g) => g.label === group);
      if (target) {
        target.unavailable ??= [];
        target.unavailable.push(row);
      } else {
        groups.push({
          ...(group !== undefined ? { label: group } : {}),
          items: [],
          unavailable: [row],
        });
      }
    }
    return {
      ...selector.menu,
      label: selector.label,
      value: selectedLabel(selector),
      groups,
      disabled: pending,
      ...(selector.disabledReason !== undefined
        ? { locked: { hint: selector.disabledReason } }
        : {}),
      onPick(id) {
        const choice = selector.options.find((o) => o.id === id);
        if (choice && choice.disabledReason === undefined) void pick(selector, id);
      },
    };
  }

  function modes(selector: ModeSelector): ModeMenuProps {
    return {
      ...selector.menu,
      ...(selector.hint ? { hint: selector.hint } : {}),
      ...(selector.manage ? { manage: selector.manage } : {}),
      label: selector.label,
      status: selectedLabel(selector),
      disabled: pending,
      ...(selector.disabledReason !== undefined ? { locked: selector.disabledReason } : {}),
      modes: selector.options.map((option) => {
        const reason = switchReason(selector, option);
        return {
          id: option.id,
          label: option.label,
          checked: option.id === selector.selectedId,
          icon: option.icon ?? "shield-check",
          description: [option.tierLabel, option.hint].filter(Boolean).join(" · "),
          disabled: pending || reason !== undefined,
          ...(reason !== undefined || option.tag ? { tag: reason ?? option.tag } : {}),
          ...(option.detail ? { detail: option.detail } : {}),
        };
      }),
      onPickMode(id) {
        const choice = selector.options.find((o) => o.id === id);
        if (choice && switchReason(selector, choice) === undefined) void pick(selector, id);
      },
    };
  }

  return {
    model: selection?.model && picker(selection.model),
    effort: selection?.effort && picker(selection.effort),
    mode: selection?.mode && modes(selection.mode),
    error,
  };
}

export type ComposerOptionsProps = {
  /** Keep selection failures visible and announced while the modal hides the editor. */
  selectionError?: string;
  device?: PickerProps;
  permission?: PickerProps;
  model?: PickerProps;
  effort?: PickerProps;
  /**
   * The reference set and the catalog only: the model page drawn open in place over `page`, as
   * the sheet shows it after the model row was opened.
   */
  referenceSheet?: { page?: ReactNode };
};

/**
 * One compact button (`DeepSeek · High · Personal`) for the device, permission, model and effort pickers,
 * opening a bottom sheet with one group each. The groups reuse the pickers' props: their items
 * (disabled ones with their reason), their notes, and a locked picker (a conversation's
 * device) shown read-only with its hint. Choosing an item calls the picker's `onPick` and
 * keeps the sheet open, so all choices can be set in one go. The model is one row (Model ·
 * current model ›) that opens the model page in the same sheet: a search field above
 * {@link LONG_PICKER_THRESHOLD} models, the current and the pinned (agent default) models first,
 * then the provider groups; a pick goes back to the options. The accessible summary also
 * includes the full permission value when supplied.
 */
export function ComposerOptions({
  selectionError,
  device,
  permission,
  model,
  effort,
  referenceSheet,
}: ComposerOptionsProps): JSX.Element {
  const t = useDesignT();
  const [open, setOpenState] = useState(false);
  // The sheet's page: the options, or the model page drilled into from the model row.
  const [page, setPage] = useState<"options" | "model">("options");
  // An in-place refresh can remove or lock the model without changing the target.
  // Pop before painting so the title, back action and focus all follow the available page.
  const canDrill =
    model !== undefined &&
    !model.locked &&
    !model.disabled &&
    (model.groups.length > 0 || model.action !== undefined);
  if (page === "model" && !canDrill) setPage("options");
  // a closed sheet opens on the options again
  const setOpen = (o: boolean) => {
    setOpenState(o);
    if (!o) setPage("options");
    // the sheet holds every picker: each one whose list others change reads it again
    if (o && !open) for (const p of [device, permission, model, effort]) p?.onOpen?.();
  };
  // Back closes the open sheet first on a compact touch window (mobile app plan Decision 25).
  const history = useOverlayHistory(open, () => setOpen(false));
  const optionsBody = useRef<HTMLDivElement>(null);
  const modelRow = useRef<HTMLButtonElement>(null);
  const modelPage = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  // The focus follows the page: on a push the search field from the keyboard (a tap never
  // raises the keyboard), else the checked or first model; on a pop the model row.
  const lastPage = useRef(page);
  useEffect(() => {
    if (lastPage.current === page) return;
    lastPage.current = page;
    // closing resets the page; the sheet returns the focus to its button itself
    if (!open) return;
    if (page === "model") {
      const radios = modelPage.current?.querySelectorAll<HTMLInputElement>(
        'input[type="radio"]:not(:disabled)',
      );
      const item = [...(radios ?? [])].find((r) => r.checked) ?? radios?.[0];
      focusOnOpen(lastInputWasKey() && search.current ? search.current : (item ?? search.current));
    } else {
      const body = optionsBody.current;
      focusOnOpen(
        modelRow.current && !modelRow.current.disabled
          ? modelRow.current
          : (body?.querySelector<HTMLElement>(
              '[data-group="model"] [data-part="options-locked"]',
            ) ??
              body?.querySelector<HTMLElement>(
                "input:checked:not(:disabled), button:not(:disabled), input:not(:disabled)",
              ) ??
              body),
      );
    }
  }, [page, open]);
  // the mobile form of the sheet (a Segmented for the effort, the note) follows the mobile sizes
  const touch = useMobileSizes() === true;
  const full = [
    model?.value,
    effort?.value,
    device?.value,
    permission?.value,
    device?.locked?.warning?.label,
  ].filter((v): v is string => v !== undefined);
  const name = t("composer.options");
  const groups: { key: string; title: string; picker: PickerProps }[] = [
    ...(device ? [{ key: "device", title: t("composer.options.device"), picker: device }] : []),
    ...(permission
      ? [{ key: "permission", title: t("composer.options.permission"), picker: permission }]
      : []),
    ...(!model || (effort && !model.groups.length && !model.locked && !model.action)
      ? []
      : [{ key: "model", title: t("composer.options.model"), picker: model }]),
    ...(effort ? [{ key: "effort", title: t("composer.options.effort"), picker: effort }] : []),
  ];
  const inspect = (picker: PickerProps) => {
    // inspecting may navigate: leave the entry rather than race the router's push
    history.leaveEntry();
    setOpen(false);
    picker.locked?.warning?.onInspect();
  };
  const runAction = (action: PickerProps["action"]) => {
    if (action !== undefined) history.leaveEntry();
    setOpen(false);
    action?.onSelect();
  };
  if (model && referenceSheet) {
    return (
      <BottomSheetFrame
        title={t("composer.options.model")}
        state="idle"
        share={0}
        backLabel={t("composer.options.back")}
        page={referenceSheet.page}
      >
        <ModelPage
          picker={model}
          pageRef={modelPage}
          searchRef={search}
          onPicked={() => {}}
          onAction={runAction}
        />
      </BottomSheetFrame>
    );
  }
  const body = (
    <div ref={optionsBody} tabIndex={-1}>
      {groups.map((g) =>
        g.key === "model" && !g.picker.locked ? (
          <section
            key={g.key}
            className="cb-options-group"
            data-part="options-group"
            data-group="model"
          >
            <SheetGroup part="options-model-group">
              <SheetRow
                ref={modelRow}
                icon="cpu"
                label={g.title}
                value={g.picker.value}
                chevron
                part="options-model"
                disabled={!canDrill}
                onClick={() => setPage("model")}
              />
            </SheetGroup>
            {g.picker.notice ? (
              <p className="cb-options-sheet-note" data-part="options-notice">
                {g.picker.notice}
              </p>
            ) : null}
          </section>
        ) : (
          <OptionsGroup
            key={g.key}
            group={g.key}
            segmented={touch && g.key === "effort"}
            title={g.title}
            picker={g.picker}
            onInspect={() => inspect(g.picker)}
            onAction={runAction}
          />
        ),
      )}
    </div>
  );
  return (
    <RD.Root open={open} onOpenChange={setOpen}>
      <RD.Trigger asChild>
        <Button
          variant="ghost"
          className="cb-composer-options"
          part="composer-options"
          data-cap-part="button composer.options"
          aria-label={`${name}: ${full.join(" · ")}`}
          title={full.join(" · ")}
        >
          {model ? <ModelMark item={selectedModel(model.groups)} size={16} /> : null}
          {model || effort ? (
            <span className="cb-model-summary">
              {model ? (
                <span className="cb-options-value" data-part="options-model">
                  {shortModelLabel(model.value)}
                </span>
              ) : null}
              {effort ? (
                <span className="cb-options-effort">
                  {model ? (
                    <span className="cb-options-sep" aria-hidden="true">
                      ·
                    </span>
                  ) : null}
                  <span className="cb-options-value" data-part="options-effort" data-short="true">
                    {effort.value}
                  </span>
                </span>
              ) : null}
            </span>
          ) : null}
          {device ? (
            <>
              {model || effort ? (
                <span className="cb-options-sep" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span className="cb-options-value" data-part="options-device">
                {shortDeviceLabel(device.value)}
              </span>
            </>
          ) : null}
          {device?.locked?.warning ? (
            <span className="cb-picker-warning" data-part="options-warning">
              <Icon name="circle-alert" size={12} />
            </span>
          ) : null}
          <Icon name="chevron-down" size={12} />
        </Button>
      </RD.Trigger>
      <BottomSheetContent
        title={page === "model" ? t("composer.options.model") : name}
        part="composer-options-sheet"
        footer={
          selectionError ? (
            <div role="alert">
              <Text tone="fail" variant="prose" icon="circle-alert">
                {selectionError}
              </Text>
            </div>
          ) : undefined
        }
        onDismiss={() => setOpen(false)}
        page={page}
        back={
          page === "model"
            ? { label: t("composer.options.back"), onBack: () => setPage("options") }
            : undefined
        }
      >
        {page === "model" && model ? (
          <ModelPage
            picker={model}
            pageRef={modelPage}
            searchRef={search}
            onPicked={() => setPage("options")}
            onAction={runAction}
          />
        ) : (
          <>
            {body}
            {touch ? (
              <p className="cb-options-sheet-note" data-part="options-note">
                {t("composer.options.note")}
              </p>
            ) : null}
          </>
        )}
      </BottomSheetContent>
    </RD.Root>
  );
}

/** One group of the options sheet: a picker's items as radios, or its locked value read-only. */
function OptionsGroup({
  group,
  segmented,
  title,
  picker,
  onInspect,
  onAction,
}: {
  group: string;
  /** Touch: the picker's few items as one segmented control (thinking low / medium / high). */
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
      {picker.locked ? (
        <p
          tabIndex={-1}
          className="cb-options-locked"
          data-part="options-locked"
          data-locked="true"
        >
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
      ) : segmented &&
        picker.groups.length === 1 &&
        !picker.disabled &&
        !picker.groups[0]?.items.some((it, i) => i >= 4 || it.disabled || it.label.length > 6) ? (
        <SegmentedItems title={title} picker={picker} />
      ) : (
        <div className="cb-options-list" role="radiogroup" aria-labelledby={titleId}>
          {picker.groups.map((g, gi) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the picker's groups have no ids; their order is fixed
            <div key={gi} className="cb-options-sub">
              {g.label ? <div className="cb-options-label">{g.label}</div> : null}
              {g.items.map((it, index) => {
                const disabled = picker.disabled === true || it.disabled === true;
                // a described item: named by its label and tag, its sentence the description
                const itemId = `${id}-${gi}-${index}`;
                const described = it.description !== undefined;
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
                    key={it.id}
                    className="cb-options-item"
                    data-part="options-item"
                    data-checked={it.checked ? "true" : undefined}
                    data-disabled={disabled ? "true" : undefined}
                    data-described={described ? "true" : undefined}
                  >
                    <input
                      type="radio"
                      className="cb-sr-only"
                      name={id}
                      value={it.id}
                      checked={it.checked === true}
                      disabled={disabled}
                      onChange={() => picker.onPick(it.id)}
                      {...(described
                        ? {
                            "aria-labelledby": it.tag
                              ? `${itemId}-label ${itemId}-tag`
                              : `${itemId}-label`,
                            "aria-describedby": `${itemId}-desc`,
                          }
                        : {})}
                    />
                    {it.icon ? <Icon name={it.icon} size={14} /> : null}
                    {described ? (
                      <span className="cb-options-body">
                        <span className="cb-options-head">{head}</span>
                        <span
                          className="cb-options-desc"
                          data-part="options-desc"
                          id={`${itemId}-desc`}
                        >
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
              })}
            </div>
          ))}
        </div>
      )}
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

/**
 * A picker's unavailable rows in the sheet (§6.16.3 "Unavailable rows"): after the choices, each
 * its name, its status and at most one real button (named by its label and the row's name), which
 * keeps the sheet open: the row's status changes in place once the action is done.
 */
function UnavailableRows({ items }: { items: PickerUnavailableItem[] }): JSX.Element | null {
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

/** A picker's items as a `Segmented`: a change picks the item (and plays the selection haptic). */
function SegmentedItems({ title, picker }: { title: string; picker: PickerProps }): JSX.Element {
  const items = picker.groups.flatMap((g) => g.items);
  const checked = items.find((i) => i.checked)?.id ?? "";
  return (
    <Segmented
      fill
      label={title}
      value={checked}
      options={items.map((i) => ({ value: i.id, label: i.label }))}
      onChange={(id) => {
        const item = items.find((i) => i.id === id);
        if (item && item.disabled !== true && picker.disabled !== true) picker.onPick(id);
      }}
    />
  );
}

/**
 * The model page of the options sheet (§6.16.2, §6.59 "In-sheet drill-in"): above
 * {@link LONG_PICKER_THRESHOLD} models a search field over the list (matching the model and the
 * provider names), the current and pinned models in a group of their own, then one group per
 * provider, each a `SheetOptionList`. ↑/↓ move between the models (and up into the search
 * field) without picking; Space, Enter or a tap picks and goes back. Enter in the field picks the
 * first match.
 */
function ModelPage({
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
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
