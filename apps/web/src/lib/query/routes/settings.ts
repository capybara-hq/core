import type { Agent } from "../../agents";
import { AUDIT_BLANK } from "../../audit-filters";
import {
  AUTOMATIONS_VIEW_COOKIE,
  automationsUrlOf,
  dayIn,
  rangeBounds,
} from "../../automation-calendar";
import { canReadOrgSurface } from "../../capability-routes";
import type { OrgExtension } from "../../extensions";
import { INVITES_PREFIX, MEMBER_BLANK } from "../../members";
import { parseMembersTab } from "../../org-capability-tabs";
import { NO_FILTERS, pagedArgsOf, pagedUrlOf } from "../../paged-url";
import { parseTimeZone, TIME_ZONE_COOKIE } from "../../time";
import { preferencesQuery } from "../account";
import { agentsQuery } from "../agents";
import {
  acceptanceRulesQuery,
  automationCalendarQuery,
  automationGrantsQuery,
  automationQuery,
  automationRunsQuery,
  automationsPageQuery,
  automationsQuery,
  automationTargetsQuery,
  chatTargetsQuery,
  grantableToolsQuery,
} from "../automations";
import { orgDirectories } from "../capability-org";
import { orgExtensionsQuery } from "../channels";
import { orgComponentsQuery } from "../components";
import { contributionsQuery, modelsQuery } from "../conversation";
import { devicesQuery } from "../devices";
import { directoryStateQuery } from "../directory";
import { membersPageQuery, membersQuery } from "../members";
import {
  invitationsQuery,
  orgAuditActorsQuery,
  orgAuditQuery,
  orgNetworkAllowancesQuery,
  orgSecurityQuery,
  orgSettingsQuery,
  serviceTokensQuery,
} from "../settings";
import { orgSharesQuery } from "../shares";
import { extensionPagesQuery } from "../shell";
import { orgThemesQuery, platformThemeQuery } from "../themes";
import { uiArrangementQuery } from "../ui";
import { atLeast, q, type RouteHandlers } from "./types";

