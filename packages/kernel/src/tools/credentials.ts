import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { type Expression, type SqlBool, sql } from "kysely";
import { z } from "zod";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { canonicalJson } from "./canonical-json.js";
import { ConnectorDisabled } from "./connector-disabled.js";
import { ConnectorEgress } from "./connector-egress.js";
import { type SetupNeed, setupNeed } from "./connector-setup.js";
import {
  auditPersonalUse,
  confirmConnectorDelegate,
  confirmPersonalActor,
  oauthAudience,
  type PersonalCredentialUse,
  staticCredentialAudience,
  verifyPersonalDestination,
} from "./oauth/delegated-use.js";
import { oauthHttpOptions } from "./oauth/discovery.js";
import {
  basicClientAuth,
  type OAuthClientRecord,
  OAuthReconnectRequired,
  type OAuthStore,
  type OAuthTokenRecord,
  OAuthTokens,
} from "./oauth/tokens.js";
import { injectionSecrets } from "./redact.js";

/**
 * The credential of one connector request as the kernel holds it: the headers and query parameters
 * it attaches. It never reaches connector code: connectors get a one-use reference
 * (`connector-references.ts`) that `ctx.net` resolves on the kernel side.
 */
export interface AuthInjection {
  headers: Record<string, string>;
  query?: Record<string, string>;
}

export type Ownership = "org" | "personal";

/** 静态认证方式（连接器安装时选定）；`headers` 的值本身就是凭据。 */
export type StaticAuth =
  | { type: "none" }
  | { type: "bearer"; ownership: Ownership }
  | { type: "api_key"; ownership: Ownership; in: "header" | "query"; name: string }
  | { type: "basic"; ownership: Ownership }
  | { type: "headers"; ownership: Ownership; names: string[] };

/**
 * OAuth 认证方式。授权码流为个人凭据（每个成员自己连接），`discovery: "mcp"` 时端点经 MCP OAuth 发现得到，
 * `client: "dcr"` 时安装时动态注册客户端（只能配合 MCP 发现）；客户端凭据流为组织凭据。
 */
export type OAuthAuth =
  | {
      type: "oauth_code";
      ownership: "personal";
      discovery: "mcp" | "manual";
      authorizationUrl?: string | undefined;
      tokenUrl?: string | undefined;
      scopes?: string[] | undefined;
      client: "dcr" | "manual";
      /** 令牌端点的客户端认证方式（有密钥时），默认 client_secret_basic。 */
      tokenAuthMethod?: "client_secret_basic" | "client_secret_post" | undefined;
      /** More `token_type` values accepted as bearer tokens (besides Bearer and `user`). */
      tokenTypes?: string[] | undefined;
      /** Extra query parameters of the authorize request only (never the token endpoint). */
      authorizationParams?: Record<string, string> | undefined;
    }
  | {
      type: "oauth_client";
      ownership: "org";
      tokenUrl: string;
      scopes?: string[] | undefined;
      tokenAuthMethod?: "client_secret_basic" | "client_secret_post" | undefined;
      tokenTypes?: string[] | undefined;
    };

export type ConnectorAuth = StaticAuth | OAuthAuth;

export const isOAuth = (auth: ConnectorAuth): auth is OAuthAuth =>
  auth.type === "oauth_code" || auth.type === "oauth_client";

/** 静态凭据的存储形态（JSON 序列化后信封加密）。 */
export type StaticSecret =
  | { token: string }
  | { username: string; password: string }
  | { headers: Record<string, string> };

export type CredentialOwner = { kind: "org" } | { kind: "user"; accountId: string };

/** 缺凭据：只带连接器 id 与归属，绝不带值。 */
export class CredentialMissing extends ApiError {
  constructor(
    readonly connectorId: string,
    readonly ownership: Ownership,
    code:
      | "credential.missing"
      | "credential.reconnect_required"
      | "oauth.reconnect_required" = "credential.missing",
  ) {
    super(
      code,
      code !== "credential.missing"
        ? "Reconnect the connector to approve the current credential destination"
        : `No credential configured for connector ${connectorId} (${ownership})`,
    );
    this.name = "CredentialMissing";
  }

  get reconnect(): boolean {
    return this.code !== "credential.missing";
  }
}

/**
 * 内核自己的 secrets 命名空间：plugin-sdk 把 `kernel` 列为保留插件名，而 `credentials` 是合法插件名，
 * 会与某个同名插件的 ctx.secrets 相撞，所以凭据用 `kernel` 命名空间加 `credentials:` 键前缀。
 */
const NAMESPACE = "kernel";

/* secrets 键沿用改名前的 `credentials:app:<connectorId>:…`（D17 / C27：已存数据不迁移）。 */

