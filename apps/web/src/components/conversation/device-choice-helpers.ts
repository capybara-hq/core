import type { PickerProps } from "@capybara-hq/design";
import type { QueryClient } from "@tanstack/react-query";
import type { useTranslations } from "next-intl";
import type { TargetDeviceOptions } from "../../lib/conversation-targets";
import {
  chosenDeviceId,
  type Device,
  type DeviceList,
  type DeviceProject,
  type DeviceProjectList,
  deviceChoiceShown,
  devicePickable,
  deviceState,
  deviceStateBlocksUse,
} from "../../lib/devices";
import { keys } from "../../lib/query/keys";
import { serviceMessage } from "./LocalServiceNotice";

export const PROJECT_ITEM = "project:";
export const AUTO_DEVICE = "auto-device";

export function prioritizeMatch(aMatches: boolean, bMatches: boolean): number {
  if (aMatches) return -1;
  if (bMatches) return 1;
  return 0;
}

export function deviceTagOf(
  e: Device,
  target: readonly TargetDeviceOptions[] | undefined,
  notReady: ReadonlySet<string>,
  t: ReturnType<typeof useTranslations<"chat">>,
  te: ReturnType<typeof useTranslations<"devices">>,
) {
  const state = deviceState(e);
  if (deviceStateBlocksUse(state)) return { disabled: true, tag: te(`state.${state}`) };
  const reason = serviceMessage(target?.find((d) => d.deviceId === e.id));
  if (reason) return { disabled: true, tag: t(reason) };
  if (notReady.has(e.id)) return { disabled: true, tag: t("targetNotReady") };
  if (state === "online") return { tag: te("state.online") };
  return {};
}

export function resolveDeviceUnavailable(params: {
  lost: boolean;
  id: string | undefined;
  missing: boolean;
  target: readonly TargetDeviceOptions[] | undefined;
  noDevice: boolean;
  list: DeviceList;
  base: { blocked?: boolean; unavailable?: string };
  t: ReturnType<typeof useTranslations<"chat">>;
}): { blocked?: boolean; unavailable?: string } {
  if (params.lost && params.id !== undefined) {
    return { blocked: true, unavailable: params.t("external.failures.invalid_cwd") };
  }
  if (
    !params.missing &&
    params.target === undefined &&
    params.noDevice &&
    !params.list.providers.length
  ) {
    return { unavailable: params.t("deviceOffline") };
  }
  return params.base;
}

export function filterDeviceList(
  fullList: DeviceList | undefined,
  target: readonly TargetDeviceOptions[] | undefined,
): DeviceList | undefined {
  if (fullList === undefined || target === undefined) return fullList;
  return {
    ...fullList,
    items: fullList.items.filter((e) => target.some((d) => d.deviceId === e.id)),
  };
}

type ProjectRef = Pick<DeviceProject, "name" | "path">;

export function resolveDeviceSelectionState(params: {
  fullList: DeviceList | undefined;
  target: readonly TargetDeviceOptions[] | undefined;
  picked: string | null;
  pickedProject: ProjectRef | null;
  t: ReturnType<typeof useTranslations<"chat">>;
}) {
  const { fullList, target, picked, pickedProject, t } = params;
  const list = filterDeviceList(fullList, target);
  const notReady = new Set(
    target?.filter((d) => d.ready === false || d.restarting).map((d) => d.deviceId),
  );
  const candidate = list === undefined ? undefined : chosenDeviceId(list, picked, notReady);
  const missing = picked !== null && candidate !== picked;
  const id = missing ? undefined : candidate;
  const noDevice = fullList !== undefined && chosenDeviceId(fullList) === undefined;
  const offerAutomatic = missing && noDevice && target === undefined && !pickedProject;
  const unavailable =
    missing || (target !== undefined && !id)
      ? { blocked: true, unavailable: t("targetNotReady") }
      : {};
  return { list, notReady, missing, id, noDevice, offerAutomatic, unavailable };
}

export function buildDeviceDraft(params: {
  pickedProject: ProjectRef | null;
  picked: string | null;
  hasRef: boolean;
  target: readonly TargetDeviceOptions[] | undefined;
  noDevice: boolean;
  choose: (deviceId: string | null, project?: ProjectRef | null) => void;
}) {
  return {
    ...(params.pickedProject &&
      params.picked && {
        draftProject: {
          deviceId: params.picked,
          name: params.pickedProject.name,
          path: params.pickedProject.path,
        },
      }),
    ...(!params.hasRef &&
      params.target &&
      params.noDevice &&
      !params.pickedProject && { onNative: () => params.choose(null) }),
  };
}

