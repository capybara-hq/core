import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { enabledExtensionsByOrg } from "../extensions/enabled.js";
import { effectiveKeys, fullAccessKey, type RevisionGrant } from "../extensions/revision-grants.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { orgUiTopic, PLATFORM_UI_TOPIC } from "../ui/registry.js";
import { BrowserKillExposures } from "./kill-exposures.service.js";
import { clientBuildsForRevision } from "./kill-snapshot.js";

/**
 * The browser kill switch (extension permission model spec 2026-12-04, "Revocation, audit and
 * people"; plan task 1.5b).
 *
 * Client code runs in the browser with browser full access (`execution.full-access:browser`; no
 * isolated client realm exists yet). A revocation that takes that key away from a revision (the
 * whole grant revoked, or the key revoked alone) **kills** the revision's client code:
 *
 * - the revocation's transaction writes the `extension.browser_killed` audit event (surfaced in
 *   every affected org by `audit/full-access.ts`) and owes a versioned exposure job;
 * - the job publishes a {@link ClientKillBusMessage} on `org-ui.<orgId>` for every org where the
 *   plugin is on and on `platform-ui`; each replica's UI streams turn it into the SSE frame
 *   `event: client-kill` ({@link clientKillFrame}), bound to the plugin, the revision digest
 *   (`sha512`), the grant generation and the revision's client builds (package sha256s). An open
 *   page running one of those builds disables the plugin and reloads;
 * - the shell reads and the delivery route (`ClientAccess`) stop serving a killed build in the same
 *   PostgreSQL query they already run per request ({@link killedBuildCondition}), so a reload, a
 *   reconnect's set read or a navigation never loads the revoked code again;
 * - the kernel bridge client code calls (a component's `ui/query` and actions) checks the
 *   revision's browser full access through the instance's permission lease, on the grant epoch:
 *   refused within the 5 s bound, failing closed when the epoch cannot be read.
 *
 * JavaScript that already ran cannot be unloaded: only the page reload discards it.
 */

/** The full-access key whose loss kills a revision's client code. */
export const BROWSER_FULL_ACCESS_KEY = fullAccessKey("browser");

/** The outbox job (queue `cap-kernel-maintenance`) that fans the kill out to open pages. */
export const CLIENT_KILL_JOB = "client-kill";

/** The data of a {@link CLIENT_KILL_JOB} job: the killed revision and its grant generation. */
export interface ClientKillJobData {
  plugin: string;
  version: string;
  sha512: string;
  generation: number;
}

export interface ClientKillNotificationJobData extends ClientKillJobData {
  builds: string[];
}

export interface ClientKillExposureJobData {
  snapshotId: string;
}

/** The deterministic job id (no `:`): one fan-out per killed grant generation. */
export const clientKillJobId = (
  d: Pick<ClientKillJobData, "plugin" | "version" | "sha512" | "generation">,
): string => `client-kill-${d.plugin}-${d.sha512.slice(0, 32)}-${d.generation}`;

/** The revision-bound id of a notification job and its stored organization audience. */
export const clientKillNotificationJobId = (data: ClientKillJobData) =>
  `notify-v1-${clientKillJobId(data)}`;

/** The kill message on the UI bus topics (`org-ui.<orgId>`, `platform-ui`). */
export interface ClientKillBusMessage {
  kind: "client-kill";
  plugin: string;
  sha512: string;
  generation: number;
  /** The client builds (package sha256s) of the killed revision. */
  builds: string[];
}

/** Whether a bus message is a kill message (messages come from other replicas: check the shape). */
export function isClientKillBusMessage(m: unknown): m is ClientKillBusMessage {
  if (typeof m !== "object" || m === null) return false;
  const x = m as Record<string, unknown>;
  return (
    x.kind === "client-kill" &&
    typeof x.plugin === "string" &&
    typeof x.sha512 === "string" &&
    typeof x.generation === "number" &&
    Array.isArray(x.builds) &&
    x.builds.every((b) => typeof b === "string")
  );
}

/** The SSE frame `event: client-kill`, data `{ plugin, sha512, generation, builds }`. */
export const clientKillFrame = (m: ClientKillBusMessage): string =>
  `event: client-kill\ndata: ${JSON.stringify({
    plugin: m.plugin,
    sha512: m.sha512,
    generation: m.generation,
    builds: m.builds,
  })}\n\n`;

/** Whether a grant (its newest generation) still lets the revision's client code run. */
export const servesBrowser = (
  g: Pick<RevisionGrant, "state" | "keys" | "disabledKeys" | "retiredKeys">,
) =>
  (g.state === "approved" || g.state === "partially_revoked") &&
  effectiveKeys(g).includes(BROWSER_FULL_ACCESS_KEY);

