"use client";

import type {
  ComposerSelection,
  ComposerSelector,
  PickerProps,
  PickerUnavailableItem,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type Agent,
  EFFORTS,
  type Effort,
  findModel,
  type ModelInfo,
  type ProviderModels,
} from "../../lib/agents";
import { modelSubject } from "../../lib/catalog";
import {
  type ConversationTargetItem,
  type TargetDeviceOptions,
  type TargetIcon,
  targetEfforts,
  targetRowId,
} from "../../lib/conversation-targets";
import type { ExternalConversationView, ModelRef, Selection } from "../../lib/conversations";
import {
  chosenDeviceId,
  type Device,
  type DeviceList,
  type DeviceProjectList,
  deviceChoiceShown,
  deviceHasOwner,
  devicePickable,
  deviceState,
  deviceStateBlocksUse,
} from "../../lib/devices";
import { extensionLabel } from "../../lib/extension-label";
import { retryOnMountOf } from "../../lib/query/client";
import { deviceProjectsQuery, devicesQuery } from "../../lib/query/devices";
import { keys } from "../../lib/query/keys";
import { conversationTargetsQuery } from "../../lib/query/targets";
import { onForeground } from "../../lib/sse";
import { useDeviceName } from "../use-device-name";
import type { EnableAskRow, Requestable } from "../use-enable-ask";
import { matchesDraftProject, type useDraftLocation } from "./useDraftLocation";

export type { Effort } from "../../lib/agents";

const refId = (r: ModelRef) => `${r.provider}\u0000${r.model}`;
const sameRef = (a: ModelRef | null | undefined, b: ModelRef | null | undefined) =>
  a != null && b != null && a.provider === b.provider && a.model === b.model;

/** The `effort` values a model declares (its standard `effort` knob), in the standard order. */
export function declaredEfforts(m: ModelInfo | undefined): Effort[] {
  const p = m?.parameters.find((x) => x.standard === "effort" || x.key === "effort");
  if (p?.schema.type !== "string" || !("enum" in p.schema)) return [];
  const values = new Set(p.schema.enum);
  return EFFORTS.filter((e) => values.has(e));
}

/** Each visit has its own identity, even when returning to the same device or conversation. */
function useScopedChoice<T>(scopeKey: string | undefined, initial: T) {
  const [state, setState] = useState({ scope: { scopeKey }, value: initial });
  const { scope } = state;
  if (scope.scopeKey !== scopeKey) setState({ scope: { scopeKey }, value: initial });
  const update = useCallback(
    (change: (current: T) => T) => {
      setState((cur) => (cur.scope === scope ? { scope, value: change(cur.value) } : cur));
    },
    [scope],
  );
  return [state.value, update] as const;
}

/** What a send carries: the switch picked since the last message (sent once). */
export type PendingSwitch = { model?: ModelRef; effort?: Effort };

export type SelectionView = {
  /** The model the next message runs on. */
  model: ModelRef | null;
  effort: string | null;
  pending: PendingSwitch;
  /**
   * The picks `p` went out with a message (sent or queued): clear them unless the person picked
   * again meanwhile, and keep showing them until the conversation's selection is read again.
   */
  sent(p: PendingSwitch): void;
  modelPicker: PickerProps;
  /** Undefined when the model declares no effort (the picker hides). */
  effortPicker: PickerProps | undefined;
  contextWindowOf(m: ModelRef): number | undefined;
  reasoningOf(m: ModelRef): boolean | undefined;
};

/**
 * The composer's model and effort (spec §5.2): what the conversation runs on (its `selection`, else
 * the agent's model and saved effort) plus the person's picks, which are kept here and sent with the
 * next message (`model` / `effort` on the message), so the log records the switch at send time. The
 * model list is the org's chat models grouped by provider, the agent's model first; the effort list
 * is exactly what the selected model declares. With `ask`, the models the org turned off that the
 * reader may ask an org admin to turn on (`requestableModels`) follow as unavailable rows, never
 * choosable, and the list is read again each time the menu opens.
 */