const NO_COLON = (label: string, v: string) => {
  if (v.length === 0 || v.includes(":")) throw new Error(`credentials: invalid ${label}`);
};
const orgKey = (connectorId: string) => {
  NO_COLON("connectorId", connectorId);
  return `credentials:app:${connectorId}:org`;
};
const userKey = (connectorId: string, accountId: string) => {
  NO_COLON("connectorId", connectorId);
  NO_COLON("accountId", accountId);
  return `credentials:app:${connectorId}:user:${accountId}`;
};
const keyOf = (connectorId: string, owner: CredentialOwner) =>
  owner.kind === "org" ? orgKey(connectorId) : userKey(connectorId, owner.accountId);
/** OAuth 客户端（组织级，按连接器一条）。 */
const clientKey = (connectorId: string) => {
  NO_COLON("connectorId", connectorId);
  return `credentials:app:${connectorId}:client`;
};
const ownerOf = (auth: ConnectorAuth, accountId: string): CredentialOwner =>
  auth.type !== "none" && auth.ownership === "personal"
    ? { kind: "user", accountId }
    : { kind: "org" };

/** An indexed presence check for a connector credential, without reading its ciphertext. */
export function connectorCredentialExists(
  db: KernelSchemaDb,
  orgId: string,
  connectorId: Expression<string>,
  entry: "org" | "client" | { accountId: string },
): Expression<SqlBool> {
  const suffix = typeof entry === "string" ? entry : `user:${entry.accountId}`;
  return sql<SqlBool>`exists (${db
    .selectFrom("secrets")
    .select("key")
    .where("namespace", "=", NAMESPACE)
    .where("org_id", "=", orgId)
    .where(
      "key",
      "=",
      sql<string>`'credentials:app:' || ${connectorId} || ':' || ${suffix}::text`,
    )})`;
}

const nonEmpty = z.string().min(1);
const secretSchemas = {
  token: z.strictObject({ token: nonEmpty }),
  basic: z.strictObject({ username: nonEmpty, password: nonEmpty }),
};

/**
 * 删除某账号在该组织所有连接器上的个人凭据（`credentials:app:<connectorId>:user:<accountId>`，含已删除连接器残留的），
 * 成员离职时在其事务内调用（不解密，不需要密钥环）。返回删除条数。
 */
