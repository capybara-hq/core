import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import { ApiError } from "../errors.js";
import { bindRequestScope } from "../infra/database/org-scope.js";
import { ORG_ACTION_KEY } from "../orgs/org.guard.js";
import { isEmbedTicket } from "../ui/embed-tickets.js";
import { type Account, AccountsService } from "./accounts.js";
import { ApiTokenService } from "./api-tokens.js";
import { ACCESS_COOKIE } from "./cookies.js";
import {
  ALLOW_SERVICE_KEY,
  PASSWORD_CHANGE_KEY,
  type Principal,
  PUBLIC_KEY,
  SESSION_ONLY_KEY,
  SUPER_ADMIN_KEY,
} from "./principal.js";
import { SessionService } from "./sessions.js";

/** CSRF 头：Cookie 认证的非安全请求（及所有公开路由的非安全请求）必须带 `X-Capybara-Csrf: 1`。 */
export const CSRF_HEADER = "x-capybara-csrf";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BEARER_RE = /^Bearer\s+(\S+)$/i;

/** 401 `auth.embed_ticket`: an embed ticket where an API credential is expected. */
export function embedTicketRefused(): ApiError {
  return new ApiError(
    "auth.embed_ticket",
    "An embed ticket is only valid on the extension's own routes, never on the kernel API",
  );
}

/** 凭据解析的结果；`cookie` 为 true 表示经 Cookie 认证（需要 CSRF 检查）。 */
type Resolved = { principal: Principal; cookie: boolean } | undefined;

/** 解析凭据要用的服务（{@link AuthGuard} 与 {@link authorizeSuperAdmin} 共用）。 */
export interface AuthServices {
  accounts: AccountsService;
  sessions: SessionService;
  tokens: ApiTokenService;
}

function requireCsrf(req: FastifyRequest): void {
  if (req.headers[CSRF_HEADER] !== "1") {
    throw new ApiError("auth.csrf", `Missing ${CSRF_HEADER} header`);
  }
}

/**
 * The API token of an `Authorization: Bearer` header as a principal: a service token, or a
 * personal token with its account read live (disabled -> `auth.account_disabled`). Undefined
 * without a Bearer header; an embed ticket (`cap_emb_`) -> `auth.embed_ticket`, before any
 * lookup; an unknown token or a missing account -> `auth.required`. Shared by
 * {@link resolvePrincipal} and {@link authenticatePersonalToken}.
 */
async function resolveBearer(
  req: FastifyRequest,
  s: Pick<AuthServices, "accounts" | "tokens">,
): Promise<Principal | undefined> {
  const bearer = BEARER_RE.exec(req.headers.authorization ?? "")?.[1];
  if (bearer === undefined) return undefined;
  // an embed ticket is refused by its type, valid or not, before any lookup: it carries no API
  // authority (plan task 3.2c)
  if (isEmbedTicket(bearer)) throw embedTicketRefused();
  // looked up by token hash before any org is known: personal tokens have no org (RLS spec §9.4)
  const rec = await s.tokens.authenticate(bearer);
  if (!rec) throw new ApiError("auth.required", "Authentication required");
  if (rec.kind === "service") {
    return {
      kind: "service",
      tokenId: rec.id,
      orgId: rec.orgId as string,
      role: rec.role as "admin" | "member" | "guest",
    };
  }
  const account = await s.accounts.get(rec.accountId as string);
  if (!account) throw new ApiError("auth.required", "Authentication required");
  return { kind: "user", account: requireActive(account), via: "pat", tokenId: rec.id };
}

/** Resolves the credentials: undefined without any, the matching ApiError when they are invalid. */
async function resolvePrincipal(req: FastifyRequest, s: AuthServices): Promise<Resolved> {
  const viaToken = await resolveBearer(req, s);
  if (viaToken !== undefined) return { principal: viaToken, cookie: false };
  const at = req.cookies[ACCESS_COOKIE];
  if (at) {
    // 一条查询同时完成吊销检查与账号读取
    const { account, sessionId } = await s.sessions.verifyAccess(at);
    return {
      principal: { kind: "user", account: requireActive(account), via: "session", sessionId },
      cookie: true,
    };
  }
  return undefined;
}