/**
 * Whether a revocation (the live grant before, the grant after) killed the revision's client code:
 * the grant reviewed browser full access, served it before and no longer does.
 */
export function browserKilledBy(before: RevisionGrant, after: RevisionGrant): boolean {
  return (
    after.keys.includes(BROWSER_FULL_ACCESS_KEY) && servesBrowser(before) && !servesBrowser(after)
  );
}

/**
 * The SQL condition "the client build of package `p` is killed": the newest grant generation of
 * its revision reviewed browser full access and no longer serves it (revoked as a whole, or the
 * key revoked). A revision with no grant, or whose newest generation was reviewed again, is not
 * killed; a retired grant is not a revocation. `p` is the `extension_packages` alias.
 */
export const killedBuildCondition = (p: string) => {
  const pkg = sql.table(p);
  return sql<boolean>`exists (
    select 1 from (
      select g.state, g.keys, g.disabled_keys
      from capybara.extension_revision_grants g
      where g.plugin = ${pkg}.name and g.version = ${pkg}.version and g.sha512 = ${pkg}.sha512
      order by g.generation desc
      limit 1
    ) as newest
    where newest.keys @> ${JSON.stringify([BROWSER_FULL_ACCESS_KEY])}::jsonb
      and (
        newest.state = 'revoked'
        or newest.disabled_keys @> ${JSON.stringify([BROWSER_FULL_ACCESS_KEY])}::jsonb
      )
  )`;
};

/**
 * Publishes legacy notification jobs and versioned browser kill exposure jobs to the UI streams of every org where the plugin is on and to the platform stream. Publishing twice
 * is harmless: a page reloads at most once per kill, and a page already reloaded no longer runs
 * the build.
 */
@Injectable()
export class ClientKillJob {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info">,
    @Inject(BrowserKillExposures) private readonly exposures: BrowserKillExposures,
  ) {}

  async run(data: ClientKillJobData): Promise<void> {
    const db = this.db.db;
    const builds = await clientBuildsForRevision(db, data)
      .select("b.package_sha256 as id")
      .orderBy("b.package_sha256")
      .execute();
    // org-filter: deployment-wide reach for notification jobs from before exposure reports.
    const orgs = await asPlatform("Fan out a notification-only browser kill", () =>
      db
        .selectFrom(enabledExtensionsByOrg(db, [data.plugin]).as("en"))
        .select("en.org_id")
        .orderBy("en.org_id")
        .execute(),
    );
    await this.publish(
      data,
      builds.map(({ id }) => id),
      orgs.map(({ org_id }) => org_id),
    );
  }

  async runNotification(data: ClientKillNotificationJobData): Promise<void> {
    const jobId = clientKillNotificationJobId(data);
    // org-filter: deployment-wide audience captured while the grant still admitted these orgs.
    await asPlatform("Send the browser kill notification", async () => {
      const orgs = await this.db
        .selectFrom("extension_kill_notification_orgs as target")
        .innerJoin("orgs as o", "o.id", "target.org_id")
        .select("target.org_id")
        .where("target.job_id", "=", jobId)
        .where("o.deleted_at", "is", null)
        .orderBy("target.org_id")
        .execute();
      await this.publish(
        data,
        data.builds,
        orgs.map(({ org_id }) => org_id),
      );
      await this.removeNotificationTargets(jobId);
    });
  }

  @Transactional()
  private async removeNotificationTargets(jobId: string): Promise<void> {
    // org-filter: deployment-wide delete of delivery targets for this completed notification.
    await asPlatform("Remove delivered browser kill targets", () =>
      this.db.deleteFrom("extension_kill_notification_orgs").where("job_id", "=", jobId).execute(),
    );
  }

  async runExposure({ snapshotId }: ClientKillExposureJobData): Promise<void> {
    // org-filter: deployment-wide lookup of a pending exposure by its opaque snapshot id.
    await asPlatform("Consume a browser kill snapshot", async () => {
      const row = await this.db
        .selectFrom("extension_kill_snapshots")
        .select("evidence")
        .where("id", "=", snapshotId)
        .executeTakeFirst();
      if (row === undefined) return;
      await this.exposures.record(row.evidence, snapshotId);
    });
  }

  private async publish(
    data: ClientKillJobData,
    builds: string[],
    orgIds: string[],
  ): Promise<void> {
    if (builds.length === 0) return;
    const message: ClientKillBusMessage = {
      kind: "client-kill",
      plugin: data.plugin,
      sha512: data.sha512,
      generation: data.generation,
      builds,
    };
    for (const orgId of orgIds) await this.bus.publish(orgUiTopic(orgId), message);
    await this.bus.publish(PLATFORM_UI_TOPIC, message);
    this.log.info("browser kill published", {
      plugin: data.plugin,
      generation: data.generation,
      orgs: orgIds.length,
    });
  }
}
