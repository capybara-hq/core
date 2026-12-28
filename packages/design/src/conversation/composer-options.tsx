import * as RD from "@radix-ui/react-dialog";
import { type JSX, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { Button } from "./../controls/button";
import { Icon } from "./../icons/icon";
import { Text } from "./../layout/index";
import { BottomSheetContent, BottomSheetFrame } from "./../overlays/bottom-sheet";
import { focusOnOpen, lastInputWasKey } from "./../overlays/quiet-focus";
import { SheetGroup, SheetRow } from "./../overlays/sheet-parts";
import { useOverlayHistory } from "./../overlays/use-overlay-history";
import { useDesignT } from "./../provider";
import { useMobileSizes } from "./../shell/touch";
import type { PickerProps } from "./composer";
import { ModelPage } from "./composer-options/model-page";
import { OptionsGroup } from "./composer-options/options-group";
import { shortDeviceLabel, shortModelLabel } from "./composer-options/selection";
import { ModelMark, selectedModel } from "./model-mark";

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

function useOptionsPageFocus({
  page,
  open,
  optionsBody,
  modelRow,
  modelPage,
  search,
}: {
  page: "options" | "model";
  open: boolean;
  optionsBody: RefObject<HTMLDivElement | null>;
  modelRow: RefObject<HTMLButtonElement | null>;
  modelPage: RefObject<HTMLDivElement | null>;
  search: RefObject<HTMLInputElement | null>;
}): void {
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
      return;
    }
    const body = optionsBody.current;
    const fallback =
      body?.querySelector<HTMLElement>('[data-group="model"] [data-part="options-locked"]') ??
      body?.querySelector<HTMLElement>(
        "input:checked:not(:disabled), button:not(:disabled), input:not(:disabled)",
      ) ??
      body;
    focusOnOpen(modelRow.current && !modelRow.current.disabled ? modelRow.current : fallback);
  }, [page, open, optionsBody, modelRow, modelPage, search]);
}

function OptionsTrigger({
  name,
  full,
  model,
  effort,
  device,
}: {
  name: string;
  full: string[];
  model?: PickerProps | undefined;
  effort?: PickerProps | undefined;
  device?: PickerProps | undefined;
}): JSX.Element {
  return (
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
  );
}

/**
 * One compact button (`DeepSeek · High · Personal`) for the device, permission, model and effort pickers,
 * opening a bottom sheet with one group each. The groups reuse the pickers' props: their items
 * (disabled ones with their reason), their notes, and a locked picker (a conversation's
 * device) shown read-only with its hint. Choosing an item calls the picker's `onPick` and
 * keeps the sheet open, so all choices can be set in one go. The model is one row (Model ·
 * current model ›) that opens the model page in the same sheet: a search field above
 * `LONG_PICKER_THRESHOLD` models, the current and the pinned (agent default) models first,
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
  useOptionsPageFocus({ page, open, optionsBody, modelRow, modelPage, search });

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
            segmented={g.key === "effort"}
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
      <OptionsTrigger name={name} full={full} model={model} effort={effort} device={device} />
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

export {
  type ComposerSelection,
  type ComposerSelectionResult,
  type ComposerSelector,
  type ComposerUsage,
  shortDeviceLabel,
  shortModelLabel,
  useComposerSelection,
} from "./composer-options/selection";
