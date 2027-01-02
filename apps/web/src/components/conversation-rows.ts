"use client";

import type {
  AvatarValue,
  ConversationListActions,
  ConversationListItem,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import { useRouter } from "../i18n/navigation";
import { avatarValue } from "../lib/agents";
import { targetAvatar } from "../lib/conversation-targets";
import {
  archiveConversation,
  type ConversationGroup,
  type ConversationListRow,
  deleteConversation,
  type ExternalConversationView,
  type LocationDevice,
} from "../lib/conversations";
import { retryOnMountOf } from "../lib/query/client";
import { renameWithRow } from "../lib/query/conversation";
import { devicesQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { HOME_PATH } from "../lib/routes";
import { useDeviceName } from "./use-device-name";

/** Extracts the active conversation id from a `/chat/<id>` pathname. */
export function activeIdFrom(pathname: string): string | undefined {
  const m = /^\/chat\/([^/]+)/.exec(pathname);
  return m?.[1] === undefined ? undefined : decodeURIComponent(m[1]);
}

/** Preserve the target activity unless the owner response overrides this turn. */
export function displayActivity(row: ConversationListRow) {
  if (!row.localTurn) return row.activity;
  return row.localTurn.state === "waiting" ? ("waiting" as const) : null;
}

/** An agent as a conversation row draws it. */
export type RowAgent = { id: string; name: string; avatar: AvatarValue };

type Target = Pick<ExternalConversationView, "label" | "icon"> &
  Pick<LocationDevice, "deviceAvailable" | "deviceName">;

export function useTargetIdentity() {
  const nameOf = useDeviceName();
  const t = useTranslations("chat");
  return (target: Target) => ({
    name: `${target.label} · ${target.deviceAvailable ? nameOf({ name: target.deviceName }) : t("deviceDeleted")}`,
    avatar: targetAvatar(target.icon),
  });
}

/** Recent rows can outlive the first page of groups. Resolve missing device names
 * once per page. Icons always belong to the conversation, even after a plugin upgrade. */
export function useConversationRows(
  rows: ConversationListRow[],
  orgId: string,
  groups: ConversationGroup[] = [],
): ConversationListItem[] {
  const identity = useTargetIdentity();
  const t = useTranslations("chat");
  const devicesById = new Map(
    groups.flatMap(({ location }) =>
      location.kind === "unbound" ? [] : [[location.deviceId, location] as const],
    ),
  );
  const groupOf = (c: ConversationListRow) =>
    c.deviceId ? devicesById.get(c.deviceId) : undefined;
  const enabled = rows.some((c) => c.external && !groupOf(c));
  const devices = devicesQuery(orgId);
  const d = useQuery({ ...devices, enabled, retryOnMount: retryOnMountOf(devices.queryKey) }).data;
  function agentOf(c: ConversationListRow) {
    if (c.entry === "direct") return { name: t("directChat"), avatar: null };
    if (c.agent) return { name: c.agent.name, avatar: avatarValue(c.agent, orgId) };
    const ext = c.external;
    if (!ext) return { name: c.agentId ?? "", avatar: null };
    const target = groupOf(c);
    if (target) return identity({ ...target, label: ext.label, icon: ext.icon });
    const device = d?.items.find((item) => item.id === c.deviceId);
    return d
      ? identity({
          label: ext.label,
          deviceName: device?.name ?? null,
          deviceAvailable: !!device,
          icon: ext.icon,
        })
      : { name: ext.label, avatar: targetAvatar(ext.icon) };
  }
  return rows.map((c) => ({
    id: c.id,
    title: c.title,
    startedAt: new Date(c.createdAt),
    updatedAt: c.updatedAt,
    href: `/chat/${encodeURIComponent(c.id)}`,
    agent: agentOf(c),
    ...(c.directReadOnly && { canDelete: false }),
    activity: displayActivity(c),
  }));
}

/**
 * A row's actions (rename, archive, delete) for the by-time lists: each call invalidates every view
 * of my conversations (the sidebar's groups and the by-time pages share the prefix). Deleting the
 * open conversation goes to the new conversation (`/`). A failure is reported through `onError`;
 * rename and delete reject so their dialog stays open.
 */
export function useConversationRowActions(
  orgId: string,
  pathname: string,
  onError?: (e: unknown) => void,
): ConversationListActions {
  const qc = useQueryClient();
  const router = useRouter();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const report = useRef(onError);
  report.current = onError;
  const invalidates = () => [keys.org(orgId).conversationGroupsAll()];
  const rename = useAppMutation({
    fn: (v: { id: string; title: string }) => renameWithRow(qc, orgId, v.id, v.title),
    invalidates,
  });
  const archive = useAppMutation({
    fn: (v: { id: string; archived: boolean }) => archiveConversation(orgId, v.id, v.archived),
    invalidates: ({ id }) => [...invalidates(), keys.org(orgId).conversation(id).row()],
  });
  const remove = useAppMutation({
    fn: async (id: string) => {
      await deleteConversation(orgId, id);
      if (activeIdFrom(pathnameRef.current) === id) router.push(HOME_PATH);
    },
    invalidates,
  });
  const run = async (p: Promise<unknown>, rethrow: boolean) => {
    try {
      await p;
    } catch (e) {
      report.current?.(e);
      if (rethrow) throw e;
    }
  };
  return {
    onRename: (id, title) => run(rename.mutateAsync({ id, title }), true),
    onArchive: (id, archived) => run(archive.mutateAsync({ id, archived }), false),
    onDelete: (id) => run(remove.mutateAsync(id), true),
  };
}