export async function clearAccountCredentials(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<number> {
  NO_COLON("accountId", accountId);
  const prefix = "credentials:app:";
  const suffix = `:user:${accountId}`;
  const r = await db
    .deleteFrom("secrets")
    .where("namespace", "=", NAMESPACE)
    .where("org_id", "=", orgId)
    .where(sql<string>`left(key, ${prefix.length})`, "=", prefix)
    .where(sql<string>`right(key, ${suffix.length})`, "=", suffix)
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/**
 * 连接器凭据：信封加密存入 capybara.secrets，解密后只在构造注入头时出现。OAuth 连接器的 token 也存在这里
 * （个人 / 组织键，同静态凭据），OAuth 客户端存组织级的 `:client` 键；刷新见 oauth/tokens.ts（锁在 Redis，
 * 往返限时与本机 http 放行取自配置）。Writes and deletes run on the context's handle (`KernelDb`): inside a
 * caller's `@Transactional` they join its transaction (they live and die with the connector row and audit).
 */
@Injectable()
export class Credentials {
  private readonly tokens: OAuthTokens;

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(KernelConfigService) config: Pick<KernelConfigService, "get">,
    @Inject(LockService) locks: Pick<LockService, "lease" | "releaseIf" | "renew">,
    @Inject(REDIS) redis: Pick<Redis, "exists">,
    @Inject(ConnectorEgress)
    private readonly egress: Pick<ConnectorEgress, "run" | "fenceAfterCommit">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRegistry) private readonly extensions?: ExtensionRegistry,
  ) {
    const store: OAuthStore = {
      readClient: async (orgId, connectorId) => {
        const connector = await this.db
          .selectFrom("connectors")
          .select("status")
          .where("org_id", "=", orgId)
          .where("id", "=", connectorId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();
        if (connector?.status === "disabled") throw new ConnectorDisabled();
        return connector ? this.oauthClient(orgId, connectorId) : null;
      },
      readTokens: (orgId, connectorId, owner) => this.oauthTokens(orgId, connectorId, owner),
      // A rotation or definitive rejection belongs to the credential even after run takeover.
      // Only the refresh result detaches. The caller still needs its claim for further work.
      // This opens a separate connection. No caller holds a lock on the secret row
      // across provider I/O, so the receipt cannot wait on its own caller.
      compareAndSet: (orgId, connectorId, owner, expected, next, client) =>
        runOutsideTransaction(() =>
          this.commitRefresh(orgId, connectorId, owner, expected, next, client),
        ),
    };
    this.tokens = new OAuthTokens(
      store,
      locks,
      redis,
      () => oauthHttpOptions(config.get()),
      log,
      egress,
    );
  }

  private oauth(): OAuthTokens {
    return this.tokens;
  }

  /** 读一条 JSON 凭据；不存在 / 解不开 → null（日志不带内容）。 */
  private async readJson(orgId: string, key: string, connectorId: string): Promise<unknown> {
    const raw = await this.secrets().get(orgId, key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      this.log.warn("credential payload is corrupted", { connectorId });
      return null;
    }
  }

  /** OAuth 客户端与令牌里的密钥值登记日志打码（logger 只收 ≥ 12 的值）。 */
  private registerSecrets(values: (string | undefined)[]): void {
    this.log.addOrgSecrets(values.filter((v): v is string => typeof v === "string" && v !== ""));
  }

  async oauthClient(orgId: string, connectorId: string): Promise<OAuthClientRecord | null> {
    const v = (await this.readJson(
      orgId,
      clientKey(connectorId),
      connectorId,
    )) as OAuthClientRecord | null;
    if (v === null || typeof v !== "object" || typeof v.clientId !== "string") return null;
    this.registerSecrets([v.clientSecret, v.registration?.accessToken]);
    return v;
  }

  async setOAuthClient(
    orgId: string,
    connectorId: string,
    client: OAuthClientRecord,
  ): Promise<void> {
    this.registerSecrets([client.clientSecret, client.registration?.accessToken]);
    await this.secrets().set(orgId, clientKey(connectorId), JSON.stringify(client));
  }

  async oauthTokens(
    orgId: string,
    connectorId: string,
    owner: CredentialOwner,
  ): Promise<OAuthTokenRecord | null> {
    const v = (await this.readJson(
      orgId,
      keyOf(connectorId, owner),
      connectorId,
    )) as OAuthTokenRecord | null;
    if (v === null || typeof v !== "object" || typeof v.access_token !== "string") return null;
    this.registerSecrets([v.access_token, v.refresh_token]);
    return v;
  }

  /** The refresh lease is renewed before entry. Compare and persist in one short transaction. */
  @Transactional()
  private async commitRefresh(
    orgId: string,
    connectorId: string,
    owner: CredentialOwner,
    expected: OAuthTokenRecord | null,
    next: OAuthTokenRecord | null,
    client: OAuthClientRecord,
  ): Promise<boolean> {
    const key = keyOf(connectorId, owner);
    if (!expected) {
      if (!next || owner.kind !== "org") return false;
      // With no cached token to lock, serialize with connector edits and disconnects
      // in their order: connector first, then its configured client, through insertion.
      const connector = await this.db
        .selectFrom("connectors")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", connectorId)
        .where("deleted_at", "is", null)
        .where("status", "=", "active")
        .where(sql<string>`auth->>'type'`, "=", "oauth_client")
        .forUpdate()
        .executeTakeFirst();
      if (!connector) return false;
      const configured = await this.db
        .selectFrom("secrets")
        .select("key")
        .where("org_id", "=", orgId)
        .where("namespace", "=", NAMESPACE)
        .where("key", "=", clientKey(connectorId))
        .forUpdate()
        .executeTakeFirst();
      if (!configured || !isDeepStrictEqual(await this.oauthClient(orgId, connectorId), client))
        return false;
      this.registerSecrets([next.access_token, next.refresh_token]);
      return this.secrets().insertIfAbsent(orgId, key, JSON.stringify(next));
    }
    // Serialize the comparison with replacement, disconnect and other rotations. A missing
    // row means the owner disconnected while the provider request was in flight.
    const row = await this.db
      .selectFrom("secrets")
      .select("key")
      .where("org_id", "=", orgId)
      .where("namespace", "=", NAMESPACE)
      .where("key", "=", key)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return false;
    const current = await this.oauthTokens(orgId, connectorId, owner);
    if (
      !current ||
      current.refresh_token !== expected.refresh_token ||
      current.access_token !== expected.access_token ||
      current.audience !== expected.audience ||
      current.refreshed_at !== expected.refreshed_at
    )
      return false;
    if (next) await this.setOAuthTokens(orgId, connectorId, owner, next);
    else await this.clear(orgId, connectorId, owner);
    return true;
  }

  async setOAuthTokens(
    orgId: string,
    connectorId: string,
    owner: CredentialOwner,
    rec: OAuthTokenRecord,
  ): Promise<void> {
    this.registerSecrets([rec.access_token, rec.refresh_token]);
    await this.secrets().set(orgId, keyOf(connectorId, owner), JSON.stringify(rec));
  }

  /** The secrets store on the context's handle (the caller's transaction, else the pool). */
  private secrets() {
    return createSecrets(this.db.db, this.keyring, NAMESPACE);
  }

  /**
   * 按认证方式校验凭据形状与归属；错误（`validation_failed`）只含路径与英文说明，不回显值。
   * 连接器创建时先用它校验、再拿内存中的值连接，连上之后才落库。
   */
  validate(
    auth: ConnectorAuth,
    owner: CredentialOwner,
    value: unknown,
  ): asserts value is StaticSecret {
    const fail = (issues: { path: string; message: string }[]) =>
      new ApiError("validation_failed", "Invalid credential", issues);
    if (auth.type === "none")
      throw fail([{ path: "", message: "Auth type none takes no credential" }]);
    if (isOAuth(auth)) {
      throw fail([
        {
          path: "",
          message:
            "OAuth connectors get their tokens through the connect flow; credentials cannot be set directly",
        },
      ]);
    }
    const want = auth.ownership === "org" ? "org" : "user";
    if (owner.kind !== want) {
      throw fail([
        {
          path: "owner",
          message: `Credential owner must be ${want} for ${auth.ownership} ownership`,
        },
      ]);
    }
    let schema: z.ZodType;
    if (auth.type === "bearer" || auth.type === "api_key") schema = secretSchemas.token;
    else if (auth.type === "basic") schema = secretSchemas.basic;
    else {
      const names = auth.names;
      schema = z.strictObject({ headers: z.record(z.string(), nonEmpty) }).superRefine((v, ctx) => {
        for (const n of names) {
          if (!(n in v.headers))
            ctx.addIssue({
              code: "custom",
              path: ["headers", n],
              message: "Required header is missing",
            });
        }
        for (const n of Object.keys(v.headers)) {
          if (!names.includes(n))
            ctx.addIssue({ code: "custom", path: ["headers", n], message: "Unexpected header" });
        }
      });
    }
    const r = schema.safeParse(value);
    if (!r.success) {
      throw fail(r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
  }

  async setStatic(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    owner: CredentialOwner,
    value: StaticSecret,
  ): Promise<void> {
    this.validate(auth, owner, value);
    let bound: StaticSecret & { audience?: string } = value;
    if (owner.kind === "user") {
      const row = await this.db.db
        .selectFrom("connectors")
        .select(["endpoint", "git_hosts"])
        .where("org_id", "=", orgId)
        .where("id", "=", connectorId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!row) throw new ApiError("connector.not_found", "Connector not found");
      const endpoint = { endpoint: row.endpoint, gitHosts: row.git_hosts };
      const audience = staticCredentialAudience(endpoint, auth);
      bound = { ...value, audience };
    }
    await this.secrets().set(orgId, keyOf(connectorId, owner), JSON.stringify(bound));
  }

  async clear(orgId: string, connectorId: string, owner: CredentialOwner): Promise<void> {
    await this.secrets().delete(orgId, keyOf(connectorId, owner));
    this.egress.fenceAfterCommit({
      orgId,
      connectorId,
      ...(owner.kind === "user" && { accountId: owner.accountId }),
    });
  }

  /**
   * Deletes a connector's OAuth tokens (the org's and every member's), keeping its client: its
   * endpoint changed, so tokens issued for the old one are not sent to the new one.
   */
  async clearOAuthTokens(orgId: string, connectorId: string): Promise<void> {
    const users = userKey(connectorId, "x").slice(0, -1);
    await this.db
      .deleteFrom("secrets")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where((eb) => eb.or([eb("key", "=", orgKey(connectorId)), eb("key", "like", `${users}%`)]))
      .execute();
    this.egress.fenceAfterCommit({ orgId, connectorId });
  }

  /**
   * Deletes every member's own credential of a connector (static or OAuth), keeping the org's and
   * the client: its endpoint's destination changed, so members' secrets never go to the new one.
   */
  async clearMemberCredentials(orgId: string, connectorId: string): Promise<void> {
    const users = userKey(connectorId, "x").slice(0, -1);
    await this.db
      .deleteFrom("secrets")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "like", `${users}%`)
      .execute();
    this.egress.fenceAfterCommit({ orgId, connectorId });
  }

  /**
   * Deletes a connector's OAuth client (one registered (`dcr`) or discovered at an endpoint that
   * moved).
   */
  async clearOAuthClient(orgId: string, connectorId: string): Promise<void> {
    await this.secrets().delete(orgId, clientKey(connectorId));
    this.egress.fenceAfterCommit({ orgId, connectorId });
  }

  /** 删除某连接器的全部凭据（组织凭据与所有成员的个人凭据），连接器删除时调用。 */
  async clearConnector(orgId: string, connectorId: string): Promise<void> {
    const prefix = orgKey(connectorId).slice(0, -"org".length);
    await this.db
      .deleteFrom("secrets")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "like", `${prefix}%`)
      .execute();
    this.egress.fenceAfterCommit({ orgId, connectorId });
  }

  /** 删除某账号在该组织所有连接器上的个人凭据，见 {@link clearAccountCredentials}。 */
  async clearAccount(orgId: string, accountId: string): Promise<number> {
    const removed = await clearAccountCredentials(this.db.db, orgId, accountId);
    this.egress.fenceAfterCommit({ orgId, accountId });
    return removed;
  }

  /**
   * For setup checks (setup guides v2 §10.4): the input revision of a connector's credentials,
   * the `updated_at` of its OAuth client row, its org credential row and, given `accountId`, that
   * member's row (ISO), never a value. Reads no secret.
   */
  async checkRevision(
    orgId: string,
    connectorId: string,
    accountId: string | null,
  ): Promise<string> {
    const keys = [clientKey(connectorId), orgKey(connectorId)];
    if (accountId !== null) keys.push(userKey(connectorId, accountId));
    const rows = await this.db
      .selectFrom("secrets")
      .select(["key", "updated_at"])
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "in", keys)
      .execute();
    const at = new Map(rows.map((r) => [r.key, new Date(r.updated_at).toISOString()]));
    return keys.map((k) => at.get(k) ?? "-").join("|");
  }

  /**
   * For setup checks (setup guides v2 §10.8), never refreshing or writing anything: every stored
   * credential value of a connector (decrypted: the OAuth client secret and DCR registration
   * token, the org credential, every member's access and refresh tokens or static values) that a
   * check result is redacted by, with the forms they are sent in (what `injectionSecrets` covers
   * for a tool call: the Basic header value, its base64 token and decoded `user:pass`, the
   * `encodeURIComponent` forms; for the client also the `client_secret_basic` header the token
   * request sends and the raw `id:secret`), and the stored OAuth client id (null without a
   * client). Never echo the values; a plugin check gets only a manual client's id.
   */
  async checkMaterial(
    orgId: string,
    connectorId: string,
  ): Promise<{ secrets: string[]; clientId: string | null }> {
    const prefix = orgKey(connectorId).slice(0, -"org".length);
    const rows = await this.db
      .selectFrom("secrets")
      .select("key")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where(sql<string>`left(key, ${prefix.length})`, "=", prefix)
      .execute();
    const secrets = new Set<string>();
    const push = (...vs: unknown[]) => {
      for (const v of vs) {
        if (typeof v !== "string" || v === "") continue;
        // the value and the forms an injection carries it in (`Bearer`, query, percent-encoded)
        for (const s of injectionSecrets({ headers: { a: `Bearer ${v}` }, query: { q: v } })) {
          secrets.add(s);
        }
      }
    };
    const pushBasic = (user: string, password: string) => {
      const header = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
      for (const s of injectionSecrets({ headers: { a: header } })) secrets.add(s);
    };
    let clientId: string | null = null;
    for (const r of rows) {
      const v = (await this.readJson(orgId, r.key, connectorId)) as Record<string, unknown> | null;
      if (v === null || typeof v !== "object") continue;
      if (r.key === clientKey(connectorId)) {
        // the client id is not a secret (a plugin check gets it); the secret and DCR token are
        if (typeof v.clientId === "string") clientId = v.clientId;
        push(
          v.clientSecret,
          (v.registration as { accessToken?: unknown } | undefined)?.accessToken,
        );
        if (typeof v.clientId === "string" && typeof v.clientSecret === "string") {
          // as the token request sends it (both parts form-encoded), and as typed
          const header = basicClientAuth(v.clientId, v.clientSecret);
          for (const s of injectionSecrets({ headers: { a: header } })) secrets.add(s);
          pushBasic(v.clientId, v.clientSecret);
        }
      } else if (typeof v.access_token === "string") {
        push(v.access_token, v.refresh_token);
      } else {
        push(v.token, v.password);
        if (typeof v.username === "string" && typeof v.password === "string") {
          pushBasic(v.username, v.password);
        }
        if (typeof v.headers === "object" && v.headers !== null) {
          const headers = Object.fromEntries(
            Object.entries(v.headers).filter(
              (e): e is [string, string] => typeof e[1] === "string",
            ),
          );
          for (const s of injectionSecrets({ headers })) secrets.add(s);
        }
      }
    }
    return { secrets: [...secrets], clientId };
  }

  /** 只看与 auth.ownership 对应的那一条凭据是否存在（不解密）；none 恒为 connected。 */
  async status(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
  ): Promise<"connected" | "missing"> {
    if (auth.type === "none") return "connected";
    // 客户端凭据流：有客户端即可按需取 token
    const key =
      auth.type === "oauth_client"
        ? clientKey(connectorId)
        : auth.ownership === "personal"
          ? userKey(connectorId, accountId)
          : orgKey(connectorId);
    return (await this.hasKey(orgId, key)) ? "connected" : "missing";
  }

  /**
   * Whether the org input a connector needs (`setupNeed`) is stored: its OAuth client for
   * `client`, its org credential for `credential`. Reads the key's presence only, never decrypts.
   */
  async hasOrgInput(orgId: string, connectorId: string, need: SetupNeed): Promise<boolean> {
    return this.hasKey(orgId, need === "client" ? clientKey(connectorId) : orgKey(connectorId));
  }

  /**
   * The org inputs stored for several connectors at once (one query, key presence only): per
   * connector id, whether its OAuth client and its org credential exist.
   */
  async orgInputs(
    orgId: string,
    connectorIds: string[],
  ): Promise<Map<string, Record<SetupNeed, boolean>>> {
    const out = new Map<string, Record<SetupNeed, boolean>>(
      connectorIds.map((id) => [id, { client: false, credential: false }]),
    );
    if (connectorIds.length === 0) return out;
    const keys = new Map<string, [string, SetupNeed]>();
    for (const id of connectorIds) {
      keys.set(clientKey(id), [id, "client"]);
      keys.set(orgKey(id), [id, "credential"]);
    }
    const rows = await this.db
      .selectFrom("secrets")
      .select("key")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "in", [...keys.keys()])
      .execute();
    for (const r of rows) {
      const hit = keys.get(r.key);
      const entry = hit && out.get(hit[0]);
      if (hit && entry) entry[hit[1]] = true;
    }
    return out;
  }

  /**
   * The gate that keeps a `needs_config` connector from being called on every path (tool calls,
   * `/` prompts and `@` resources, drift checks, refresh, the git gateway; spec §5.2.1): a
   * connector whose auth needs an OAuth client that is not stored gets an org `CredentialMissing`
   * before any token is read or presented, even when a member still holds one. A missing org
   * credential needs no extra read: reading it throws the same error.
   */
  private async requireClient(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
  ): Promise<void> {
    if (setupNeed(auth) !== "client") return;
    if (!(await this.hasOrgInput(orgId, connectorId, "client"))) {
      throw new CredentialMissing(connectorId, "org");
    }
  }

  private async hasKey(orgId: string, key: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("secrets")
      .select("key")
      .where("namespace", "=", NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "=", key)
      .executeTakeFirst();
    return row !== undefined;
  }

  private async personalUse(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    owner: CredentialOwner,
    use: PersonalCredentialUse | undefined,
  ) {
    if (owner.kind === "org") return undefined;
    if (!use)
      throw new ApiError("forbidden", "Personal credentials require a kernel-bound operation");
    await confirmPersonalActor(this.db.db, orgId, owner.accountId);
    const endpoint = await verifyPersonalDestination(this.db.db, orgId, connectorId, auth, use);
    const delegate =
      use.operation !== "git"
        ? await confirmConnectorDelegate(this.db.db, this.extensions, orgId, use.connector)
        : undefined;
    const client = auth.type === "oauth_code" ? await this.oauthClient(orgId, connectorId) : null;
    if (auth.type === "oauth_code" && !client) throw new CredentialMissing(connectorId, "org");
    return {
      audience: client ? { endpoint, binding: oauthAudience(endpoint, client) } : undefined,
      staticAudience: staticCredentialAudience(endpoint, auth),
      finish: async () => {
        await confirmPersonalActor(this.db.db, orgId, owner.accountId);
        const current = await verifyPersonalDestination(this.db.db, orgId, connectorId, auth, use);
        if (canonicalJson(current) !== canonicalJson(endpoint)) {
          throw new ApiError("oauth.audience_mismatch", "The credential destination changed");
        }
        if (client) {
          const currentClient = await this.oauthClient(orgId, connectorId);
          if (
            !currentClient ||
            oauthAudience(current, currentClient) !== oauthAudience(endpoint, client)
          ) {
            throw new CredentialMissing(connectorId, "personal", "oauth.reconnect_required");
          }
        }
        if (use.operation !== "git") {
          await confirmConnectorDelegate(this.db.db, this.extensions, orgId, use.connector);
        }
        await this.recordPersonalUse(orgId, owner.accountId, connectorId, use.operation, delegate);
      },
    };
  }

  @Transactional()
  private async recordPersonalUse(
    orgId: string,
    accountId: string,
    connectorId: string | undefined,
    operation: PersonalCredentialUse["operation"],
    delegate?: { plugin: string; revision: string },
  ): Promise<void> {
    await auditPersonalUse(this.db.db, orgId, accountId, connectorId, operation, delegate);
  }

  /** A credential submitted by the acting person for this single setup request. */
  async setupInjection(
    orgId: string,
    accountId: string,
    connector: Extract<PersonalCredentialUse, { endpoint: unknown }>["connector"],
    connectorId: string | undefined,
    auth: ConnectorAuth,
    secret: StaticSecret,
  ): Promise<AuthInjection> {
    if (auth.type !== "none" && auth.ownership === "personal") {
      await confirmPersonalActor(this.db.db, orgId, accountId);
      const delegate = await confirmConnectorDelegate(
        this.db.db,
        this.extensions,
        orgId,
        connector,
      );
      await this.recordPersonalUse(orgId, accountId, connectorId, "setup", delegate);
    }
    return this.injectionFor(connectorId ?? "preview", auth, secret);
  }

  /** 返回本次请求要注入的头 / 查询参数；缺凭据抛 CredentialMissing。 */
  async injection(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
    use?: PersonalCredentialUse,
  ): Promise<AuthInjection> {
    if (auth.type === "none") return { headers: {} };
    await this.requireClient(orgId, connectorId, auth);
    const owner = ownerOf(auth, accountId);
    const personal = await this.personalUse(orgId, connectorId, auth, owner, use);
    if (isOAuth(auth)) {
      const token = await this.oauthCall(connectorId, auth, () =>
        this.oauth().accessToken(orgId, connectorId, auth, owner, personal?.audience),
      );
      await personal?.finish();
      return this.injectionFor(connectorId, auth, { token });
    }
    const missing = () => new CredentialMissing(connectorId, auth.ownership);
    const raw = await this.secrets().get(orgId, keyOf(connectorId, owner));
    if (raw === null) throw missing();
    let value: StaticSecret & { audience?: string };
    try {
      value = JSON.parse(raw);
    } catch {
      // 密文解开后不是合法 JSON：按缺失处理，日志不带内容
      this.log.warn("credential payload is corrupted", { connectorId });
      throw missing();
    }
    if (personal && value?.audience !== personal.staticAudience) {
      throw new CredentialMissing(connectorId, "personal", "credential.reconnect_required");
    }
    const injection = this.injectionFor(connectorId, auth, value);
    await personal?.finish();
    return injection;
  }

  /**
   * 连接器收到 401 时调用（`stale` 为那次请求注入的鉴权）：OAuth 连接器在刷新锁内强制刷新，之后的 `injection()`
   * 返回新 token；refresh 被拒 → 凭据删除并抛 CredentialMissing。静态凭据无事可做。
   */
  async onUnauthorized(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
    stale?: AuthInjection,
    use?: PersonalCredentialUse,
  ): Promise<void> {
    if (!isOAuth(auth)) return;
    const header = stale?.headers.Authorization;
    const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
    const owner = ownerOf(auth, accountId);
    const personal = await this.personalUse(orgId, connectorId, auth, owner, use);
    await this.oauthCall(connectorId, auth, () =>
      this.oauth().forceRefresh(orgId, connectorId, auth, owner, token, personal?.audience),
    );
  }

  /**
   * The `Authorization` value one git gateway request presents upstream (sandbox git credentials
   * spec §5, §6.1): `Basic base64(<username>:<token>)` with the connector's token for the actor,
   * built here so the raw token never reaches a caller. `username` is the git host's basic user
   * from the connector's `git_hosts` (GitHub: `x-access-token`). An OAuth token is refreshed as
   * {@link injection} does (cross-replica lock); a `basic` connector presents its stored pair as
   * it is. The header, its base64 and decoded forms are registered for log redaction. Missing (or
   * a refresh refused) -> {@link CredentialMissing}; `none` / `headers` auth cannot authenticate
   * git (git sources exclude them) and throw.
   */
  async gitAuthorization(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
    username: string,
    host?: string,
  ): Promise<string> {
    if (auth.type === "none" || auth.type === "headers") {
      throw new Error(`credentials: auth type ${auth.type} cannot authenticate git`);
    }
    await this.requireClient(orgId, connectorId, auth);
    const owner = ownerOf(auth, accountId);
    const personal = await this.personalUse(
      orgId,
      connectorId,
      auth,
      owner,
      host === undefined ? undefined : { operation: "git", destination: { host, username } },
    );
    let user = username;
    let password: string;
    if (isOAuth(auth)) {
      password = await this.oauthCall(connectorId, auth, () =>
        this.oauth().accessToken(orgId, connectorId, auth, owner, personal?.audience),
      );
    } else {
      const missing = () => new CredentialMissing(connectorId, auth.ownership);
      const value = (await this.readJson(
        orgId,
        keyOf(connectorId, owner),
        connectorId,
      )) as Partial<{
        token: unknown;
        username: unknown;
        password: unknown;
        audience: string;
      }> | null;
      if (value === null || typeof value !== "object") throw missing();
      if (personal && value.audience !== personal.staticAudience) {
        throw new CredentialMissing(connectorId, "personal", "credential.reconnect_required");
      }
      if (auth.type === "basic") {
        if (typeof value.username !== "string" || typeof value.password !== "string") {
          throw missing();
        }
        user = value.username;
        password = value.password;
      } else {
        if (typeof value.token !== "string" || value.token === "") throw missing();
        password = value.token;
      }
    }
    const header = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    this.log.addOrgSecrets(injectionSecrets({ headers: { Authorization: header } }));
    await personal?.finish();
    return header;
  }

  /**
   * The git host answered 401 to `stale` (a value {@link gitAuthorization} returned): an OAuth
   * connector force-refreshes in the refresh lock, unless another request already replaced that
   * token, so the next {@link gitAuthorization} presents a new one; a refused refresh deletes the
   * credential and throws {@link CredentialMissing}. Static credentials: nothing to do.
   */
  async gitUnauthorized(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
    stale: string,
    destination?: Extract<PersonalCredentialUse, { operation: "git" }>["destination"],
  ): Promise<void> {
    if (!isOAuth(auth)) return;
    let token: string | undefined;
    if (stale.startsWith("Basic ")) {
      const decoded = Buffer.from(stale.slice("Basic ".length), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon >= 0) token = decoded.slice(colon + 1);
    }
    const owner = ownerOf(auth, accountId);
    const personal = await this.personalUse(
      orgId,
      connectorId,
      auth,
      owner,
      destination && { operation: "git", destination },
    );
    await this.oauthCall(connectorId, auth, () =>
      this.oauth().forceRefresh(orgId, connectorId, auth, owner, token, personal?.audience),
    );
  }

  /** 「需要重新连接」→ CredentialMissing（个人凭据由管线转成 connection_required）。 */
  private async oauthCall<T>(
    connectorId: string,
    auth: OAuthAuth,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (e instanceof OAuthReconnectRequired) {
        throw new CredentialMissing(
          connectorId,
          e.owner.kind === "user" ? "personal" : auth.ownership,
          e.audienceChanged ? "oauth.reconnect_required" : "credential.missing",
        );
      }
      throw e;
    }
  }

  /**
   * 由凭据值构造注入（不读库）；值登记日志打码。连接器创建时用请求里带的、尚未落库的凭据连接。
   * 值缺字段 → CredentialMissing。
   */
  injectionFor(connectorId: string, auth: ConnectorAuth, secret: StaticSecret): AuthInjection {
    const inj = this.build(connectorId, auth, secret);
    // 与工具结果打码同一套展开（含 scheme 后的 token、Basic 解码串、百分号编码形式）；logger 只收 ≥ 12 的值
    this.log.addOrgSecrets(injectionSecrets(inj));
    return inj;
  }

  private build(connectorId: string, auth: ConnectorAuth, secret: StaticSecret): AuthInjection {
    if (auth.type === "none") return { headers: {} };
    if (isOAuth(auth)) {
      const token = (secret as { token?: unknown }).token;
      if (typeof token !== "string" || token === "")
        throw new CredentialMissing(connectorId, auth.ownership);
      return { headers: { Authorization: `Bearer ${token}` } };
    }
    const missing = () => new CredentialMissing(connectorId, auth.ownership);
    if (typeof secret !== "object" || secret === null) throw missing();
    const value = secret as Partial<{
      token: string;
      username: string;
      password: string;
      headers: Record<string, string>;
    }>;
    switch (auth.type) {
      case "bearer": {
        if (!value.token) throw missing();
        return { headers: { Authorization: `Bearer ${value.token}` } };
      }
      case "api_key": {
        if (!value.token) throw missing();
        return auth.in === "header"
          ? { headers: { [auth.name]: value.token } }
          : { headers: {}, query: { [auth.name]: value.token } };
      }
      case "basic": {
        if (value.username === undefined || value.password === undefined) throw missing();
        const encoded = Buffer.from(`${value.username}:${value.password}`).toString("base64");
        return { headers: { Authorization: `Basic ${encoded}` } };
      }
      case "headers": {
        const headers: Record<string, string> = {};
        for (const name of auth.names) {
          const v = value.headers?.[name];
          if (v === undefined) throw missing();
          headers[name] = v;
        }
        return { headers };
      }
    }
  }
}