export function useSelection(
  providers: ProviderModels[] | undefined,
  agent: Agent | undefined,
  selection: Selection | undefined,
  /** A new conversation: the pick is its first message's, so the menus carry no "from the next
   * message on" note (acceptance 2026-11-07). */
  opts: {
    newConversation?: boolean;
    scopeKey?: string;
    /** "Ask to turn on" (`useEnableAsk`): each requestable model's row, and the read on open. */
    ask?: {
      rowOf(subject: ReturnType<typeof modelSubject>, entry: Requestable): EnableAskRow | null;
      refresh(list: "models"): void;
    };
  } = {},
): SelectionView {
  const t = useTranslations("chat");
  const nextNote = opts.newConversation ? {} : { note: t("nextMessage") };
  const [{ pending, shown }, update] = useScopedChoice<{
    pending: PendingSwitch;
    // Acknowledged picks remain visible until the next authoritative conversation read.
    shown?: { pick: PendingSwitch; base: Selection | undefined };
  }>(opts.scopeKey, { pending: {} });
  const sentPick = shown !== undefined && shown.base === selection ? shown.pick : {};
  const view: PendingSwitch = { ...sentPick, ...pending };
  const agentModel = agent?.definition.model ?? null;
  const agentEffort =
    typeof agent?.definition.modelParams?.effort === "string"
      ? agent.definition.modelParams.effort
      : null;
  const model = view.model ?? selection?.model ?? agentModel;
  const modelInfo = providers && model ? findModel(providers, model) : undefined;
  const efforts = declaredEfforts(modelInfo);
  const defaultEffort = (() => {
    const p = modelInfo?.parameters.find((x) => x.standard === "effort" || x.key === "effort");
    return typeof p?.default === "string" ? p.default : null;
  })();
  // A model picked now resets the effort to the model's default unless an effort is picked too.
  const effort =
    view.effort ??
    (view.model !== undefined
      ? defaultEffort
      : (selection?.effort ?? (sameRef(model, agentModel) ? agentEffort : null) ?? defaultEffort));

  const label = (r: ModelRef | null) =>
    r === null ? "—" : ((providers && findModel(providers, r)?.displayName) ?? r.model);

  const locale = useLocale() === "zh" ? "zh" : "en";
  const sorted = useMemo(() => {
    const list = [...(providers ?? [])];
    // The agent's provider first, and its model first within it.
    list.sort((a, b) =>
      a.provider === agentModel?.provider ? -1 : b.provider === agentModel?.provider ? 1 : 0,
    );
    return list.map((p) => {
      const models = [...p.models].sort((a, b) =>
        agentModel !== null && p.provider === agentModel.provider && a.id === agentModel.model
          ? -1
          : agentModel !== null && p.provider === agentModel.provider && b.id === agentModel.model
            ? 1
            : 0,
      );
      return {
        provider: p,
        label: extensionLabel({ name: p.provider, displayName: p.displayName }, locale),
        items: models.map((m) => {
          const ref = { provider: p.provider, model: m.id };
          return {
            id: refId(ref),
            ...(p.icon ? { providerIcon: { light: p.icon } } : {}),
            label: m.displayName || m.id,
            // the agent's default leads a long list with the current model (§6.16.2, §6.16.3)
            ...(sameRef(ref, agentModel) ? { tag: t("agentDefault"), pinned: true } : {}),
            checked: sameRef(ref, model),
          };
        }),
      };
    });
  }, [providers, agentModel, model, t, locale]);

  const pickModel = useCallback(
    (id: string) => {
      for (const p of providers ?? []) {
        for (const m of p.models) {
          const ref = { provider: p.provider, model: m.id };
          if (refId(ref) === id) {
            update((cur) => ({ ...cur, pending: { model: ref } }));
            return;
          }
        }
      }
    },
    [providers, update],
  );

  // A provider's models the org turned off that the reader may ask for follow its choices under
  // its label. Never choosable: `pickModel` looks only at `p.models`. Rows the reader can do
  // nothing about (an org admin's: they switch it on themselves) are not drawn.
  const groups: PickerProps["groups"] = sorted.flatMap(
    ({ provider: p, label: groupLabel, items }) => {
      const unavailable: PickerUnavailableItem[] =
        opts.ask === undefined
          ? []
          : (p.requestableModels ?? []).flatMap((m) => {
              const row = opts.ask?.rowOf(modelSubject(p.provider, m.id), m) ?? null;
              if (row === null || row.admin === true) return [];
              return [
                {
                  id: refId({ provider: p.provider, model: m.id }),
                  label: m.displayName || m.id,
                  status: row.status,
                  ...(row.action !== undefined ? { action: row.action } : {}),
                },
              ];
            });
      return [{ label: groupLabel, items, ...(unavailable.length > 0 ? { unavailable } : {}) }];
    },
  );

  const modelPicker: PickerProps = {
    label: t("pickModel"),
    value: label(model),
    groups,
    ...nextNote,
    disabled: providers === undefined,
    ...(opts.ask !== undefined ? { onOpen: () => opts.ask?.refresh("models") } : {}),
    onPick: pickModel,
  };
  const effortPicker: PickerProps | undefined =
    efforts.length === 0
      ? undefined
      : {
          label: t("pickEffort"),
          value: effort !== null ? t(`effort.${effort as Effort}`) : t("effortDefault"),
          groups: [
            {
              items: efforts.map((e) => ({
                id: e,
                label: t(`effort.${e}`),
                checked: e === effort,
              })),
            },
          ],
          ...nextNote,
          onPick: (id) =>
            update((cur) => ({ ...cur, pending: { ...cur.pending, effort: id as Effort } })),
        };

  return {
    model,
    effort,
    pending,
    sent: useCallback(
      (p: PendingSwitch) => {
        update(({ pending: cur }) => ({
          pending: cur.model === p.model && cur.effort === p.effort ? {} : cur,
          shown: { pick: p, base: selection },
        }));
      },
      [selection, update],
    ),
    modelPicker,
    effortPicker,
    contextWindowOf: useCallback(
      (m: ModelRef) => (providers ? findModel(providers, m)?.contextWindow : undefined),
      [providers],
    ),
    reasoningOf: useCallback(
      (m: ModelRef) => (providers ? findModel(providers, m)?.capabilities.reasoning : undefined),
      [providers],
    ),
  };
}

