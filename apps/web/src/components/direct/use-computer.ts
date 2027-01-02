"use client";

import {
  useDesignT,
  type WorkspaceComposerChip,
  type WorkspaceModelNotice,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import { deviceHasOwner, deviceName, devicePickable } from "../../lib/devices";
import { devicesQuery } from "../../lib/query/devices";
import { permissionPreviewQuery } from "../../lib/query/permissions";
import { usePermissionChoice } from "../conversation/PermissionPicker";
import { item } from "./DirectFrame";

export function useComputer(orgId: string) {
  const search = useSearchParams();
  const labels = useTranslations();
  // An incoming handoff explicitly needs a pick. Never default to last used.
  const [pick, setPick] = useState<string | null>(search.has("computer") ? null : "");
  const { devices, list } = usePersonalComputers(orgId);
  const selected = devices.find((d) => d.id === pick && devicePickable(d));
  const deviceId = selected?.id;
  const name = selected && deviceName(selected, labels("devices.personal"));
  const preview = useQuery({
    ...permissionPreviewQuery(orgId, deviceId ?? ""),
    enabled: !!deviceId,
  });
  const mode = usePermissionChoice({
    orgId,
    deviceId,
    project: undefined,
    deviceLabel: name,
    context: deviceId ? "new" : "existing",
    ownerDevice: !!deviceId,
    initial: "request-approval",
  });
  const chip = useDeviceChip(orgId, pick, setPick, name);
  let notice: WorkspaceModelNotice | undefined;
  if (pick === null) notice = { message: labels("direct.selectFirst") };
  else if (pick && (!selected || list.isError))
    notice = {
      message: labels("direct.unavailableComputer"),
      actionLabel: labels("common.retry"),
      onAction: () => void list.refetch(),
    };
  else if (deviceId && preview.isError)
    notice = {
      message: labels("direct.loadFailed"),
      actionLabel: labels("common.retry"),
      onAction: () => void preview.refetch(),
    };
  else if (deviceId && preview.isPending) notice = { message: labels("common.loading") };
  const extraNotice = search.has("references") ? { message: labels("direct.reattach") } : undefined;
  return {
    chip,
    deviceId,
    picker: deviceId ? mode.picker : undefined,
    selection: mode.selection,
    blocked: !!notice || (!!deviceId && !mode.selection),
    notice,
    extraNotice,
  };
}

function useDeviceChip(
  orgId: string,
  pick: string | null,
  setPick: (id: string) => void,
  name: string | undefined,
) {
  const labels = useTranslations();
  const router = useRouter();
  const t = useDesignT();
  const { devices, list } = usePersonalComputers(orgId);
  const none = t("ws.computer.none");
  const choose = labels("direct.chooseComputer");
  const menu = [item("none", none, () => setPick(""), pick === "")];
  for (const d of devices) {
    const label = deviceName(d, labels("devices.personal"));
    if (devicePickable(d)) menu.push(item(d.id, label, () => setPick(d.id), d.id === pick));
    else
      menu.push(
        item(d.id, t("ws.computer.offline").replace("{name}", label), () =>
          router.push(`/devices/${encodeURIComponent(d.id)}`),
        ),
      );
  }
  if (list.isError) menu.push(item("retry", labels("common.retry"), () => void list.refetch()));
  else if (!devices.length)
    menu.push({
      kind: "heading",
      id: "state",
      label: list.isPending ? labels("common.loading") : labels("direct.noComputers"),
    });
  menu.push(item("connect", t("ws.onboarding.computerTitle"), () => router.push("/devices")));
  const chip: WorkspaceComposerChip = {
    id: "where",
    icon: pick === "" ? "circle-dashed" : "laptop",
    label: name ?? (pick === "" ? none : choose),
    menuItems: menu,
  };
  return chip;
}
function usePersonalComputers(orgId: string) {
  const list = useQuery(devicesQuery(orgId));
  const devices =
    list.data?.items.filter((d) => d.ownerKind === "personal" && d.dialIn && deviceHasOwner(d)) ??
    [];
  return { devices, list };
}
