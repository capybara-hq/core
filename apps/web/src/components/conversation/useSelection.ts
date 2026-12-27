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
  type TargetDeviceOptions,
  type TargetIcon,
  targetEfforts,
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
export function useDraftDiscovery(orgId: string, local: boolean) {
  const qc = useQueryClient();
  const targetsQ = conversationTargetsQuery(orgId);
  const devicesQ = devicesQuery(orgId);
  const [followUp, setFollowUp] = useState(() => {
    const state = qc.getQueryState(targetsQ.queryKey);
    return state?.isInvalidated ? state.dataUpdateCount + 1 : null;
  });
  useEffect(() => {
    const targetKey = keys.org(orgId).conversationTargets();
    const deviceKey = keys.org(orgId).devices();
    const off = onForeground((event) => {
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      setFollowUp((qc.getQueryState(targetKey)?.dataUpdateCount ?? 0) + 1);
      for (const queryKey of [targetKey, deviceKey])
        void qc.invalidateQueries({ queryKey, exact: true });
    });
    return () => {
      off();
      // On client navigation, make the next visit refresh even inside the freshness window.
      for (const queryKey of [targetKey, deviceKey])
        void qc.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    };
  }, [orgId, qc]);
  const devicesRead = useQuery({ ...devicesQ, retryOnMount: retryOnMountOf(devicesQ.queryKey) });
  const targetsRead = useQuery({
    ...targetsQ,
    retryOnMount: retryOnMountOf(targetsQ.queryKey),
    refetchInterval: ({ state }) =>
      state.status === "success" &&
      state.dataUpdateCount === followUp &&
      (local || devicesRead.data?.items.some(deviceHasOwner))
        ? 3000
        : false,
  });
  return { targetsQ, targetsRead, devicesRead };
}

export type DeviceChoice = {
  blocked?: boolean;
  isCurrent?: () => boolean;
  /**
   * The device the first message binds the conversation to (none: no provider, or none
   * usable).
   */
  deviceId: string | undefined;
  /**
   * The device's project the first message binds the conversation to (project root §4.3);
   * undefined: 自由模式.
   */
  project: string | undefined;
  projectPath?: string | undefined;
  /** Why the chosen location is blocked, or why an unbound cloud draft has no device. */
  unavailable?: string;
  /**
   * Disabled while devices load. Undefined if the read fails or the person has no device and
   * cannot create one: the composer then has no top strip. With no device but a provider, the
   * picker reads "No device" and offers only "New device".
   */
  picker: PickerProps | undefined;
  /**
   * The chosen device's project picker (project root §4.3, composer menus spec §6): free mode and
   * the projects its current mode can read; undefined when the device offers none.
   */
  projectPicker?: PickerProps;
  /**
   * The new-device dialog the picker's "New device" opened (the Devices page's, `DeviceCreateDialog`):
   * the composer draws it while set.
   */
  create?: { onClose(): void };
};

/** A project item's id in the project picker; the bare prefix is free mode. */
const PROJECT_ITEM = "project:";

/**
 * The new conversation's device picker (environments design §4.1 item 2, §9): the person's
 * devices; the ones whose provider is gone (hint 不可用), whose files are lost (hint 文件已丢失;
 * 重建文件 on its page first) or whose machine is offline (hint 离线) shown but not selectable; a
 * connected one that is online says 在线. It starts on the last used device, else the
 * default, else the first usable one ({@link chosenDeviceId}). It shows when the platform has a
 * cloud sandbox or the person has a local device. Without a cloud sandbox and with every local
 * device offline, nothing is chosen and `unavailable` holds the reason the composer shows; the
 * first send then goes without a device.
 *
 * A second picker after it binds the conversation to a project (project root §4.3, composer menus
 * spec §6: the top strip reads device / project): free mode (the default) and the chosen device's
 * projects its current mode can read. A device without projects, or one that does not support
 * them, offers no project picker (while its projects are read the picker stands disabled on
 * free mode, with a loading notice); another device drops the pick.
 *
 * With no device at all but a device provider on in the org ({@link canCreateDevice}), there is
 * nothing to pick: the button leads with the device icon and says "No device" (the first send goes
 * without one), and the menu holds only "New device" (the Devices page's new-device dialog, which
 * `create` asks the composer to draw) and the note.
 */
