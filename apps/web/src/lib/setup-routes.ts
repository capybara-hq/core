/**
 * Pure route rules of the setup frame, shared by the `(app)` layout on the server (the redirect)
 * and the frame in the browser (which frame to draw).
 */

/** `pathname` is `prefix` or below it. */
export const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The one org settings page that is no setup route: an automation runs an agent. */
export const SETUP_WAITING_SETTINGS = "/settings/automations";

/**
 * Where a route stands while the org is not ready (web-order spec §3.8): `outside` keeps its own
 * frame (the admin console); `home` is the setup home (`/`, the workspace's home; the old
 * `/chat` redirects there); `step` renders inside the setup frame (the pages a step needs, the org
 * and personal settings); anything else `redirect`s home. Automations are the one settings page
 * left out: a task runs an agent, so the page waits until the org has one (the settings nav shows
 * it disabled with the reason, `useOrgSettingsNav`).
 */
export function setupRouteOf(pathname: string): "outside" | "home" | "step" | "redirect" {
  if (under(pathname, "/admin")) return "outside";
  if (pathname === "/") return "home";
  if (under(pathname, SETUP_WAITING_SETTINGS)) return "redirect";
  if (
    // renaming the org, its appearance, tokens and the audit log are fine before the first agent
    // (#1226)
    under(pathname, "/settings") ||
    under(pathname, "/capabilities/models") ||
    under(pathname, "/connectors") ||
    under(pathname, "/skills") ||
    under(pathname, "/devices") ||
    // connecting a channel needs its extension switched on (Plugins, its extension page), and creating one opens
    // its page
    under(pathname, "/channels") ||
    under(pathname, "/agents") ||
    under(pathname, "/plugins") ||
    under(pathname, "/account")
  ) {
    // `/agents` itself is the list (not a step); `/agents/new` and `/agents/<id>` are.
    return pathname === "/agents" ? "redirect" : "step";
  }
  return "redirect";
}