/**
 * 在读请求体之前（Fastify `onRequest`）按 `@SuperAdmin` 路由的规则认证：无凭据 / 凭据无效 → `auth.required`
 * 等，Cookie 认证的非安全请求要求 CSRF 头，服务令牌与非超级管理员 → `forbidden`。插件包上传用它：
 * 未认证的大请求体不被读入内存。之后 {@link AuthGuard} 照常再判一次。
 */
export async function authorizeSuperAdmin(req: FastifyRequest, s: AuthServices): Promise<void> {
  const resolved = await resolvePrincipal(req, s);
  if (!resolved) throw new ApiError("auth.required", "Authentication required");
  if (resolved.cookie && !SAFE_METHODS.has(req.method.toUpperCase())) requireCsrf(req);
  const p = resolved.principal;
  if (p.kind === "service") {
    throw new ApiError("forbidden", "Service tokens cannot access this endpoint");
  }
  if (p.account.mustChangePassword) throw passwordChangeRequired();
  if (!p.account.isSuperAdmin) throw new ApiError("forbidden", "Super admin required");
}

/**
 * Before the body is read (Fastify `onRequest`), for an org's package upload (an `@OrgAction`
 * route of a human-only action): authenticated like {@link authorizeSuperAdmin}, a person (service
 * tokens -> `forbidden`), CSRF for cookies. Returns the principal for the org role check that also
 * runs before the body (ruling P3-29); `OrgGuard` and the service's lock re-check it afterwards.
 */
export async function authenticateOrgUploader(
  req: FastifyRequest,
  s: AuthServices,
): Promise<Principal> {
  const resolved = await resolvePrincipal(req, s);
  if (!resolved) throw new ApiError("auth.required", "Authentication required");
  if (resolved.cookie && !SAFE_METHODS.has(req.method.toUpperCase())) requireCsrf(req);
  if (resolved.principal.kind === "service") {
    throw new ApiError("forbidden", "Service tokens cannot access this endpoint");
  }
  if (resolved.principal.account.mustChangePassword) throw passwordChangeRequired();
  return resolved.principal;
}

/**
 * Before the body is read, for an extension `member` / `admin` route (extensions/routes/auth.ts): only
 * a personal API token (`Authorization: Bearer cap_pat_…`) authenticates; a session cookie is
 * ignored (no credential), so no CSRF check applies. No or an unknown token -> `auth.required`; a
 * service token -> `forbidden`; a disabled account -> `auth.account_disabled`; one that must change
 * its password -> `auth.password_change_required`. Returns the account, read live from PG.
 */
export async function authenticatePersonalToken(
  req: FastifyRequest,
  s: Pick<AuthServices, "accounts" | "tokens">,
): Promise<Account> {
  const p = await resolveBearer(req, s);
  if (p === undefined) throw new ApiError("auth.required", "Authentication required");
  if (p.kind === "service") {
    throw new ApiError("forbidden", "Service tokens cannot access this endpoint");
  }
  if (p.account.mustChangePassword) throw passwordChangeRequired();
  return p.account;
}