export function useDeviceChoice(
  orgId: string,
  { data: fullList, isPending }: { data: DeviceList | undefined; isPending: boolean },
  /**
   * A local agent is chosen: only the devices it is on are listed, one where it is not ready is
   * shown disabled with the readiness hint, and the single device left is locked.
   */
  target?: readonly TargetDeviceOptions[],
  preferredDevice: string | null = null,
): DeviceChoice {
  const t = useTranslations("chat");
  const te = useTranslations("devices");
  const common = useTranslations("common");
  const nameOf = useDeviceName();
  const qc = useQueryClient();
  const [picked, setPicked] = useState(preferredDevice);
  /** Choosing a directory pins its device as well as the project name and path. */
  const [pickedProject, setPickedProject] = useState<{ name: string; path: string } | null>(null);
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
  if (target !== undefined && id !== undefined && picked === null) setPicked(id);
  const unavailable =
    missing || (target !== undefined && !id)
      ? { blocked: true, unavailable: t("targetNotReady") }
      : {};
  // prefetched with the page for the device it starts on (the route's `then`)
  const projectsQ = deviceProjectsQuery(orgId, id ?? "");
  const projectsRead = useQuery({
    ...projectsQ,
    enabled: id !== undefined,
    refetchOnWindowFocus: pickedProject ? "always" : false,
    retryOnMount: retryOnMountOf(projectsQ.queryKey),
  });
  const projects = projectsRead.data;
  // while the device's projects are read the project picker stands disabled on free mode, so it
  // does not pop in later; it is absent only once the read found none (or failed)
  const projectsLoading = id !== undefined && projectsRead.isPending;
  if (isPending) {
    return {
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
    !deviceChoiceShown(list) ||
    (target !== undefined && !list.items.length)
  ) {
    return { ...unavailable, deviceId: undefined, project: undefined, picker: undefined };
  }
  if (list.items.length === 0) {
    // nothing to pick: say what happens and offer the one next step (deviceChoiceShown: a
    // provider is on, so a device can be created)
    return {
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
    pickedProject !== null &&
    data?.supported &&
    data.projects.some((p) => p.name === pickedProject.name && p.path === pickedProject.path);
  const project = matches(projects) ? pickedProject : null;
  const lost = id !== undefined && pickedProject !== null && (!project || projectsRead.isError);
  const isCurrent = () => {
    if (!id) return !missing;
    const device = qc
      .getQueryData<DeviceList>(keys.org(orgId).devices())
      ?.items.find((d) => d.id === id);
    return (
      !!device &&
      devicePickable(device) &&
      (!pickedProject || !!matches(qc.getQueryData<DeviceProjectList>(projectsQ.queryKey)))
    );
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
    target !== undefined && list.items.length === 1 && current !== undefined
      ? lockedDevicePicker(
          { label: t("pickDevice"), hint: t("targetDeviceOnly"), deleted: "—" },
          id,
          current,
          nameOf,
        )
      : undefined;
  return {
    deviceId: id,
    project: project?.name,
    projectPath: project?.path,
    isCurrent,
    ...(lost
      ? { blocked: true, unavailable: t("external.failures.invalid_cwd") }
      : !missing && target === undefined && id === undefined && list.providers.length === 0
        ? { unavailable: t("deviceOffline") }
        : unavailable),
    picker: locked ?? {
      label: t("pickDevice"),
      value: name,
      groups: [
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
        if (choice !== id) setPickedProject(null);
        setPicked(choice);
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
      : id !== undefined && (offered.length > 0 || lost)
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
                setPicked(id);
                setPickedProject(choiceProject ?? null);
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
