"use client";

import type { PickerProps } from "@capybara-hq/design";
import {
  useDesignT,
  type WorkspaceComposerProps,
  type WorkspaceModelNotice,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import type { Effort } from "../../lib/agents";
import type { Conversation, MessageInput, ModelRef } from "../../lib/conversations";
import type { PermissionSelection } from "../../lib/permissions";
import { type PermissionProfile, setConversationPermissions } from "../../lib/permissions";
import { modelsQuery } from "../../lib/query/conversation";
import { type DirectAvailability, directPreviewQuery, directQuery } from "../../lib/query/direct";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { permissionsQuery } from "../../lib/query/permissions";
import { useErrorMessage } from "../../lib/use-error-message";
import { PROFILE_KEY } from "../conversation/permission-picker/constants";
import { declaredEfforts } from "../conversation/useSelection";
import { item } from "./DirectFrame";

const same = (a: ModelRef, b?: ModelRef | null) =>
  a.provider === b?.provider && a.model === b.model;

function useDirectMode(orgId: string, row?: Conversation) {
  const t = useTranslations("chat.permission.profile");
  const preview = useQuery({ ...directPreviewQuery(orgId), enabled: !row });
  const current = useQuery({ ...permissionsQuery(orgId, row?.id ?? ""), enabled: !!row });
  const [choice, setChoice] = useState<PermissionProfile>();
  const write = useAppMutation({
    fn: async (profile: PermissionProfile) => {
      if (!row || !current.data) throw new Error("Permissions not loaded");
      return setConversationPermissions(orgId, row.id, {
        profile,
        expectedRevision: current.data.revision,
      });
    },
    invalidates: () => (row ? [keys.org(orgId).conversation(row.id).permissions()] : []),
    onError: () => void current.refetch(),
  });
  const source = row ? current : preview;
  const allowed = source.data?.allowedProfiles ?? [];
  const profile = row ? current.data?.profile : (choice ?? "request-approval");
  const { error, variables, reset } = write;
  useEffect(() => {
    if (error?.status === 409 && variables === profile && !current.isFetching && current.isSuccess)
      reset();
  }, [error, variables, profile, current.isFetching, current.isSuccess, reset]);
  const copy = useDesignT();
  let modeLabel = profile ? t(PROFILE_KEY[profile]) : t("requestApproval");
  if (profile === "approve-for-me") modeLabel = copy("ws.composer.mode.auto");
  if (profile === "request-approval") modeLabel = copy("ws.composer.mode.ask");
  const modeMenu = allowed.map((p) =>
    item(
      p,
      t(PROFILE_KEY[p]),
      () => {
        if (p === profile || write.isPending) return;
        if (row) write.mutate(p);
        else setChoice(p);
      },
      p === profile,
    ),
  );
  return {
    profile,
    modeMenu,
    modeLabel,
    source,
    write,
    stale: profile !== undefined && !allowed.includes(profile),
  };
}

function useDirectModel(orgId: string, defaultModel: ModelRef | null, row?: Conversation) {
  const t = useTranslations();
  const models = useQuery(modelsQuery(orgId));
  const [choice, setChoice] = useState<{ model: ModelRef; effort?: Effort }>();
  const selected = choice?.model ?? row?.selection?.model ?? defaultModel;
  const choices = (models.data?.providers ?? []).flatMap((p) =>
    p.models
      .filter((m) => !m.disabled && (!m.kind || m.kind === "chat"))
      .map((info) => ({ info, ref: { provider: p.provider, model: info.id } })),
  );
  const found = choices.find((m) => same(m.ref, selected));
  const efforts = declaredEfforts(found?.info);
  const stored = row?.selection;
  const current =
    choice?.effort ?? (stored?.model && same(stored.model, selected) ? stored.effort : undefined);
  const effort = efforts.find((e) => e === current);
  const copy = useDesignT();
  let effortLabel = effort ? t(`chat.effort.${effort}`) : undefined;
  if (effort === "low" || effort === "medium" || effort === "high")
    effortLabel = copy(`ws.composer.effort.${effort}`);
  const model: WorkspaceComposerProps["model"] = {
    label: found?.info.displayName || found?.ref.model || t("direct.model"),
    effort: effortLabel,
    menuItems: choices.map(({ info, ref }) =>
      item(
        JSON.stringify(ref),
        info.displayName || info.id,
        () => {
          if (!same(ref, selected)) setChoice({ model: ref });
        },
        same(ref, selected),
      ),
    ),
    effortChoices: efforts.map((e) => ({
      id: e,
      label: t(`chat.effort.${e}`),
      active: e === effort,
      onSelect: () => {
        if (found) setChoice({ model: found.ref, effort: e });
      },
    })),
  };
  const pick: Pick<MessageInput, "model" | "effort"> = {};
  if (found && (!row || !same(found.ref, row.selection?.model))) pick.model = found.ref;
  if (effort && (!row || effort !== row.selection?.effort || pick.model)) pick.effort = effort;
  // A receipt only consumes the selection that accompanied that message.
  function sent() {
    setChoice((current) => (current === choice ? undefined : current));
  }
  return { models, model, found, pick, sent };
}

type Placement = {
  deviceId?: string | undefined;
  blocked?: boolean;
  picker?: PickerProps | undefined;
  selection?: PermissionSelection | null;
};
function deviceMode(picker: PickerProps) {
  return {
    modeLabel: picker.value,
    modeMenu: picker.locked
      ? []
      : picker.groups.flatMap((g) =>
          g.items
            .filter((i) => !i.disabled)
            .map((i) => item(i.id, i.label, () => picker.onPick(i.id), i.checked)),
        ),
  };
}

function useConnectorMenu(state: DirectAvailability | undefined) {
  const labels = useTranslations();
  const router = useRouter();
  const connectors =
    state?.connectors.filter(
      (c) => c.state === "ready" && c.credential !== "missing" && (c.toolCount > 0 || c.resources),
    ) ?? [];
  const locale = useLocale();
  const extras: WorkspaceComposerProps["extras"] = [];
  if (connectors.length)
    extras.push({
      id: "connectors",
      icon: "connector",
      label:
        connectors.map((c) => c.name).join(locale === "zh" ? "、" : ", ") ||
        labels("direct.connectors"),
      menuItems: connectors.map((c) =>
        item(c.id, c.name, () => router.push(`/connectors/${encodeURIComponent(c.id)}`)),
      ),
    });
  return extras;
}

export function useDirectOptions(orgId: string, row?: Conversation, placement: Placement = {}) {
  const t = useDesignT();
  const labels = useTranslations();
  const router = useRouter();
  const explain = useErrorMessage();
  const direct = useQuery({
    ...directQuery(orgId),
    refetchOnReconnect: "always",
    refetchOnWindowFocus: "always",
  });
  const state = direct.data;
  const mode = useDirectMode(orgId, row);
  const { model, models, found, pick, sent } = useDirectModel(orgId, state?.model ?? null, row);
  const queries = [direct, models, mode.source];
  const loading = queries.some((q) => q.isPending);
  const failed = queries.some((q) => q.isError) || state?.reason === "list_failed";
  const reload = () => {
    mode.write.reset();
    for (const q of queries) void q.refetch();
  };
  const retry = { actionLabel: labels("common.retry"), onAction: reload };
  let notice: WorkspaceModelNotice | undefined;
  if (failed) notice = { message: labels("direct.loadFailed"), ...retry };
  else if (loading) notice = { message: labels("common.loading") };
  else if (!state?.enabled) notice = { message: labels("direct.disabled"), ...retry };
  else if (!state.available) {
    const href = state.repair;
    if (href === "/admin/capabilities/models" || href === "/capabilities/models")
      notice = {
        message: t("ws.noModel.admin"),
        actionLabel: t("ws.noModel.adminAction"),
        onAction: () => router.push(href),
      };
    else if (state.reason === "no_owner") notice = { message: labels("direct.noOwner") };
    else
      notice = {
        message:
          href === "contact_org_admin"
            ? labels("direct.contactOrg")
            : labels("direct.contactPlatform"),
      };
  } else if (!found || mode.stale) notice = { message: labels("direct.changed"), ...retry };
  else if (mode.write.error) notice = { message: explain(mode.write.error), ...retry };
  const extras = useConnectorMenu(state);
  return {
    notice,
    providers: models.data?.providers,
    deviceId: placement.deviceId,
    permission: placement.deviceId ? placement.selection : { profile: mode.profile },
    pick,
    sent,
    blocked: !!placement.blocked || !!notice || !mode.profile || mode.write.isPending,
    controls: {
      modeLabel: mode.modeLabel,
      modeMenu: mode.modeMenu,
      ...(placement.picker && deviceMode(placement.picker)),
      model,
      noModel: !state?.model || !model?.menuItems?.length,
    },
    extras,
  };
}