/** Keep the hydrated first paint. A return from setup may precede the first service report. */
export function useDraftDiscovery(orgId: string, requested: string | null, picked: string | null) {
  const qc = useQueryClient();
  const targetsQ = conversationTargetsQuery(orgId);
  const devicesQ = devicesQuery(orgId);
  // Hydration restores the answer without the query function. A browser observer (including
  // LocalMode) installs the function, so a later visit must refresh even a fresh cache.
  const [client] = useState(() => {
    const cached = qc.getQueryCache().find(targetsQ);
    return !cached || cached.options.queryFn !== undefined;
  });
  // Each list may need one more read after the first answer on entry or return.
  const budget = useCallback(
    (offset: 0 | 1) => {
      const count = (key: readonly unknown[]) =>
        (qc.getQueryState(key)?.dataUpdateCount ?? 0) + offset;
      return {
        devices: count(keys.org(orgId).devices()),
        targets: count(keys.org(orgId).conversationTargets()),
        hydrated: !offset,
      };
    },
    [qc, orgId],
  );
  const [followUp, setFollowUp] = useState(() => budget(client ? 1 : 0));
  useEffect(
    () =>
      onForeground((event) => {
        if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
        const targetKey = keys.org(orgId).conversationTargets();
        setFollowUp(budget(1));
        for (const queryKey of [targetKey, keys.org(orgId).devices()])
          void qc.invalidateQueries({ queryKey, exact: true });
      }),
    [orgId, qc, budget],
  );
  const refetchOnMount = client ? ("always" as const) : true;
  const wanted = (id: string) => picked === null || id === picked;
  const devicesRead = useQuery({
    ...devicesQ,
    refetchOnMount,
    retryOnMount: retryOnMountOf(devicesQ.queryKey),
    refetchInterval: ({ state }) =>
      requested !== null &&
      state.status === "success" &&
      state.dataUpdateCount === followUp.devices &&
      !state.data?.items.some((d) => wanted(d.id) && devicePickable(d))
        ? 3000
        : false,
  });
  const targetsRead = useQuery({
    ...targetsQ,
    refetchOnMount,
    retryOnMount: retryOnMountOf(targetsQ.queryKey),
    refetchInterval: ({ state }) => {
      if (state.status !== "success" || state.dataUpdateCount !== followUp.targets) return false;
      if (requested === null) {
        if (!devicesRead.data?.items.some(deviceHasOwner)) return false;
        if (followUp.hydrated && state.data?.targets.length) return false;
      } else {
        const tool = state.data?.targets.find((t) => targetRowId(t) === requested);
        if (
          tool?.target.devices.some((d) => wanted(d.deviceId) && d.ready !== false && !d.restarting)
        )
          return false;
      }
      return 3000;
    },
  });
  return { targetsQ, targetsRead, devicesRead };
}