/**
 * The global guard (`APP_GUARD`), deny by default:
 * 1. `Authorization: Bearer cap_pat_…|cap_svc_…` -> an API token; a personal token then reads the
 *    account state live. No CSRF check.
 * 2. Otherwise the `cap_at` cookie -> a session access token (the Redis revocation marker as the
 *    fast path, then PG `sessions.revoked_at` decides, in one query with the account read) -> the
 *    account state live; unsafe methods need the CSRF header.
 * 3. Neither: `@Public` passes, otherwise `auth.required`. On a `@Public` route an invalid
 *    credential (`ApiError`) counts as none (so logout / refresh work); other failures (PG / Redis
 *    down) are thrown as usual.
 * 4. Route constraints: a service principal reaches only `@AllowService` routes (else
 *    `forbidden`); `@SessionOnly` needs a web session: a personal token -> `auth.session_required`,
 *    a service token (even where `@OrgAction` implies `@AllowService`) -> `forbidden`;
 *    `@SuperAdmin` needs a super admin (`forbidden`).
 * 5. Unsafe methods of `@Public` routes need the CSRF header, cookie or not.
 * The account state is read live from PG on every request, never cached in the process.
 * The default HTTP quota runs next and uses the principal placed on the request here.
 * Extension routes `/plugins/*` do not go through Nest or this guard: the plugin dispatch
 * authenticates them by their declared access (extensions/routes/auth.ts, personal tokens only).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AccountsService) readonly accounts: AccountsService,
    @Inject(SessionService) readonly sessions: SessionService,
    @Inject(ApiTokenService) readonly tokens: ApiTokenService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const flag = (key: string) => this.reflector.getAllAndOverride<boolean>(key, targets) === true;
    const isPublic = flag(PUBLIC_KEY);
    const unsafe = !SAFE_METHODS.has(req.method.toUpperCase());

    if (isPublic && unsafe) requireCsrf(req);

    let resolved: Resolved;
    try {
      resolved = await resolvePrincipal(req, this);
    } catch (e) {
      // 公开路由上只把「凭据无效」（ApiError）视同未携带；PG / Redis 故障等照常抛出（500），
      // 否则故障期间带着有效 Cookie 的请求会被当作匿名放行
      if (!isPublic || !(e instanceof ApiError)) throw e;
      resolved = undefined;
    }
    if (!resolved) {
      if (isPublic) return true;
      throw new ApiError("auth.required", "Authentication required");
    }
    if (resolved.cookie && unsafe) requireCsrf(req);

    const p = resolved.principal;
    req.principal = p;
    if (isPublic) return true;
    this.enforceAccess(p, targets, flag);
    return true;
  }

  private enforceAccess(
    p: Principal,
    targets: Parameters<Reflector["getAllAndOverride"]>[1],
    flag: (key: string) => boolean,
  ): void {
    if (p.kind === "service" && !flag(ALLOW_SERVICE_KEY)) {
      throw new ApiError("forbidden", "Service tokens cannot access this endpoint");
    }
    if (flag(SESSION_ONLY_KEY) && p.kind === "service") {
      throw new ApiError("forbidden", "Service tokens cannot access this endpoint");
    }
    if (flag(SESSION_ONLY_KEY) && !(p.kind === "user" && p.via === "session")) {
      throw new ApiError("auth.session_required", "This endpoint requires a web session");
    }
    if (p.kind === "user" && p.account.mustChangePassword && !flag(PASSWORD_CHANGE_KEY)) {
      throw passwordChangeRequired();
    }
    if (flag(SUPER_ADMIN_KEY)) {
      if (!(p.kind === "user" && p.account.isSuperAdmin)) {
        throw new ApiError("forbidden", "Super admin required");
      }
      // a super admin's route works across the deployment (RLS spec §5.1); one that also acts
      // in an org (`@OrgAction`) is scoped to that org by OrgGuard instead
      const orgRoute = this.reflector.getAllAndOverride<string | undefined>(
        ORG_ACTION_KEY,
        targets,
      );
      if (!orgRoute) bindRequestScope({ kind: "platform", reason: "super admin route" });
    }
  }
}

/** An account signed in with a generated initial password reaches nothing until it changes it. */
const passwordChangeRequired = () =>
  new ApiError(
    "auth.password_change_required",
    "Set a new password first: this account signed in with a generated initial password",
  );

function requireActive(account: Account): Account {
  if (account.status !== "active") {
    throw new ApiError("auth.account_disabled", "Account is disabled");
  }
  return account;
}
