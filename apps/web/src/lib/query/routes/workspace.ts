import type { QueryClient } from "@tanstack/react-query";
import { setupReady } from "../../agents";
import { canReadOrgSurface } from "../../capability-routes";
import type { ChannelConnection } from "../../channels";
import { type ConnectorSummary, canManageConnectors, personalConnectors } from "../../connectors";
import type { Conversation, LocationRef } from "../../conversations";
import { type Device, deviceHasOwner } from "../../devices";
import { labelLocale } from "../../extension-label";
import { filesUrlOf, libraryFilterOf } from "../../files-url";
import type { InboxItem } from "../../inbox";
import { libraryDraftFileIds } from "../../routes";
import { agentsQuery } from "../agents";
import { automationQuery, conversationAutomationsQuery } from "../automations";
import { orgCatalogItemQuery } from "../catalog";
import { channelQuery, channelSchemaQuery, channelsQuery, orgExtensionsQuery } from "../channels";
import { orgComponentsQuery } from "../components";
import {
  attachmentLimitsQuery,
  connectorKindsQuery,
  connectorQuery,
  connectorsQuery,
  contributionsQuery,
  conversationDeviceQuery,
  conversationFollowUps,
  conversationQuery,
  type EventWindow,
  eventsQuery,
  filesQuery,
  modelsQuery,
  queueQuery,
} from "../conversation";
import {
  devicePrivateHostsQuery,
  deviceProjectsQuery,
  deviceQuery,
  devicesQuery,
} from "../devices";
import { draftReference, prefetchDraftDevice } from "../draft-location";
import { inboxQuery, skillChangeQuery } from "../inbox";
import { libraryFileQuery, libraryFilesQuery, libraryUsageQuery } from "../library";
import { restartBinding, restartStatusQuery } from "../local-restart";
import {
  activeGrant,
  delegationsQuery,
  type Grant,
  hostDecisionsQuery,
  type Machine,
  machineQuery,
} from "../owner";
import { orgSettingsQuery } from "../settings";
import { memberGuideQuery, setupGuideQuery } from "../setup";
import { setupCheckStatesQuery } from "../setup-checks";
import { conversationGroupsQuery, conversationListQuery, readinessQuery } from "../shell";
import { conversationTargetsQuery } from "../targets";
import { atLeast, q, type RouteEntry, type RouteHandlers } from "./types";

// The sidebar's groups name the agent most recently talked to (the shell reads them too).
const newConversationQueries: RouteEntry["queries"] = ({ orgId }) =>
  orgId === null ? [] : [q(conversationGroupsQuery(orgId))];

