import { type RouteCaller, routeKey } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { getStorageToken, type ThrottlerStorage } from "@nestjs/throttler";
import type { FastifyReply, FastifyRequest } from "fastify";
import { currentOrgRole, type Route } from "../../ctx/create-ctx.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { RouteAccessResolver, StreamLimits } from "../../http/plugin-dispatch.js";
import { AccountsService } from "../../identity/accounts.js";
import { ApiTokenService } from "../../identity/api-tokens.js";
import { authenticatePersonalToken } from "../../identity/auth.guard.js";
import { IdentityModule } from "../../identity/identity.module.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { recordRouteRejection } from "../../infra/metrics/kernel-metrics.js";
import { type OrgRole, roleAtLeast } from "../../orgs/roles.js";
import { isEmbedTicket } from "../../ui/embed-tickets.js";
import { bindViewerCaller } from "../../ui/viewer-binding.js";
import { EffectiveConfigs, NEEDS_CONFIG_REASON } from "../effective-config.js";
import { ExtensionStateModule } from "../state.module.js";
import { effectiveRouteLimits, rateIdentity, routeRateKey, takeRouteRate } from "./rate-limits.js";

const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * The org role of a person for an extension `member` / `admin` route, in one query (the same as
 * an embed token's live check): the extension enabled in the org, the org not deleted, the account
 * active and a member. Undefined when any of that fails.
 */
export function orgRouteMember(
  db: KernelSchemaDb,
  plugin: string,
  orgId: string,
  accountId: string,
): Promise<OrgRole | undefined> {
  return currentOrgRole(db, plugin, orgId, accountId);
}

const authRequired = () => new ApiError("auth.required", "Authentication required");

/**
 * The kernel's access check for extension routes (spec 2026-11-15-extension-route-auth):
 * - `public`: anyone.
 * - every access: after the caller is known, the request counts against its route limit (plan
 *   task 3.2b, `rate-limits.ts`): per plugin, route and rate identity (the account, else the
 *   kernel's verified client IP); over it 429 `rate_limited` with `retry-after`. A storage failure
 *   lets the request through, except on an isolated route reached without an account (503).
 * - `embed`: an embed token of this extension as `Authorization: Bearer` (not a `cap_` kernel
 *   token) or `?token=`, verified by the route's own `verifyEmbed` (signature, TTL, scope, live
 *   membership, slot role, extension enabled; a share token: a `file.preview` contribution of a
 *   live share at its generation); missing or invalid -> 401 `auth.required`. An org or share
 *   token also needs a valid effective config (409 `extension.needs_config`; 503
 *   `extension.unavailable` when the extension is not running on this replica).
 * - `member` / `admin`: a personal API token only (`authenticatePersonalToken`; a cookie is no
 *   credential); not a member, the extension off, or the org gone -> 404 `org.not_found`; a role
 *   below `member` / `admin` -> 403 `forbidden`; an invalid effective config -> 409 (503 when the
 *   extension is not running on this replica).
 * Everything is read live (PG / Redis) per request; nothing is kept in the process.
 */
@Injectable()
export class PluginRouteAccess implements RouteAccessResolver {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(ApiTokenService) private readonly tokens: ApiTokenService,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(getStorageToken()) private readonly throttle: ThrottlerStorage,
    @Inject(KernelConfigService) private readonly kernelConfig: Pick<KernelConfigService, "get">,
  ) {}

  async resolve(
    route: Route,
    req: FastifyRequest,
    reply: FastifyReply,
    params: Record<string, string>,
  ): Promise<RouteCaller> {
    let caller: RouteCaller;
    switch (route.access) {
      case "public":
        caller = { access: "public" };
        break;
      case "embed":
        caller = await this.embed(route, req);
        break;
      case "member":
      case "admin":
        caller = await this.member(route, req, params);
        break;
    }
    await this.limit(route, req, reply, caller);
    return caller;
  }

  streamLimits(route: Route, caller: RouteCaller, ip: string): StreamLimits {
    const identity = rateIdentity(caller, ip);
    const limits = effectiveRouteLimits(
      route.declaration,
      this.kernelConfig.get().extensionHost.routes,
      identity,
    );
    return {
      key: routeRateKey(route.plugin, routeKey(route.declaration), identity),
      concurrent: limits.concurrent,
      streamSeconds: limits.streamSeconds,
      messageBytes: limits.messageBytes,
      messagesPerSecond: limits.messagesPerSecond,
    };
  }

  /** Counts the request against its route limit (429 with `retry-after` over it). */
  private async limit(
    route: Route,
    req: FastifyRequest,
    reply: FastifyReply,
    caller: RouteCaller,
  ): Promise<void> {
    // the verified client IP: Fastify's request.ip under http.trustProxy, never a raw header
    const identity = rateIdentity(caller, req.ip);
    const limits = effectiveRouteLimits(
      route.declaration,
      this.kernelConfig.get().extensionHost.routes,
      identity,
    );
    const key = routeKey(route.declaration);
    let wait: number | undefined;
    try {
      wait = await takeRouteRate(
        this.throttle,
        routeRateKey(route.plugin, key, identity),
        limits.perMinute,
        route.isolated === true && identity.kind === "ip",
      );
    } catch (err) {
      recordRouteRejection(route.plugin, key, "unavailable");
      throw err;
    }
    if (wait === undefined) return;
    recordRouteRejection(route.plugin, key, "rate");
    reply.header("retry-after", String(wait));
    throw new ApiError("rate_limited", "Too many requests to this route; try again later");
  }

  private async embed(route: Route, req: FastifyRequest): Promise<RouteCaller> {
    const token = embedToken(req);
    if (token === undefined) throw authRequired();
    const claims = await route.verifyEmbed(token);
    // a ticket works only on the routes of the surface it was minted for (plan task 3.2c); a
    // wrong surface answers like an invalid ticket, so the route reveals no surface
    if (claims === null || !route.declaration.surfaces?.includes(claims.contribution)) {
      throw authRequired();
    }
    if (claims.scope === "platform") {
      return {
        access: "embed",
        scope: "platform",
        accountId: claims.accountId,
        role: "superAdmin",
        contribution: claims.contribution,
        exp: claims.exp,
      };
    }
    if (claims.scope === "share") {
      // verifyEmbed held: a `file.preview` contribution of a live share whose org has the extension
      // on; the handler sees an org call for the share's org with no account or role
      const config = await this.config(claims.orgId, route.plugin);
      return {
        access: "embed",
        scope: "share",
        orgId: claims.orgId,
        shareId: claims.shareId,
        contribution: claims.contribution,
        exp: claims.exp,
        config,
      };
    }
    const config = await this.config(claims.orgId, route.plugin);
    const caller: RouteCaller = {
      access: "embed",
      scope: "org",
      orgId: claims.orgId,
      accountId: claims.accountId,
      role: claims.role,
      contribution: claims.contribution,
      ...(claims.conversationId !== undefined && { conversationId: claims.conversationId }),
      ...(claims.skillFile !== undefined && { skillFile: claims.skillFile }),
      exp: claims.exp,
      config,
    };
    if (
      "viewerBinding" in claims &&
      typeof claims.viewerBinding === "string" &&
      claims.conversationId
    ) {
      bindViewerCaller(caller, {
        binding: claims.viewerBinding,
        extension: route.plugin,
        contribution: claims.contribution,
        orgId: claims.orgId,
        accountId: claims.accountId,
        conversationId: claims.conversationId,
      });
    }
    return caller;
  }

  private async member(
    route: Route,
    req: FastifyRequest,
    params: Record<string, string>,
  ): Promise<RouteCaller> {
    const account = await authenticatePersonalToken(req, {
      accounts: this.accounts,
      tokens: this.tokens,
    });
    const orgId = params.orgId ?? "";
    // The route org selects the membership to verify for the authenticated account.
    const role =
      orgId === ""
        ? undefined
        : await withOrgScope(orgId, () =>
            orgRouteMember(this.kdb.db, route.plugin, orgId, account.id),
          );
    if (role === undefined) throw new ApiError("org.not_found", "Organization not found");
    const min = route.access === "admin" ? "admin" : "member";
    if (!roleAtLeast(role, min)) {
      throw new ApiError("forbidden", "Insufficient organization role");
    }
    const config = await this.config(orgId, route.plugin);
    return {
      access: route.access === "admin" ? "admin" : "member",
      orgId,
      accountId: account.id,
      role,
      config,
    };
  }

  /**
   * The extension's effective config for the org; 503 `extension.unavailable` when the extension
   * is not running on this replica (not a configuration problem), else 409 `extension.needs_config`.
   */
  private async config(orgId: string, plugin: string): Promise<unknown> {
    // Access resolution has verified the caller's org before reading its effective config.
    const effective = await withOrgScope(orgId, () => this.effective.get(orgId, plugin));
    if (!effective.ok) {
      if (effective.notRunning) {
        throw new ApiError(
          "extension.unavailable",
          `Extension ${plugin} is not available right now`,
        );
      }
      throw new ApiError("extension.needs_config", `Extension ${plugin} ${NEEDS_CONFIG_REASON}`);
    }
    return effective.config;
  }
}

/** The embed token of a request: `Authorization: Bearer` unless it is a kernel token, else `?token=`. */
function embedToken(req: FastifyRequest): string | undefined {
  // an embed ticket only (`cap_emb_`); a kernel API token or anything else is no embed credential
  const bearer = BEARER_RE.exec(req.headers.authorization ?? "")?.[1];
  if (bearer !== undefined && isEmbedTicket(bearer)) return bearer;
  const q = (req.query as Record<string, unknown> | undefined)?.token;
  return typeof q === "string" && isEmbedTicket(q) ? q : undefined;
}

/** The one {@link PluginRouteAccess}: the HTTP side resolves it lazily for the plugin dispatch. */
@Module({
  imports: [IdentityModule, ExtensionStateModule],
  providers: [PluginRouteAccess],
  exports: [PluginRouteAccess],
})
export class PluginRouteAccessModule {}
