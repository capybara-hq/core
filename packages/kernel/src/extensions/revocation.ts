import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { auditBrowserKilled } from "../audit/full-access.js";
import {
  BROWSER_FULL_ACCESS_KEY,
  browserKilledBy,
  type ClientKillExposureJobData,
  type ClientKillNotificationJobData,
  clientKillJobId,
  clientKillNotificationJobId,
  servesBrowser,
} from "../client/browser-kill.js";
import {
  CLIENT_KILL_EXPOSURE_JOB,
  CLIENT_KILL_EXPOSURE_QUEUE,
  CLIENT_KILL_NOTIFICATION_JOB,
} from "../client/kill-exposure-queue.js";
import {
  type BrowserKillSnapshot,
  captureBrowserKill,
  storeBrowserKillSnapshot,
} from "../client/kill-snapshot.js";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { ExtensionHost } from "./host.js";
import {
  ExtensionRevisionGrants,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";
import { type RevocationView, revocationView, unrevocableKeys } from "./revocation-leases.js";

export {
  classifyKey,
  type KeyClass,
  type LeaseState,
  PermissionLease,
  RevisionLeases,
  type RevocationView,
  realmAfterRevocation,
  revocationView,
} from "./revocation-leases.js";

/**
 * Revoking revision grants (extension permission model spec 2026-12-04, "Revocation, audit and
 * people"; plan task 1.3e).
 *
 * The grant state and its audit change in one transaction; the store's write advances the grant
 * epoch in the same transaction (the grant tables' triggers of migration 0235). After the commit
 * this replica fences
 * its leases of the plugin at once (the local fence) and publishes {@link GRANT_REVOKED_TOPIC} to
 * the others. The hint is only the fast path: a replica that misses it sees the epoch change and
 * revalidates its leases within the 5 s bound (`grant-epoch.ts`).
 *
 * On each replica the leases (enforced from plan task 1.5a):
 * - withdraw the registrations of revoked registration keys (routes, tools, providers, hooks,
 *   views, setup checks); a revoked policy hook stays registered and denies, so a required
 *   policy mount fails closed until the admin disables the extension;
 * - refuse `ctx` operations of revoked capability keys with `ExtensionPermissionError` and abort
 *   the handles that relied on them; unaffected keys keep serving;
 * - for revoked server full access, refuse the in-process generation's `ctx` and converge: the
 *   generation is unloaded, and an isolated one starts when the remaining grant fits the sandbox
 *   (otherwise it waits for a new review).
 *
 * Plugin data stays; durable effects keep their delivery-time authority checks.
 */

/** The fan-out hint after a committed revocation: `{ plugin }`. Losing it is harmless. */
export const GRANT_REVOKED_TOPIC = "kernel.extensions.grant-revoked";

export interface RevocationActor {
  /** The acting account; null for the kernel or an operator command. */
  accountId: string | null;
  tokenId?: string;
  reason?: string;
  suspectedCompromise?: boolean;
}

export interface RevocationOutcome {
  grant: RevisionGrant;
  /** Keys withdrawn by this revocation (not already revoked or retired before). */
  withdrawn: string[];
  view: RevocationView;
}

@Injectable()
export class ExtensionRevocations {
  private unsubscribe: (() => Promise<void>) | undefined;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "fenceRevocation">,
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish" | "subscribe">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** A whole-grant revocation disables the extension's login. */
    @Inject(ExtensionDbLogins) private readonly dbLogins: Pick<ExtensionDbLogins, "desire">,
    /** The browser kill's fan-out to open pages (plan task 1.5b), owed in the revocation. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
  ) {}

  /**
   * Every replica takes the hints of the others (and its own, a no-op after the local fence).
   * Called by the kernel's start sequence (never in the CLI, which loads no extension).
   */
  async start(): Promise<void> {
    if (this.unsubscribe) return;
    try {
      this.unsubscribe = await this.bus.subscribe(GRANT_REVOKED_TOPIC, (payload) => {
        const plugin = (payload as { plugin?: unknown } | null)?.plugin;
        if (typeof plugin !== "string") return;
        this.fence(plugin);
      });
    } catch (err) {
      // the grant epoch still fences every lease within the bound
      this.log.warn("cannot subscribe to grant revocation hints", { err });
    }
  }

  async stop(): Promise<void> {
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    await unsubscribe?.().catch(() => {});
  }

  /**
   * Revokes keys of a revision's live grant (**Partially revoked** while others still serve). A
   * key no running surface can withdraw on its own (network, config, tables, embeds, dependencies,
   * client code, raw egress, migration warnings) is refused (`unknown_keys`): the Partially revoked
   * view never shows a still-serving key as withdrawn. Revoke the whole grant to take those away.
   */
  @Transactional()
  async revokeKeys(
    revision: RevisionIdentity,
    keys: readonly string[],
    by: RevocationActor,
  ): Promise<RevocationOutcome> {
    const unhonoured = unrevocableKeys(keys);
    if (unhonoured.length > 0) {
      throw new RevisionGrantError(
        "unknown_keys",
        `These keys cannot be revoked on their own; revoke the whole grant instead: ${unhonoured.join(", ")}`,
      );
    }
    const before = await this.lockLive(revision);
    const kill =
      keys.includes(BROWSER_FULL_ACCESS_KEY) && servesBrowser(before)
        ? await captureBrowserKill(this.kdb.db, before)
        : undefined;
    const after = await this.grants.revokeKeys(revision, keys, by.accountId);
    return this.record(before, after, by, kill);
  }

  /** Revokes a revision's live grant entirely: the revision is unloaded and waits for a new review. */
  @Transactional()
  async revoke(revision: RevisionIdentity, by: RevocationActor): Promise<RevocationOutcome> {
    const before = await this.lockLive(revision);
    const kill = servesBrowser(before) ? await captureBrowserKill(this.kdb.db, before) : undefined;
    const after = await this.grants.revoke(revision, by.accountId);
    return this.record(before, after, by, kill);
  }

  /** The newest grant of a revision with its withdrawn keys and serving surface. */
  async view(revision: RevisionIdentity): Promise<RevocationView | undefined> {
    const grant = await this.grants.get(revision);
    return grant ? revocationView(grant) : undefined;
  }

  /** The live grant, locked for this transaction so the audit diff matches the write. */
  private async lockLive(revision: RevisionIdentity): Promise<RevisionGrant> {
    await this.kdb.db
      .selectFrom("extension_revision_grants")
      .select("generation")
      .where("plugin", "=", revision.plugin)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .where("state", "in", ["approved", "partially_revoked"])
      .forNoKeyUpdate()
      .execute();
    const live = await this.grants.live(revision);
    if (live) return live;
    const newest = await this.grants.get(revision);
    throw newest
      ? new RevisionGrantError(
          "terminal",
          `The grant of ${revision.plugin}@${revision.version} is ${newest.state}`,
        )
      : new RevisionGrantError("not_found", `${revision.plugin}@${revision.version} has no grant`);
  }

  private async record(
    before: RevisionGrant,
    after: RevisionGrant,
    by: RevocationActor,
    kill: BrowserKillSnapshot | undefined,
  ): Promise<RevocationOutcome> {
    const was = new Set(revocationView(before).withdrawn);
    const view = revocationView(after);
    const withdrawn = view.withdrawn.filter((key) => !was.has(key));
    const { plugin, version, sha512 } = after.revision;
    await audit(this.kdb.db, {
      actorAccountId: by.accountId,
      ...(by.tokenId !== undefined && { actorTokenId: by.tokenId }),
      action: "extension.grant_revoked",
      target: plugin,
      detail: {
        plugin,
        version,
        sha512,
        generation: after.generation,
        previousState: before.state,
        state: after.state,
        keys: withdrawn,
        registrations: view.registrations.filter((key) => !was.has(key)),
        capabilities: view.capabilities.filter((key) => !was.has(key)),
        fullAccess: view.fullAccess,
        // the realms the grant reviewed: a full-access grant's revocation is surfaced in the orgs
        // it affects (plan task 1.4c, `audit/full-access.ts`)
        realms: after.realms,
        serving: view.serving,
        scope: after.approvalScope,
        purposesDigest: after.purposesDigest,
        reviewHash: after.reviewHash,
        publisherEvidence: after.publisherEvidence,
        ...(after.publisher !== null && { publisher: after.publisher }),
        ...(by.reason !== undefined && { reason: by.reason }),
      },
    });
    // Split mode: a whole-grant revocation disables the extension's login. No key withdraws
    // database use on its own (`ctx.db` needs no key, and table keys are revoked only with the
    // whole grant).
    if (after.state === "revoked") {
      await this.dbLogins.desire(plugin, "disabled");
    }
    if (browserKilledBy(before, after)) {
      if (kill === undefined) throw new Error("Browser kill snapshot missing for a serving grant");
      await this.killBrowser(after, by, kill);
    }
    afterCommit(async () => {
      // The local fence first: this replica revalidates its leases of the plugin at once.
      await this.host
        .fenceRevocation(plugin)
        .catch((err: unknown) => this.log.warn("grant revocation fence failed", { plugin, err }));
      try {
        await this.bus.publish(GRANT_REVOKED_TOPIC, { plugin });
      } catch (err) {
        this.log.warn("cannot publish a grant revocation hint; the grant epoch fences replicas", {
          plugin,
          err,
        });
      }
    });
    return { grant: after, withdrawn, view };
  }

  /**
   * The browser kill switch (plan task 1.5b, `client/browser-kill.ts`): the revision lost browser
   * full access, so its client code stops: the `extension.browser_killed` audit event (deployment
   * audit, copied into each affected org) and the fan-out job to open pages, both in this
   * transaction.
   */
  private async killBrowser(
    after: RevisionGrant,
    by: RevocationActor,
    snapshot: BrowserKillSnapshot,
  ): Promise<void> {
    const { plugin, version, sha512 } = after.revision;
    const detail = {
      plugin,
      version,
      sha512,
      generation: after.generation,
      ...(by.suspectedCompromise !== undefined && { suspectedCompromise: by.suspectedCompromise }),
    };
    const { id: snapshotId, affectedOrgIds } = await storeBrowserKillSnapshot(this.kdb.db, {
      ...detail,
      ...snapshot,
    });
    await auditBrowserKilled(
      this.kdb.db,
      {
        actorAccountId: by.accountId,
        ...(by.tokenId !== undefined && { actorTokenId: by.tokenId }),
        target: plugin,
        detail: {
          ...detail,
          state: after.state,
          keys: [BROWSER_FULL_ACCESS_KEY],
          realms: after.realms,
        },
      },
      affectedOrgIds,
    );
    if (snapshot.builds.length > 0) {
      const jobId = clientKillNotificationJobId(detail);
      if (affectedOrgIds.length > 0) {
        // org-filter: deployment-wide targets for the notification of one revoked revision.
        await asPlatform("Record the browser kill notification audience", () =>
          this.kdb.db
            .insertInto("extension_kill_notification_orgs")
            .values(affectedOrgIds.map((org_id) => ({ job_id: jobId, org_id })))
            .execute(),
        );
      }
      await this.outbox.add<ClientKillNotificationJobData>({
        queue: CLIENT_KILL_EXPOSURE_QUEUE,
        name: CLIENT_KILL_NOTIFICATION_JOB,
        jobId,
        data: { plugin, version, sha512, generation: after.generation, builds: snapshot.builds },
      });
    }
    await this.outbox.add<ClientKillExposureJobData>({
      queue: CLIENT_KILL_EXPOSURE_QUEUE,
      name: CLIENT_KILL_EXPOSURE_JOB,
      jobId: `exposure-v1-${clientKillJobId(detail)}`,
      data: { snapshotId },
    });
  }

  private fence(plugin: string): void {
    void this.host
      .fenceRevocation(plugin)
      .catch((err: unknown) => this.log.warn("grant revocation fence failed", { plugin, err }));
  }
}
