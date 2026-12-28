import { identitiesQuery, preferencesQuery, toolGrantsQuery } from "../account";
import { authSourcesQuery } from "../auth";
import { connectorsQuery } from "../conversation";
import { pushPreferencesQuery, pushRegistrationsQuery } from "../push";
import { orgSettingsQuery } from "../settings";
import { orgSharesQuery } from "../shares";
import { orgThemesQuery, platformThemeQuery } from "../themes";
import { atLeast, q, type RouteHandlers } from "./types";
import { prefetchPersonalConnectors } from "./workspace";

export const accountRoutes = {
  connections: {
    queries: ({ orgId }) => (orgId === null ? [] : [q(connectorsQuery(orgId))]),
    // The list names the personal connectors: their details (this person's credential status).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId, locale }, qc) => prefetchPersonalConnectors(qc, orgId, locale),
  },
  grants: {
    queries: ({ orgId }) => (orgId === null ? [] : [q(toolGrantsQuery(orgId))]),
  },
  identities: {
    // No org needed: my identities with their capabilities and the methods I can link.
    queries: ({ me }) => (me === null ? [] : [q(identitiesQuery(me.account.id))]),
  },
  notifications: {
    // No org needed: my registrations and the four switches.
    queries: ({ me }) =>
      me === null
        ? []
        : [q(pushRegistrationsQuery(me.account.id)), q(pushPreferencesQuery(me.account.id))],
  },
  shares: {
    // Every role, guests too (sharing needs `agents.use`, which guests hold): the person's own
    // shares; the nav offers the page to everyone.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "guest") ? [] : [q(orgSharesQuery(orgId, "mine"))],
  },
  profile: {
    // No org needed: me (the shell's), and the sign-in sources that name an SSO avatar's origin.
    queries: ({ me }) => (me === null ? [] : [q(authSourcesQuery())]),
  },
  preferences: {
    // No org needed: my preferences; with an org, its themes (appearance: the cards or the lock)
    // and, for a member, its settings (the idle compaction switch reads the org's own).
    queries: ({ me, orgId }) => {
      if (me === null) return [];
      const out = [q(preferencesQuery(me.account.id))];
      if (orgId !== null) out.push(q(orgThemesQuery(orgId)), q(platformThemeQuery()));
      if (orgId !== null && atLeast(me, "member")) out.push(q(orgSettingsQuery(orgId)));
      return out;
    },
  },
} satisfies Record<string, RouteHandlers>;