export type DeviceChoice = {
  draftProject?: { deviceId: string; name: string; path: string };
  onNative?: () => void;
  blocked?: boolean;
  isCurrent?: () => boolean;
  deviceId: string | undefined;
  project: string | undefined;
  projectPath?: string | undefined;
  /** Why the chosen location is blocked, or why an unbound cloud draft has no device. */
  unavailable?: string;
  picker: PickerProps | undefined;
  projectPicker?: PickerProps;
  create?: { onClose(): void };
};

/** A project item's id in the project picker; the bare prefix is free mode. */
const PROJECT_ITEM = "project:";
const AUTO_DEVICE = "auto-device";

/**
 * The last used, default or first usable device starts the draft. Picking a device or project,
 * or resolving a local target, pins the location. A refresh can block it but cannot move it.
 * Only a deliberate change of location releases the draft's project references.
 */
export function useDeviceChoice(
  orgId: string,
  { data: fullList, isPending }: { data: DeviceList | undefined; isPending: boolean },
  location: ReturnType<typeof useDraftLocation>,
  selection?: ConversationTargetItem | null,
): DeviceChoice {
  // An unresolved external selection still excludes all native devices.
  const target = selection === undefined ? undefined : (selection?.target.devices ?? []);
  const t = useTranslations("chat");
  const te = useTranslations("devices");
  const common = useTranslations("common");
  const nameOf = useDeviceName();
  const qc = useQueryClient();
  const { picked, project: pickedProject, choose } = location;
  const [creating, setCreating] = useState(false);
  const list =
    fullList !== undefined && target !== undefined
      ? {
          ...fullList,
          items: fullList.items.filter((e) => target.some((d) => d.deviceId === e.id)),
        }
      : fullList;
  const notReady = new Set(
    target?.filter((d) => d.ready === false || d.restarting).map((d) => d.deviceId),
  );
  const candidate = list === undefined ? undefined : chosenDeviceId(list, picked, notReady);
  const missing = picked !== null && candidate !== picked;
  const id = missing ? undefined : candidate;
  // Bind the first resolved local device, including when it was the sole option.
  if (target !== undefined && id !== undefined && picked === null) choose(id);
  const noDevice = fullList !== undefined && chosenDeviceId(fullList) === undefined;
  const offerAutomatic = missing && noDevice && target === undefined && !pickedProject;
  const draft = {
    ...(pickedProject &&
      picked && {
        draftProject: { deviceId: picked, name: pickedProject.name, path: pickedProject.path },
      }),
    ...(!location.ref && target && noDevice && !pickedProject && { onNative: () => choose(null) }),
  };
  const unavailable =
    missing || (target !== undefined && !id)
      ? { blocked: true, unavailable: t("targetNotReady") }
      : {};
  const projectsQ = deviceProjectsQuery(orgId, id ?? "");
  const projectsRead = useQuery({
    ...projectsQ,
    enabled: id !== undefined,
    refetchOnWindowFocus: pickedProject ? "always" : false,
    retryOnMount: retryOnMountOf(projectsQ.queryKey),
  });
  const projects = projectsRead.data;
  // Keep the project picker in place while its choices load.
  const projectsLoading = id !== undefined && projectsRead.isPending;
  if (isPending || location.pending) {
    return {
      ...draft,
      blocked: picked !== null,
      deviceId: undefined,
      project: undefined,
      picker: {
        label: t("pickDevice"),
        value: common("loading"),
        disabled: true,
        groups: [],
        onPick: () => {},
      },
    };
  }
  if (
    list === undefined ||
    (!offerAutomatic && !pickedProject && !deviceChoiceShown(list)) ||
    (target !== undefined && !list.items.length)
  ) {
    return { ...draft, ...unavailable, deviceId: undefined, project: undefined, picker: undefined };
  }
  if (!offerAutomatic && !pickedProject && list.items.length === 0) {
    return {
      ...draft,
      ...unavailable,
      deviceId: undefined,
      project: undefined,
      picker: {
        label: t("pickDevice"),
        value: t("noDevice"),
        icon: "cpu",
        groups: [],
        action: { label: te("new"), icon: "plus", onSelect: () => setCreating(true) },
        note: t("deviceNote"),
        onPick: () => {},
      },
      ...(creating ? { create: { onClose: () => setCreating(false) } } : {}),
    };
  }
  const current = list.items.find((e) => e.id === id);
  const offered = projects?.supported === true ? projects.projects : [];
  const matches = (data: DeviceProjectList | undefined) =>
    matchesDraftProject(data, pickedProject, location.projectRefused, selection?.extension);
  const project = matches(projects) ? pickedProject : null;
  const lost = pickedProject !== null && (!project || projectsRead.isError);
  const isCurrent = () => {
    if (!location.isCurrent()) return false;
    if (!id) return !missing;
    const device = qc
      .getQueryData<DeviceList>(keys.org(orgId).devices())
      ?.items.find((d) => d.id === id);
    if (!device || !devicePickable(device)) return false;
    if (!pickedProject) return true;
    const latest = qc.getQueryState<DeviceProjectList>(projectsQ.queryKey);
    return latest?.status === "success" && !!matches(latest.data);
  };
  const tagOf = (e: Device) => {
    const state = deviceState(e);
    if (deviceStateBlocksUse(state)) return { disabled: true, tag: te(`state.${state}`) };
    if (target?.find((d) => d.deviceId === e.id)?.restarting)
      return { disabled: true, tag: t("restarting") };
    if (notReady.has(e.id)) return { disabled: true, tag: t("targetNotReady") };
    if (state === "online") return { tag: te("state.online") };
    return {};
  };
  const name = current ? nameOf(current) : "—";
  // the one device a local agent is on: shown, not changeable
  const locked =
    !location.unavailable && target && list.items.length === 1 && current
      ? lockedDevicePicker(
          { label: t("pickDevice"), hint: t("targetDeviceOnly"), deleted: "—" },
          id,
          current,
          nameOf,
        )
      : undefined;
  return {
    ...draft,
    deviceId: id,
    project: project?.name,
    projectPath: project?.path,
    isCurrent,
    ...(lost && id !== undefined
      ? { blocked: true, unavailable: t("external.failures.invalid_cwd") }
      : !missing && target === undefined && noDevice && list.providers.length === 0
        ? { unavailable: t("deviceOffline") }
        : unavailable),
    picker: locked ?? {
      label: t("pickDevice"),
      value: name,
      disabled: !offerAutomatic && !list.items.length,
      groups: [
        ...(offerAutomatic ? [{ items: [{ id: AUTO_DEVICE, label: t("modeTier.auto") }] }] : []),
        {
          items: list.items.map((e) => ({
            id: e.id,
            label: nameOf(e),
            checked: e.id === id,
            // no daily mode mark: the conversation's permission picker says what may run
            ...tagOf(e),
          })),
        },
      ],
      note: t("deviceNote"),
      onPick: (choice) => {
        // a project belongs to its device: another device (even back to this one) starts free
        if (choice !== id) choose(choice === AUTO_DEVICE ? null : choice);
        else if (!location.ref || location.unavailable) choose(choice, pickedProject);
      },
    },
    ...(projectsLoading
      ? {
          projectPicker: {
            label: t("projectGroup"),
            value: pickedProject?.name ?? t("freeMode"),
            disabled: true,
            notice: t("projectsLoading"),
            groups: [],
            onPick: () => {},
          },
        }
      : (id !== undefined && offered.length > 0) || lost
        ? {
            projectPicker: {
              label: t("projectGroup"),
              value: pickedProject?.name ?? t("freeMode"),
              groups: [
                {
                  items: [
                    { id: PROJECT_ITEM, label: t("freeMode"), checked: pickedProject === null },
                    ...offered.map((p) => ({
                      id: `${PROJECT_ITEM}${p.name}`,
                      label: p.name,
                      checked: p.name === project?.name,
                    })),
                  ],
                },
              ],
              onPick: (choice: string) => {
                const name = choice.slice(PROJECT_ITEM.length);
                const choiceProject = offered.find((p) => p.name === name);
                if (name && !choiceProject) return;
                if (id !== undefined) choose(id, choiceProject);
                else if (noDevice && target === undefined) choose(null);
                else choose(picked);
              },
            },
          }
        : {}),
  };
}

