"use client";

import {
  useDesignT,
  type WorkspaceComposerProps,
  type WorkspaceModelNotice,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter } from "../../i18n/navigation";
import type { Effort } from "../../lib/agents";
import type { Conversation, MessageInput, ModelRef } from "../../lib/conversations";
import { type PermissionProfile, setConversationPermissions } from "../../lib/permissions";
import { modelsQuery } from "../../lib/query/conversation";
import { directPreviewQuery, directQuery } from "../../lib/query/direct";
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
  const modeLabel = profile ? t(PROFILE_KEY[profile]) : t("requestApproval");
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
  const current = choice ? choice.effort : row?.selection?.effort;
  const effort = efforts.find((e) => e === current);
  const model: WorkspaceComposerProps["model"] = {
    label: found?.info.displayName || found?.ref.model || t("direct.model"),
    effort: effort ? t(`chat.effort.${effort}`) : undefined,
    menuItems: choices.map(({ info, ref }) =>
      item(
        JSON.stringify(ref),
        info.displayName || info.id,
        () => setChoice({ model: ref }),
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
  return { models, model, found, pick };
}

export function useDirectOptions(orgId: string, row?: Conversation) {
  const t = useDesignT();
  const labels = useTranslations();
  const router = useRouter();
  const explain = useErrorMessage();
  const direct = useQuery(directQuery(orgId));
  const state = direct.data;
  const mode = useDirectMode(orgId, row);
  const { model, models, found, pick } = useDirectModel(orgId, state?.model ?? null, row);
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
  else if (!state?.available) notice = { message: t("ws.noModel.admin"), ...retry };
  else if (!found || mode.stale) notice = { message: labels("direct.changed"), ...retry };
  else if (mode.write.error) notice = { message: explain(mode.write.error), ...retry };
  const connectors =
    state?.connectors.filter(
      (c) => c.state === "ready" && c.credential !== "missing" && c.toolCount > 0,
    ) ?? [];
  const extras: WorkspaceComposerProps["extras"] = [];
  if (connectors.length)
    extras.push({
      id: "connectors",
      label: labels("direct.connectors"),
      menuItems: connectors.map((c) => item(c.id, c.name, () => router.push("/connectors"))),
    });
  return {
    notice,
    providers: models.data?.providers,
    profile: mode.profile,
    pick,
    blocked: !!notice || !mode.profile || mode.write.isPending,
    controls: {
      modeLabel: mode.modeLabel,
      modeMenu: mode.modeMenu,
      model,
      noModel: !state?.model || !model?.menuItems?.length,
    },
    extras,
  };
}
