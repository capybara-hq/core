/**
 * How the egress lint judges vendor SDKs that can be routed through ctx.net (plan P1.2b routes):
 * not by scanning their bundled transport code, but by how the plugin's own code calls them.
 *
 * A route holds only when the lint can see its value: the transport option is set inline or through
 * a `const`, to `ctx.net.fetch` (where `ctx` is the `setup` parameter or an `ExtensionContext`), to a
 * function or object the plugin defines, or to `configUrlFetch(<ctx.net>, { url, platform, orgId })`
 * (every branch of it goes through ctx.net: the platform's own URL without `orgId`). Options
 * passed through parameters are followed to every call site in the plugin; an options object or
 * parameter that is changed, passed elsewhere or read through an accessor is not trusted. Every raw
 * primitive in the plugin's own code is found by the plain scan, so a function the plugin writes can
 * only reach the network through ctx.net or a dependency the lint reports on its own. Whatever the
 * lint cannot follow is a finding that says why.
 */

import { RoutingContext } from "./egress-routing/context.js";
import type { OwnModule, SdkImport } from "./egress-routing/sdks.js";
import { checkConfigUrlFetchCalls, checkImport } from "./egress-routing/uses.js";
import type { Finding } from "./source.js";

export { PURE_NODE_MEMBERS, usesOnlyMembers } from "./egress-routing/node-members.js";
export {
  type OwnModule,
  packageOf,
  ROUTABLE_SDKS,
  routableSdk,
  type SdkImport,
} from "./egress-routing/sdks.js";

/** Judges the routing of every SDK import, and every configUrlFetch call, of the plugin's own code. */
export class SdkRouting {
  private readonly ctx: RoutingContext;

  constructor(modules: Iterable<OwnModule>) {
    this.ctx = new RoutingContext(modules);
  }

  check(imports: readonly SdkImport[]): Finding[] {
    for (const i of imports) checkImport(this.ctx, i);
    for (const module of this.ctx.modules) checkConfigUrlFetchCalls(this.ctx, module);
    return this.ctx.findings;
  }
}