/**
 * An existing conversation's device, read only (the top strip's `locked` picker): its name,
 * "device deleted" when the bound device is gone, nothing for a conversation with none bound.
 */
export function lockedDevicePicker(
  text: { label: string; hint: string; deleted: string },
  deviceId: string | null | undefined,
  device: Pick<Device, "name"> | null | undefined,
  nameOf: (e: Pick<Device, "name">) => string,
): PickerProps | undefined {
  if (!deviceId || device === undefined) return undefined;
  return {
    label: text.label,
    value: device === null ? text.deleted : nameOf(device),
    locked: { hint: text.hint },
    groups: [],
    onPick: () => {},
  };
}

/**
 * An existing conversation's project, read only (project root §4.3: shown, never changed here):
 * the top strip's locked project picker, nothing for a conversation in free mode.
 */
export function lockedProjectPicker(
  text: { label: string; hint: string },
  project: string | null | undefined,
): PickerProps | undefined {
  if (!project) return undefined;
  return {
    label: text.label,
    value: project,
    locked: { hint: text.hint },
    groups: [],
    onPick: () => {},
  };
}

/** What a local agent's first message carries from the composer's pickers. */
export type TargetPicks = { model?: string; effort?: string; mode?: string };

/** Preserve the cloud pickers' menu actions, locked values and unavailable request rows. */
function cloudSelector(picker: PickerProps): ComposerSelector {
  const { label, value, groups, note, notice, action, onOpen } = picker;
  const items = groups.flatMap((g) => g.items);
  const reason = picker.locked?.hint ?? (picker.disabled ? value : undefined);
  return {
    label,
    selectedId: items.find((i) => i.checked)?.id ?? null,
    selectedLabel: value,
    ...(reason !== undefined ? { disabledReason: reason } : {}),
    options: groups.flatMap(({ label: group, items }) =>
      items.map(({ checked: _checked, description, disabled, ...option }) => ({
        ...option,
        ...(description ? { hint: description } : {}),
        ...(disabled ? { disabledReason: option.tag ?? label } : {}),
        ...(group !== undefined ? { group } : {}),
      })),
    ),
    unavailable: groups.flatMap(({ label: group, unavailable }) =>
      (unavailable ?? []).map((row) => ({
        ...row,
        ...(group !== undefined ? { group } : {}),
      })),
    ),
    menu: {
      ...(note !== undefined ? { note } : {}),
      ...(notice !== undefined ? { notice } : {}),
      ...(action ? { action } : {}),
      ...(onOpen ? { onOpen } : {}),
    },
    async onSelect(id) {
      if (reason !== undefined || !items.some((i) => i.id === id && !i.disabled))
        return { status: "cancelled" };
      // PermissionPicker still owns consent and the authoritative mutation result.
      picker.onPick(id);
      return { status: "applied" };
    },
  };
}

