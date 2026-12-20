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
import {
  archiveConversation,
  type ConversationGroup,
  type ConversationListRow,
  deleteConversation,
} from "../lib/conversations";
import { retryOnMountOf } from "../lib/query/client";
import { renameWithRow } from "../lib/query/conversation";
import { devicesQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { conversationTargetsQuery } from "../lib/query/targets";
import { HOME_PATH } from "../lib/routes";
import { activeIdFrom } from "./shell/conversations";
import { useDeviceName } from "./use-device-name";

/** An agent as a conversation row draws it. */
export type RowAgent = { id: string; name: string; avatar: AvatarValue };

type Target = NonNullable<ConversationGroup["target"]>;

export function useTargetIdentity() {
  const nameOf = useDeviceName();
  const t = useTranslations("chat");
  return (target: Pick<Target, "label" | "deviceName" | "deviceAvailable" | "icon">) => ({
    name: `${target.label} · ${target.deviceAvailable ? nameOf({ name: target.deviceName }) : t("deviceDeleted")}`,
    avatar: target.icon ? { kind: "image" as const, src: target.icon } : null,
  });
}

/** Recent rows can outlive the first page of groups. Resolve missing identities from
 * the same device and target lists as the picker, once per page rather than per row. */
export function useConversationRows(
  rows: ConversationListRow[],
  orgId: string,
  groups: ConversationGroup[] = [],
): ConversationListItem[] {
  const identity = useTargetIdentity();
  const groupOf = (c: ConversationListRow) =>
    groups.find(
      (g) =>
        g.target &&
        g.target.extension === c.external?.extension &&
        g.target.targetKey === c.external.targetKey &&
        g.target.deviceId === c.deviceId,
    )?.target;
  const enabled = rows.some((c) => c.external && !groupOf(c));
  const devices = devicesQuery(orgId);
  const targets = conversationTargetsQuery(orgId);
  const d = useQuery({ ...devices, enabled, retryOnMount: retryOnMountOf(devices.queryKey) }).data;
  const t = useQuery({ ...targets, enabled, retryOnMount: retryOnMountOf(targets.queryKey) }).data;
  function agentOf(c: ConversationListRow) {
    if (c.agent) return { name: c.agent.name, avatar: avatarValue(c.agent, orgId) };
    const ext = c.external;
    if (!ext) return { name: c.agentId ?? "", avatar: null };
    const target = groupOf(c);
    if (target) return identity(target);
    const device = d?.items.find((item) => item.id === c.deviceId);
    const icon = t?.targets.find(
      (item) => item.extension === ext.extension && item.target.key === ext.targetKey,
    )?.target.icon;
    return d
      ? identity({
          label: ext.label,
          deviceName: device?.name ?? null,
          deviceAvailable: !!device,
          icon: icon ?? null,
        })
      : { name: ext.label, avatar: null };
  }
  return rows.map((c) => ({
    id: c.id,
    title: c.title,
    startedAt: new Date(c.createdAt),
    updatedAt: c.updatedAt,
    href: `/chat/${encodeURIComponent(c.id)}`,
    agent: agentOf(c),
    activity: c.activity,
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
    invalidates,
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
