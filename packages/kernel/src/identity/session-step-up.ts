import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { audit } from "./audit.js";
import { ExternalIdentities, identityPlugin } from "./external.js";
import { LoginSourcesService } from "./login-sources.js";
import { verifyPassword } from "./passwords.js";
import type { UserPrincipal } from "./principal.js";

type BrowserSession = Extract<UserPrincipal, { via: "session" }>;
type ReauthMethod = "password" | "sso";

const browserRequired = () =>
  new ApiError("auth.reauth_browser_required", "Sign in again through your browser to continue");

/** Session freshness for durable credential issuance, shared by both authentication methods. */
@Injectable()
export class SessionStepUp {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExternalIdentities) private readonly external: ExternalIdentities,
    @Inject(LoginSourcesService) private readonly sources: LoginSourcesService,
  ) {}

  async requireRecent(
    user: UserPrincipal,
    { browserOnly = false }: { browserOnly?: boolean } = {},
  ): Promise<Date> {
    const session = await this.session(user);
    if (browserOnly && session.source !== "browser") throw browserRequired();
    if (session.recent) return session.authenticated_at;
    const methods: string[] = [];
    if (session.source === "browser") {
      if (await this.passwordHash(user.account.id)) methods.push("password");
      methods.push(...(await this.ssoMethods(user.account.id)));
    }
    const message =
      session.source === "app"
        ? "Sign in again through your browser to issue credentials from this app"
        : "Verify your identity again before issuing credentials. Use POST /api/v1/auth/reauth with your password, or sign in again.";
    throw new ApiError("auth.reauth_required", message, [{ methods }]);
  }

  async requirePassword(user: UserPrincipal): Promise<string> {
    await this.requireBrowser(user);
    const hash = await this.passwordHash(user.account.id);
    if (hash === undefined) {
      throw new ApiError(
        "auth.reauth_password_unavailable",
        "Verify your identity using single sign-on",
      );
    }
    return hash;
  }

  async verifyPassword(user: UserPrincipal, password: string, hash: string): Promise<void> {
    if (!(await verifyPassword(hash, password))) {
      throw new ApiError("auth.invalid_credentials", "Current password is incorrect");
    }
    this.assertSession(user);
    await this.stamp(user.sessionId, user.account.id, { method: "password", hash });
  }

  async requireSso(user: UserPrincipal, plugin: string): Promise<void> {
    await this.requireBrowser(user);
    if (!(await this.ssoMethods(user.account.id)).includes(plugin)) {
      throw new ApiError("sso.session_mismatch", "Choose a sign-in method linked to this account");
    }
  }

  async verifySso(
    sessionId: string,
    accountId: string,
    identity: { source: string; externalId: string },
  ): Promise<void> {
    await this.stamp(sessionId, accountId, { method: "sso", ...identity });
  }

  async record(accountId: string, method: ReauthMethod, succeeded: boolean): Promise<void> {
    await audit(this.db.db, {
      actorAccountId: accountId,
      action: "account.reauthenticated",
      detail: { method, succeeded },
    });
  }

  private async requireBrowser(user: UserPrincipal): Promise<void> {
    const session = await this.session(user);
    if (session.source !== "browser") throw browserRequired();
  }

  private assertSession(user: UserPrincipal): asserts user is BrowserSession {
    if (user.via !== "session") {
      throw new ApiError("auth.session_required", "This endpoint requires a web session");
    }
  }

  private async session(
    user: UserPrincipal,
  ): Promise<{ source: "browser" | "app"; authenticated_at: Date; recent: boolean }> {
    this.assertSession(user);
    const seconds = this.config.get().auth.stepUpMaxAgeSeconds;
    const session = await this.db
      .selectFrom("sessions")
      .select([
        "source",
        "authenticated_at",
        sql<boolean>`authenticated_at >= now() - make_interval(secs => ${seconds})`.as("recent"),
      ])
      .where("account_id", "=", user.account.id)
      .where("id", "=", user.sessionId)
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`)
      .executeTakeFirst();
    if (!session) throw new ApiError("auth.session_revoked", "Session is no longer active");
    return session;
  }

  private async passwordHash(accountId: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom("local_passwords")
      .select("password_hash")
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return row?.password_hash;
  }

  private async ssoMethods(accountId: string): Promise<string[]> {
    const [linked, enabled] = await Promise.all([
      this.external.listForAccount(accountId),
      this.sources.enabled(),
    ]);
    const signInPlugins = new Set(
      linked.filter((row) => row.linkedVia !== "bind").map((row) => identityPlugin(row.source)),
    );
    return enabled.filter((entry) => signInPlugins.has(entry.plugin)).map((entry) => entry.plugin);
  }

  @Transactional()
  private async stamp(
    sessionId: string,
    accountId: string,
    proof:
      | { method: "password"; hash: string }
      | { method: "sso"; source: string; externalId: string },
  ): Promise<void> {
    const account = await this.db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .where("status", "=", "active")
      .where("erasure_requested", "=", false)
      .where("must_change_password", "=", false)
      .forShare()
      .executeTakeFirst();
    if (!account) throw new ApiError("auth.required", "Sign in again to continue");

    // Recheck the credential after holding the account lock. Identity unlink deletes its row
    // before taking the account lock, so this read uses MVCC without locking the identity row.
    const current =
      proof.method === "password"
        ? await this.db
            .selectFrom("local_passwords")
            .select("account_id")
            .where("account_id", "=", accountId)
            .where("password_hash", "=", proof.hash)
            .executeTakeFirst()
        : await this.db
            .selectFrom("identities")
            .select("account_id")
            .where("account_id", "=", accountId)
            .where("source", "=", proof.source)
            .where("external_id", "=", proof.externalId)
            .where((eb) => eb.or([eb("linked_via", "is", null), eb("linked_via", "!=", "bind")]))
            .executeTakeFirst();
    if (!current) {
      if (proof.method === "password") {
        throw new ApiError("auth.invalid_credentials", "Current password is incorrect");
      }
      throw new ApiError("sso.session_mismatch", "Use the identity linked to this account");
    }

    const updated = await this.db
      .updateTable("sessions")
      .set({ authenticated_at: sql<Date>`clock_timestamp()` })
      .where("id", "=", sessionId)
      .where("account_id", "=", accountId)
      .where("source", "=", "browser")
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning("id")
      .executeTakeFirst();
    if (!updated) throw new ApiError("auth.session_revoked", "Session is no longer active");
    await this.record(accountId, proof.method, true);
  }
}