export function cloudSelection(
  scopeKey: string,
  { modelPicker, effortPicker }: Pick<SelectionView, "modelPicker" | "effortPicker">,
  permission: PickerProps | undefined,
  switchHint: string,
): ComposerSelection {
  return {
    scopeKey,
    model: cloudSelector(modelPicker),
    ...(effortPicker ? { effort: cloudSelector(effortPicker) } : {}),
    ...(permission
      ? {
          mode: {
            ...cloudSelector(permission),
            kind: "cloud",
            ...(permission.locked || permission.disabled
              ? {}
              : { hint: { keys: ["⇧", "Tab"], text: switchHint } }),
            ...(permission.manage ? { manage: permission.manage } : {}),
          },
        }
      : {}),
  };
}

function useEffortLabel() {
  const t = useTranslations("chat");
  return (id: string) => (EFFORTS.some((e) => e === id) ? t(`effort.${id as Effort}`) : id);
}

/** A launch choice belongs only to this draft, target and device. Session switching is separate. */
export function useTargetChoice(
  scopeKey: string,
  device: TargetDeviceOptions | undefined,
  icon: TargetIcon | undefined,
): { picks: TargetPicks; selection: ComposerSelection } {
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const effortLabel = useEffortLabel();
  const [picked, update] = useScopedChoice<TargetPicks>(scopeKey, {});
  const picks: TargetPicks = {};
  function selector<Option extends ComposerSelector["options"][number]>(
    key: keyof TargetPicks,
    label: string,
    options: Option[],
  ): ComposerSelector<Option> {
    const known = (id: string | undefined) => (options.some((o) => o.id === id) ? id : undefined);
    const selectedId = known(picked[key]) ?? known(device?.defaults[key]) ?? null;
    if (selectedId !== null) picks[key] = selectedId;
    return {
      label,
      selectedId,
      selectedLabel: t("effortDefault"),
      options,
      async onSelect(id) {
        if (known(id) === undefined) return { status: "cancelled" };
        update((cur) => ({ ...cur, [key]: id }));
        return { status: "applied" };
      },
    };
  }
  const selection: ComposerSelection = { scopeKey };
  if (device?.models.length)
    selection.model = selector(
      "model",
      t("pickModel"),
      device.models.map((o) => ({
        id: o.id,
        label: o.label[locale],
        ...(icon ? { providerIcon: icon } : {}),
      })),
    );
  const efforts = device ? targetEfforts(device, picks.model) : [];
  // Clear the stored choice as well as the visible one, including after a target refresh.
  if (picked.effort !== undefined && !efforts.includes(picked.effort)) {
    update(({ effort: _, ...rest }) => rest);
  }
  if (efforts.length)
    selection.effort = selector(
      "effort",
      t("pickEffort"),
      efforts.map((id) => ({ id, label: effortLabel(id) })),
    );
  if (device?.modes.length)
    selection.mode = {
      kind: "launch",
      ...selector(
        "mode",
        t("pickMode"),
        device.modes.map(({ id, label, policy }) => ({
          id,
          label: label[locale],
          ...(policy ? { policy, tierLabel: t(`modeTier.${policy.tier}`) } : {}),
        })),
      ),
      hint: { keys: ["⇧", "Tab"], text: t("permission.modeSwitch") },
    };
  return { picks, selection };
}

/** Never infer a recorded model or effort from a device's current launch defaults. */
export function useRecordedSelection(
  scopeKey: string,
  external: ExternalConversationView | null,
  device: TargetDeviceOptions | undefined,
): ComposerSelection {
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const effortLabel = useEffortLabel();
  const locked = (
    label: string,
    id: string,
    display: string,
    icon?: TargetIcon,
  ): ComposerSelector => ({
    label,
    selectedId: id,
    options: [{ id, label: display, ...(icon ? { providerIcon: icon } : {}) }],
    disabledReason: t("external.modelLocked"),
    onSelect: async () => ({ status: "cancelled" }),
  });
  const selection: ComposerSelection = { scopeKey };
  if (external?.model) {
    const model = device?.models.find((o) => o.id === external.model);
    selection.model = locked(
      t("pickModel"),
      external.model,
      model?.label[locale] ?? external.model,
      external.icon,
    );
  }
  if (external?.effort)
    selection.effort = locked(t("pickEffort"), external.effort, effortLabel(external.effort));
  return selection;
}