export function buildDevicePicker(params: {
  list: DeviceList;
  id: string | undefined;
  name: string;
  offerAutomatic: boolean;
  target: readonly TargetDeviceOptions[] | undefined;
  notReady: ReadonlySet<string>;
  hasRef: boolean;
  locationUnavailable: boolean;
  pickedProject: ProjectRef | null;
  nameOf: (e: Device) => string;
  choose: (deviceId: string | null, project?: ProjectRef | null) => void;
  t: ReturnType<typeof useTranslations<"chat">>;
  te: ReturnType<typeof useTranslations<"devices">>;
}): PickerProps {
  const { list, id, name, offerAutomatic, target, notReady, nameOf, choose, t, te } = params;
  return {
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
          ...deviceTagOf(e, target, notReady, t, te),
        })),
      },
    ],
    note: t("deviceNote"),
    onPick: (choice) => {
      // a project belongs to its device: another device (even back to this one) starts free
      if (choice !== id) choose(choice === AUTO_DEVICE ? null : choice);
      else if (!params.hasRef || params.locationUnavailable) choose(choice, params.pickedProject);
    },
  };
}

export function isDeviceChoiceHidden(
  list: DeviceList | undefined,
  offerAutomatic: boolean,
  pickedProject: ProjectRef | null,
  target: readonly TargetDeviceOptions[] | undefined,
): boolean {
  if (list === undefined) return true;
  if (!offerAutomatic && !pickedProject && !deviceChoiceShown(list)) return true;
  return target !== undefined && list.items.length === 0;
}

export function buildEmptyDevicePicker(
  t: ReturnType<typeof useTranslations<"chat">>,
  te: ReturnType<typeof useTranslations<"devices">>,
  onCreate: () => void,
): PickerProps {
  return {
    label: t("pickDevice"),
    value: t("noDevice"),
    icon: "cpu",
    groups: [],
    action: { label: te("new"), icon: "plus", onSelect: onCreate },
    note: t("deviceNote"),
    onPick: () => {},
  };
}

export function isDeviceChoiceCurrent(params: {
  locationIsCurrent: () => boolean;
  id: string | undefined;
  missing: boolean;
  qc: QueryClient;
  orgId: string;
  pickedProject: ProjectRef | null;
  projectsQueryKey: readonly unknown[];
  matches: (data: DeviceProjectList | undefined) => boolean | undefined;
}): boolean {
  if (!params.locationIsCurrent()) return false;
  if (!params.id) return !params.missing;
  const device = params.qc
    .getQueryData<DeviceList>(keys.org(params.orgId).devices())
    ?.items.find((d) => d.id === params.id);
  if (!device || !devicePickable(device)) return false;
  if (!params.pickedProject) return true;
  const latest = params.qc.getQueryState<DeviceProjectList>(params.projectsQueryKey);
  return latest?.status === "success" && Boolean(params.matches(latest.data));
}

export function buildProjectPicker(params: {
  projectsLoading: boolean;
  id: string | undefined;
  offered: readonly DeviceProject[];
  lost: boolean;
  pickedProject: ProjectRef | null;
  project: ProjectRef | null;
  noDevice: boolean;
  target: readonly TargetDeviceOptions[] | undefined;
  picked: string | null;
  choose: (deviceId: string | null, project?: ProjectRef | null) => void;
  t: ReturnType<typeof useTranslations<"chat">>;
}): { projectPicker?: PickerProps } {
  const { projectsLoading, id, offered, lost, pickedProject, project, t } = params;
  if (projectsLoading) {
    return {
      projectPicker: {
        label: t("projectGroup"),
        value: pickedProject?.name ?? t("freeMode"),
        disabled: true,
        notice: t("projectsLoading"),
        groups: [],
        onPick: () => {},
      },
    };
  }
  if ((id === undefined || offered.length === 0) && !lost) return {};
  return {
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
        if (id !== undefined) params.choose(id, choiceProject);
        else if (params.noDevice && params.target === undefined) params.choose(null);
        else params.choose(params.picked);
      },
    },
  };
}