// The composer reads wait for the shell's readiness and are made only for a ready org.
async function prefetchNewConversation(
  qc: QueryClient,
  orgId: string | null,
  fileIds: readonly string[],
  ref: LocationRef | null = null,
): Promise<void> {
  if (orgId === null) return;
  const readiness = await qc.fetchQuery({ ...readinessQuery(orgId), retry: false });
  if (!setupReady(readiness)) return;
  await Promise.all(
    [
      q(agentsQuery(orgId)),
      q(modelsQuery(orgId)),
      q(attachmentLimitsQuery(orgId)),
      q(devicesQuery(orgId)),
      q(conversationTargetsQuery(orgId)),
      ...fileIds.map((id) => q(libraryFileQuery(orgId, id))),
    ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
  );
  await prefetchDraftDevice(qc, orgId, ref);
}

/** Prefetches each personal connector's details and member setup guide from the cached list. */
export async function prefetchPersonalConnectors(
  qc: QueryClient,
  orgId: string | null,
  locale: string,
): Promise<void> {
  if (orgId === null) return;
  const list = qc.getQueryData<{ connectors: ConnectorSummary[] }>(connectorsQuery(orgId).queryKey);
  if (list === undefined) return;
  const personal = personalConnectors(list.connectors);
  await Promise.all([
    ...personal.map((a) => qc.prefetchQuery({ ...connectorQuery(orgId, a.id), retry: false })),
    // and their templates' member guides (whether "How to connect" shows)
    ...personal
      .filter((a) => a.setupGuide)
      .map((a) =>
        qc.prefetchQuery({
          ...memberGuideQuery(orgId, a, labelLocale(locale)),
          retry: false,
        }),
      ),
  ]);
}

function needsDeviceServiceLabels(
  qc: QueryClient,
  hosts: ReturnType<typeof hostDecisionsQuery>,
  machine: Machine | undefined,
  grantsKey: readonly unknown[],
): boolean {
  if (hosts.enabled && qc.getQueryData<{ pending: unknown[] }>(hosts.queryKey)?.pending.length) {
    return true;
  }
  if (machine?.consents.some((c) => c.kind === "service" && !c.revokedAt)) {
    return true;
  }
  const delegations = qc.getQueryData<{ delegations: Grant[] }>(grantsKey)?.delegations;
  return delegations?.some((g) => activeGrant(g) && g.scope.services.length > 0) === true;
}

export const workspaceRoutes = {
  channels: {
    // Members up (workspace nav spec §4.1); the agents name the connections' agents and the org
    // settings say whether members may connect channels (sections).
    queries: ({ orgId, me }) =>
      !canReadOrgSurface(me, orgId, "member")
        ? []
        : [q(channelsQuery(orgId)), q(agentsQuery(orgId)), q(orgSettingsQuery(orgId))],
  },
  channelDetail: {
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [q(channelQuery(orgId, params.id)), q(agentsQuery(orgId))],
    // The connection's plugin names its schema.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined) return;
      const channel = qc.getQueryData<ChannelConnection>(channelQuery(orgId, id).queryKey);
      if (channel === undefined) return;
      await qc.prefetchQuery({ ...channelSchemaQuery(orgId, channel.plugin), retry: false });
    },
  },
  channelNew: {
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [q(orgExtensionsQuery(orgId)), q(agentsQuery(orgId))],
  },
  home: {
    queries: newConversationQueries,
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId, search }, qc) =>
      prefetchNewConversation(
        qc,
        orgId,
        libraryDraftFileIds(search.getAll("files")),
        draftReference(search.get("locationKey"), search.get("conversationId")),
      ),
  },
  onboardingStep: {
    queries: newConversationQueries,
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId }, qc) => prefetchNewConversation(qc, orgId, []),
  },
  chat: {
    queries: ({ orgId, params, me }) => {
      const id = params.conversationId;
      if (orgId === null || id === undefined) return [];
      return [
        // members up: my tasks posting into it (the properties panel's Automations section)
        ...(atLeast(me, "member") ? [q(conversationAutomationsQuery(orgId, id))] : []),
        q(conversationQuery(orgId, id)),
        q(eventsQuery(orgId, id)),
        q(agentsQuery(orgId)),
        q(modelsQuery(orgId)),
        q(queueQuery(orgId, id)),
        q(contributionsQuery(orgId)),
        q(filesQuery(orgId, id)),
        q(conversationDeviceQuery(orgId, id)),
        q(connectorsQuery(orgId)),
        q(attachmentLimitsQuery(orgId)),
      ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.conversationId;
      if (orgId === null || id === undefined) return;
      const events = qc.getQueryData<EventWindow>(eventsQuery(orgId, id).queryKey)?.events;
      const row = qc.getQueryData<Conversation>(conversationQuery(orgId, id).queryKey);
      if (events === undefined || row === undefined) return;
      await Promise.all(
        [
          ...conversationFollowUps(orgId, id, events, row, me?.account.id),
          // the task that started it, named above the thread
          ...(row.automationId != null && atLeast(me, "member")
            ? [q(automationQuery(orgId, row.automationId))]
            : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  connectors: {
    // Guests read the list too; members up also the connector templates offered to the org (a
    // section: the cards of the ones without a connector here, with the admins' switches)
    queries: ({ orgId, me }) => {
      if (orgId === null) return [];
      const out = [q(connectorsQuery(orgId))];
      if (atLeast(me, "member")) {
        out.push(q(orgComponentsQuery(orgId, { kind: "connector_template" })));
      }
      return out;
    },
    // The personal connectors' cards show the viewer's own connection: their details
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId, locale }, qc) => prefetchPersonalConnectors(qc, orgId, locale),
  },
  connectorDetail: {
    queries: ({ orgId, params }) =>
      orgId === null || params.connectorId === undefined
        ? []
        : [q(connectorQuery(orgId, params.connectorId))],
    // Those who manage connectors: the drift notice names the plugin (its catalog item), and
    // `?tab=guide` opens on the template's admin guide for this connector.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params, search, locale }, qc) => {
      const id = params.connectorId;
      if (orgId === null || id === undefined || me === null || !canManageConnectors(me)) return;
      const app = qc.getQueryData<ConnectorSummary>(connectorQuery(orgId, id).queryKey);
      const guide = app?.setupGuide;
      if (!guide) return;
      const onGuide = search.get("tab") === "guide";
      await Promise.all([
        ...(onGuide || app.guideDrift
          ? [qc.prefetchQuery({ ...orgCatalogItemQuery(orgId, guide.itemId), retry: false })]
          : []),
        ...(onGuide
          ? [
              qc.prefetchQuery({
                ...setupGuideQuery(orgId, guide, {
                  connectorId: id,
                  audience: "admin",
                  locale: labelLocale(locale),
                }),
                retry: false,
              }),
              // and its checks' cached states (the live rows; reading them runs nothing)
              qc.prefetchQuery({
                ...setupCheckStatesQuery(orgId, guide, { connectorId: id, audience: "admin" }),
                retry: false,
              }),
            ]
          : []),
      ]);
    },
  },
  conversations: {
    // My conversations by time (the first page with its total) and the
    // sidebar's groups, whose agents name the rows and the chips (the layout prefetches them too).
    queries: ({ orgId }) =>
      orgId === null ? [] : [q(conversationListQuery(orgId)), q(conversationGroupsQuery(orgId))],
  },
  devices: {
    queries: ({ orgId }) => (orgId === null ? [] : [q(devicesQuery(orgId))]),
  },
  deviceDetail: {
    queries: ({ orgId, params }) =>
      orgId === null || params.id === undefined
        ? []
        : // the projects are read from the database only; their suggestions ask the device and
          // wait for the add form
          [q(deviceQuery(orgId, params.id)), q(deviceProjectsQuery(orgId, params.id))],
    // a device with an owner shows its remembered private hosts on the overview
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's dependent prefetch step
    then: async ({ orgId, params, me }, qc) => {
      if (orgId === null || params.id === undefined) return;
      const read = qc.getQueryData<{ device: Device }>(deviceQuery(orgId, params.id).queryKey);
      if (!read) return;
      const id = params.id;
      const owner = deviceHasOwner(read.device);
      const machine = machineQuery(orgId, id);
      const grants = delegationsQuery(orgId, id);
      await Promise.all([
        qc.prefetchQuery({ ...machine, retry: false }),
        ...(owner
          ? [
              qc.prefetchQuery({ ...q(devicePrivateHostsQuery(orgId, id)), retry: false }),
              qc.prefetchQuery({ ...grants, retry: false }),
            ]
          : []),
      ]);
      if (!owner) return;
      const state = qc.getQueryState<Machine>(machine.queryKey);
      const m = state?.status === "success" ? state.data : undefined;
      const hosts = hostDecisionsQuery(orgId, id, m);
      const binding = restartBinding(read.device, m);
      await Promise.all([
        hosts.enabled && qc.prefetchQuery({ ...hosts, retry: false }),
        binding &&
          me?.via === "session" &&
          me.currentOrgId === orgId &&
          qc.prefetchQuery({
            ...restartStatusQuery(orgId, id, me.account.id, binding),
            retry: false,
          }),
      ]);
      // OwnerSections and GrantSummary resolve service labels on the first paint.
      if (needsDeviceServiceLabels(qc, hosts, m, grants.queryKey)) {
        await qc.prefetchQuery({ ...orgExtensionsQuery(orgId), retry: false });
      }
    },
  },
  connectorInstall: {
    // Org admins: the connector kinds the wizard offers; `?template=<item id>` installs a catalog
    // template instead: its item and the org's extensions (the wizard's extension step).
    queries: ({ orgId, me, search }) => {
      const itemId = search.get("template") ?? "";
      if (orgId === null || !atLeast(me, "admin")) return [];
      return itemId === ""
        ? [q(connectorKindsQuery(orgId))]
        : [
            q(orgCatalogItemQuery(orgId, itemId)),
            q(orgExtensionsQuery(orgId)),
            q(orgComponentsQuery(orgId, { itemId })),
          ];
    },
  },
  files: {
    // Members up (guests have no library): the list for the address's filters, the usage and the
    // agents (the agent filter, the rows' agent names). The open file is the hash, which the
    // server never sees: its details are read after mount.
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(libraryFilesQuery(orgId, libraryFilterOf(filesUrlOf(search)))),
            q(libraryUsageQuery(orgId)),
            q(agentsQuery(orgId)),
          ],
  },
  inbox: {
    queries: ({ orgId }) => (orgId === null ? [] : [q(inboxQuery(orgId))]),
    // The first item is selected at once: its skill change's detail when it is one.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId }, qc) => {
      if (orgId === null) return;
      const first = qc.getQueryData<{ items: InboxItem[] }>(inboxQuery(orgId).queryKey)?.items[0];
      if (first?.type !== "skill_change") return;
      await qc.prefetchQuery({ ...skillChangeQuery(orgId, first.skillChange.id), retry: false });
    },
  },
} satisfies Record<string, RouteHandlers>;
