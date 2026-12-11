import FindMyWay from "find-my-way";
import type { Route } from "../../ctx/create-ctx.js";

/** Every extension route lives under this prefix (the same as the dispatcher's `PLUGIN_PREFIX`). */
const PLUGIN_PREFIX = "/plugins/";

/**
 * The kernel's extension route table (plan task 3.2a): one row per declared route of every serving
 * extension (`Route`, built from the reviewed `permissions.http`), matched with find-my-way,
 * the same path syntax and semantics as before: paths only, static before parameter, trailing
 * slashes significant, HEAD served by the GET row.
 */

/**
 * The extension route table: the route record matching a method and path (no query string) with
 * its path parameters; HEAD without a route of its own matches the GET record (its access too).
 */
export interface PluginRouter {
  find(method: string, path: string): { route: Route; params: Record<string, string> } | undefined;
}

/**
 * Builds the extension route table with find-my-way (the same path syntax as Fastify); throws for
 * a path outside `/plugins/`.
 */
export function createPluginRouter(routes: Route[]): PluginRouter {
  const router = FindMyWay();
  for (const r of routes) {
    if (!r.path.startsWith(PLUGIN_PREFIX)) {
      throw new Error(`plugin route ${r.method} ${r.path} is outside ${PLUGIN_PREFIX}`);
    }
    router.on(r.method, r.path, () => {}, { route: r });
  }
  const lookup = (m: string, path: string) => {
    const found = router.find(m as FindMyWay.HTTPMethod, path);
    const route = (found?.store as { route: Route } | undefined)?.route;
    return found && route
      ? { route, params: { ...found.params } as Record<string, string> }
      : undefined;
  };
  return {
    find(method, path) {
      return lookup(method, path) ?? (method === "HEAD" ? lookup("GET", path) : undefined);
    },
  };
}
