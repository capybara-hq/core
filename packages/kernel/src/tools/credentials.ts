import { isDeepStrictEqual } from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import { ApiError } from "../errors.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ConnectorDisabled } from "./connector-disabled.js";
import { ConnectorEgress } from "./connector-egress.js";
import { type SetupNeed, setupNeed } from "./connector-setup.js";
import { collectConnectorCheckMaterial } from "./credentials/check-material.js";
import { preparePersonalUse } from "./credentials/personal-use.js";
import { buildAuthInjection, validateStaticCredential } from "./credentials/static.js";
import {
  type AuthInjection,
  type ConnectorAuth,
  CREDENTIALS_NAMESPACE,
  CredentialMissing,
  type CredentialOwner,
  clearAccountCredentials,
  clientKey,
  isOAuth,
  keyOf,
  type OAuthAuth,
  orgKey,
  ownerOf,
  type StaticSecret,
  statusKey,
  userKey,
} from "./credentials/types.js";
import {
  auditPersonalUse,
  confirmConnectorDelegate,
  confirmPersonalActor,
  type PersonalCredentialUse,
  staticCredentialAudience,
} from "./oauth/delegated-use.js";
import { oauthHttpOptions } from "./oauth/discovery.js";
import {
  type OAuthClientRecord,
  OAuthReconnectRequired,
  type OAuthStore,
  type OAuthTokenRecord,
  OAuthTokens,
} from "./oauth/tokens.js";
import { injectionSecrets } from "./redact.js";

export {
  type AuthInjection,
  type ConnectorAuth,
  CredentialMissing,
  type CredentialOwner,
  clearAccountCredentials,
  connectorCredentialExists,
  isOAuth,
  type OAuthAuth,
  type Ownership,
  type StaticAuth,
  type StaticSecret,
} from "./credentials/types.js";

const NAMESPACE = CREDENTIALS_NAMESPACE;

/**
 * Connector credentials: envelope-encrypted in `capybara.secrets` and decrypted only when building
 * auth injections. OAuth connector tokens live here too (personal / org keys, same as static
 * credentials), and OAuth clients live under the org-level `:client` key; refresh logic is in
 * `oauth/tokens.ts` (Redis-locked, timeouts and local HTTP policy from config). Writes and deletes
 * run on the context's handle (`KernelDb`): inside a caller's `@Transactional` they join its
 * transaction (they live and die with the connector row and audit).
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

  /** Reads one JSON credential; returns null if missing or corrupted (without logging content). */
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

  /** Registers OAuth client and token secrets for log redaction (logger keeps values >= 12 chars). */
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
   * Validates credential shape and ownership for the auth method (`validation_failed` carries
   * only paths and English messages, never values). Used during connector creation before persisting.
   */
  validate(
    auth: ConnectorAuth,
    owner: CredentialOwner,
    value: unknown,
  ): asserts value is StaticSecret {
    validateStaticCredential(auth, owner, value);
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

  /** Deletes all credentials of a connector (org credential and all personal credentials). */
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

  /** Deletes all personal credentials of an account in the org; see {@link clearAccountCredentials}. */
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
    return collectConnectorCheckMaterial(rows, connectorId, (key) =>
      this.readJson(orgId, key, connectorId),
    );
  }

  /** Checks only whether the credential matching `auth.ownership` exists (no decryption); `none` is always connected. */
  async status(
    orgId: string,
    connectorId: string,
    auth: ConnectorAuth,
    accountId: string,
  ): Promise<"connected" | "missing"> {
    if (auth.type === "none") return "connected";
    const key = statusKey(connectorId, auth, accountId);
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
    return preparePersonalUse(
      {
        db: this.db.db,
        extensions: this.extensions,
        oauthClient: (o, c) => this.oauthClient(o, c),
        recordPersonalUse: (o, a, c, op, d) => this.recordPersonalUse(o, a, c, op, d),
      },
      orgId,
      connectorId,
      auth,
      owner,
      use,
    );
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

  /** Returns the headers / query params to inject for this request; throws CredentialMissing if absent. */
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
      // Decrypted ciphertext is not valid JSON: treat as missing without logging content.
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
   * Called when a connector receives 401 (`stale` is the injection used for that request): OAuth
   * connectors force-refresh under the refresh lock so the next `injection()` returns a new token;
   * a rejected refresh deletes the credential and throws CredentialMissing. No-op for static auth.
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
      const staticPair = await this.readStaticGitPair(
        orgId,
        connectorId,
        auth,
        owner,
        username,
        personal?.staticAudience,
      );
      user = staticPair.user;
      password = staticPair.password;
    }
    const header = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    this.log.addOrgSecrets(injectionSecrets({ headers: { Authorization: header } }));
    await personal?.finish();
    return header;
  }

  private async readStaticGitPair(
    orgId: string,
    connectorId: string,
    auth: Exclude<ConnectorAuth, { type: "none" } | { type: "headers" } | OAuthAuth>,
    owner: CredentialOwner,
    defaultUser: string,
    expectedAudience: string | undefined,
  ): Promise<{ user: string; password: string }> {
    const missing = () => new CredentialMissing(connectorId, auth.ownership);
    const value = (await this.readJson(orgId, keyOf(connectorId, owner), connectorId)) as Partial<{
      token: unknown;
      username: unknown;
      password: unknown;
      audience: string;
    }> | null;
    if (value === null || typeof value !== "object") throw missing();
    if (expectedAudience !== undefined && value.audience !== expectedAudience) {
      throw new CredentialMissing(connectorId, "personal", "credential.reconnect_required");
    }
    if (auth.type === "basic") {
      if (typeof value.username !== "string" || typeof value.password !== "string") {
        throw missing();
      }
      return { user: value.username, password: value.password };
    }
    if (typeof value.token !== "string" || value.token === "") throw missing();
    return { user: defaultUser, password: value.token };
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

  /** Maps OAuth reconnect errors to CredentialMissing (personal ones become connection_required). */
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
   * Builds an auth injection from a credential value without reading the database, and registers
   * its secret forms for log redaction. Used during connector creation with an unsaved credential.
   * Throws CredentialMissing when required fields are absent.
   */
  injectionFor(connectorId: string, auth: ConnectorAuth, secret: StaticSecret): AuthInjection {
    const inj = this.build(connectorId, auth, secret);
    // Expand the same secret forms used for tool-result redaction (bearer tokens, Basic decoded
    // pairs, percent-encoded forms); the logger keeps values >= 12 chars.
    this.log.addOrgSecrets(injectionSecrets(inj));
    return inj;
  }

  private build(connectorId: string, auth: ConnectorAuth, secret: StaticSecret): AuthInjection {
    return buildAuthInjection(connectorId, auth, secret);
  }
}