export const settingsRoutes = {
  members: {
    // Directory sync state and invitations both require org management access.
    queries: ({ orgId, me, search }) => {
      if (parseMembersTab(search.get("tab")) === "directory") {
        return canReadOrgSurface(me, orgId, "admin") ? [q(orgExtensionsQuery(orgId))] : [];
      }
      if (!canReadOrgSurface(me, orgId, "member")) return [];
      const out = [q(membersPageQuery(orgId, pagedArgsOf(pagedUrlOf(search, MEMBER_BLANK))))];
      if (atLeast(me, "admin")) {
        out.push(
          q(invitationsQuery(orgId, pagedArgsOf(pagedUrlOf(search, NO_FILTERS, INVITES_PREFIX)))),
        );
      }
      return out;
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's then step.
    then: async ({ orgId, me, search }, qc) => {
      if (
        parseMembersTab(search.get("tab")) !== "directory" ||
        !canReadOrgSurface(me, orgId, "admin")
      )
        return;
      const extensions = qc.getQueryData<{ extensions: OrgExtension[] }>(
        orgExtensionsQuery(orgId).queryKey,
      );
      await Promise.all(
        orgDirectories(extensions?.extensions ?? []).map(({ plugin }) =>
          qc.prefetchQuery({ ...directoryStateQuery(orgId, plugin), retry: false }),
        ),
      );
    },
  },
  organization: {
    queries: ({ orgId, me }) => {
      if (orgId === null || !atLeast(me, "member")) return [];
      const out = [q(orgSettingsQuery(orgId))];
      if (atLeast(me, "admin")) {
        out.push(q(contributionsQuery(orgId)), q(orgNetworkAllowancesQuery(orgId)));
      }
      return out;
    },
  },
  automations: {
    // Members up (guests get no access): my tasks (the list view: the address's page; the calendar:
    // every task's status and next run), the agents that name them, the org's settings
    // (turned off; sections) and my acceptance rules (the head's Acceptance rules action and its
    // sheet). The calendar view (the address, else the remembered view) also needs the range it
    // shows, keyed by the viewer's zone: only when the server knows it (the `cb-tz` cookie), else
    // the view reads it on mount (calendar spec §9).
    queries: ({ orgId, me, search, cookie, now }) => {
      if (orgId === null || !atLeast(me, "member")) return [];
      const url = automationsUrlOf(search, cookie(AUTOMATIONS_VIEW_COOKIE));
      const base = [
        url.view === "list"
          ? q(automationsPageQuery(orgId, "mine", pagedArgsOf(pagedUrlOf(search, NO_FILTERS))))
          : q(automationsQuery(orgId)),
        q(agentsQuery(orgId)),
        q(orgSettingsQuery(orgId)),
        q(acceptanceRulesQuery(orgId)),
      ];
      const timeZone = parseTimeZone(cookie(TIME_ZONE_COOKIE));
      if (url.view !== "calendar" || timeZone === undefined) return base;
      const all = url.scope === "all" && atLeast(me, "admin");
      const date = url.date ?? dayIn(now, timeZone);
      return [
        ...base,
        q(
          automationCalendarQuery(orgId, {
            ...rangeBounds(url.range, date, timeZone),
            timeZone,
            all,
          }),
        ),
        ...(all ? [q(automationsQuery(orgId, "all")), q(membersQuery(orgId))] : []),
      ];
    },
  },
  automationNew: {
    // Members up: the agents to pick, the models, my chats (the chat picker), the org's settings
    // (turned off, the shortest interval) and my preferences (the zone the task takes, which the
    // end date is read in); then the first agent's grantable tools.
    queries: ({ orgId, me }) =>
      orgId === null || me === null || !atLeast(me, "member")
        ? []
        : [
            q(agentsQuery(orgId)),
            q(modelsQuery(orgId)),
            q(chatTargetsQuery(orgId)),
            q(devicesQuery(orgId)),
            q(orgSettingsQuery(orgId)),
            q(preferencesQuery(me.account.id)),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me }, qc) => {
      if (orgId === null || !atLeast(me, "member")) return;
      const first = qc.getQueryData<{ agents: Agent[] }>(agentsQuery(orgId).queryKey)?.agents[0];
      if (first === undefined) return;
      await qc.prefetchQuery({ ...grantableToolsQuery(orgId, first.id), retry: false });
    },
  },
  automationDetail: {
    // Members up: the task (an org admin may open another member's, read-only), its runs and
    // approved tools, the agents, the models and the members (the creator's name; sections).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [
            q(automationQuery(orgId, params.id)),
            q(automationRunsQuery(orgId, params.id)),
            q(automationGrantsQuery(orgId, params.id)),
            q(agentsQuery(orgId)),
            q(modelsQuery(orgId)),
            q(membersQuery(orgId)),
            q(orgSettingsQuery(orgId)),
          ],
    // Mine: the agent's grantable tools, my chats, and for a conversation task the target
    // picker's conversations (my conversations with the task's agent).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member") || me === null) {
        return;
      }
      const task = qc.getQueryData<{
        task: { agentId: string; mode: string; accountId: string };
      }>(automationQuery(orgId, params.id).queryKey)?.task;
      if (task === undefined || task.accountId !== me.account.id) return;
      await Promise.all(
        [
          q(grantableToolsQuery(orgId, task.agentId)),
          q(devicesQuery(orgId)),
          q(chatTargetsQuery(orgId)),
          ...(task.mode === "conversation" ? [q(automationTargetsQuery(orgId, task.agentId))] : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  appearance: {
    // Members read it: the org's themes and setting, the theme components with their switches,
    // the arrangement of extension UI (replacements, placement).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(orgThemesQuery(orgId)),
            q(orgComponentsQuery(orgId, { kind: "theme" })),
            // swatches for the "follow platform" option
            q(platformThemeQuery()),
            q(uiArrangementQuery(orgId)),
          ],
  },
  navigation: {
    // Org admins: the settings (the saved placements) and the org's plugin pages.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(orgSettingsQuery(orgId)), q(extensionPagesQuery(orgId))],
  },
  automationsSettings: {
    // Org admins (automations.manage): the settings, the address's page of every task of the org
    // (`?page=&size=`), and the agents and members that name them (sections).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [
            q(orgSettingsQuery(orgId)),
            q(automationsPageQuery(orgId, "all", pagedArgsOf(pagedUrlOf(search, NO_FILTERS)))),
            q(agentsQuery(orgId)),
            q(membersQuery(orgId)),
          ],
  },
  security: {
    // Org admins: the settings with the address's page of the tool policies (`?page=&size=`).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(orgSecurityQuery(orgId, pagedArgsOf(pagedUrlOf(search, NO_FILTERS))))],
  },
  sandbox: {
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member") ? [] : [q(orgSettingsQuery(orgId))],
  },
  audit: {
    // Org admins (org.update): the address's page of the org's audit log under its filters, and
    // the log's actors (the Actor filter's options).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [
            q(orgAuditQuery(orgId, pagedArgsOf(pagedUrlOf(search, AUDIT_BLANK)))),
            q(orgAuditActorsQuery(orgId)),
          ],
  },
  shares: {
    // Org admins: every share of the org.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(orgSharesQuery(orgId, "all"))],
  },
  tokens: {
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(serviceTokensQuery(orgId))],
  },
} satisfies Record<string, RouteHandlers>;
