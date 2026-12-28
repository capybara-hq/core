import { codeParam, defaultDeviceOrg } from "../../device-sign-in";
import type { Me } from "../../session";
import { platformMetaQuery } from "../app-auth";
import { authSourcesQuery, invitationQuery, pendingBindingQuery } from "../auth";
import { connectorQuery } from "../conversation";
import { deviceProvidersQuery, pendingDeviceQuery } from "../device-sign-in";
import { shareMetaQuery } from "../shares";
import { maybeMeQuery } from "../shell";
import { q, type RouteHandlers } from "./types";

export const authRoutes = {
  bind: {
    // The pending binding (signed out, the bind layout sends the visitor to sign-in first).
    queries: ({ params }) =>
      params.token === undefined ? [] : [q(pendingBindingQuery(params.token))],
  },
  changePassword: {
    // The session: signed out goes to sign-in, an account with nothing to change goes home.
    queries: () => [q(maybeMeQuery())],
  },
  appsAuthorize: {
    // The session (the layout sends a signed-out visitor to sign-in first) and the platform's name.
    queries: () => [q(maybeMeQuery()), q(platformMetaQuery())],
  },
  devicesLink: {
    // The session (the device-link layout sends a signed-out visitor to sign-in first) and the
    // machine behind `?code=`; then the org's dial-in providers for the code, with the person's
    // devices.
    queries: ({ search }) => {
      const code = codeParam(search.get("code"));
      return code === "" ? [q(maybeMeQuery())] : [q(maybeMeQuery()), q(pendingDeviceQuery(code))];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ search }, qc) => {
      const me = qc.getQueryData<Me | null>(maybeMeQuery().queryKey);
      const orgId = me ? defaultDeviceOrg(me) : undefined;
      const code = codeParam(search.get("code"));
      if (orgId === undefined || code === "") return;
      await Promise.all([qc.prefetchQuery({ ...deviceProvidersQuery(orgId, code), retry: false })]);
    },
  },
  handoffTicket: {
    // The session (the handoff layout sends a signed-out visitor to sign-in first); the ticket is
    // redeemed in the browser, once.
    queries: () => [q(maybeMeQuery())],
  },
  handoffDone: {
    // The platform's app schemes (the back link), the session and what names the result: the
    // login methods for a link; then the connector for a signed-in connector result.
    queries: ({ search }) => [
      q(platformMetaQuery()),
      q(maybeMeQuery()),
      ...(search.get("kind") === "identity-link" ? [q(authSourcesQuery())] : []),
    ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ search }, qc) => {
      const me = qc.getQueryData<Me | null>(maybeMeQuery().queryKey);
      const orgId = search.get("org");
      const connectorId = search.get("connector");
      if (!me || search.get("kind") !== "connector" || !orgId || !connectorId) return;
      await qc.prefetchQuery({ ...connectorQuery(orgId, connectorId), retry: false });
    },
  },
  invite: {
    // The invitation's public preview, and the session (`null` signed out: sign in or sign up).
    queries: ({ params }) =>
      params.token === undefined
        ? [q(maybeMeQuery())]
        : [q(invitationQuery(params.token)), q(maybeMeQuery())],
  },
  login: {
    // The sign-in sources, and the session (`null` signed out) the login layout redirects on.
    queries: () => [q(authSourcesQuery()), q(maybeMeQuery())],
  },
  loginLink: {
    // The session the login layout reads; the pending link is read in the browser only (it needs
    // the `cap_sso` cookie, which the page request does not carry).
    queries: () => [q(maybeMeQuery())],
  },
  share: {
    // A share link (public, file sharing design §6): its metadata only, never workspace data. An
    // internal link without a session answers 401 and the page sends the visitor to sign in.
    queries: ({ params }) => (params.code === undefined ? [] : [q(shareMetaQuery(params.code))]),
  },
} satisfies Record<string, RouteHandlers>;
