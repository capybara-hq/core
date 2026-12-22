import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { ExtensionHost } from "../../extensions/host.js";
import { audit } from "../../identity/audit.js";
import { SuperAdminLock } from "../../identity/super-admin.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { KERNEL_VERSION } from "../../version.js";
import { E2bTemplateConfig } from "./config.js";
import { E2B_RECIPE_DIGEST } from "./recipe.js";
import { advance, failed, recovery, type Transition } from "./steps.js";
import type { E2bTemplateBuild } from "./types.js";

const table = "device_e2b_template_builds";
const name = "e2b-template-build";
type Delivery = { id: string; attempt: number };
export class E2bTemplateUnavailableError extends ApiError {
  constructor() {
    super(
      "extension.e2b_template_unavailable",
      "Refresh the E2B template status and check the approved deployment config before trying again.",
    );
  }
}

@Injectable()
export class E2bTemplateBuilds {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "e2bEndpoint">,
    @Inject(E2bTemplateConfig) private readonly config: Pick<E2bTemplateConfig, "read" | "apply">,
  ) {}

  @Transactional()
  async request(
    requestedBy: string,
    actorTokenId?: string,
    detail?: Record<string, unknown>,
  ): Promise<E2bTemplateBuild> {
    await this.admins.lockAndAuthorize(requestedBy);
    const config = await this.config.read();
    if (!config) throw new E2bTemplateUnavailableError();
    // Even a delivery that exhausted its retries before claim must not block future clicks.
    const active = await this.db
      .selectFrom(table)
      .selectAll()
      .select(sql<boolean>`deadline_at <= clock_timestamp()`.as("expired"))
      .where((eb) =>
        eb.or([
          eb("phase", "in", ["requested", "submitted", "building"]),
          eb("step", "=", "apply"),
        ]),
      )
      .forUpdate()
      .executeTakeFirst();
    if (active) {
      if (!active.expired) return active;
      await this.update(active, active.step === "apply" ? { step: "done" } : failed("timeout"));
    }
    const prefix = `capybara-${E2B_RECIPE_DIGEST.slice(0, 12)}-`;
    const { count } = await this.db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll().as("count"))
      .where("alias", "like", `${prefix}%`)
      .executeTakeFirstOrThrow();
    const row = await this.db
      .insertInto(table)
      .values({
        id: randomUUID(),
        alias: prefix + (Number(count) + 1),
        recipe_digest: E2B_RECIPE_DIGEST,
        recipe_release: KERNEL_VERSION,
        endpoint_digest: config.endpointDigest,
        config_version: config.configVersion,
        requested_by: requestedBy,
        phase: "requested",
        step: "alias",
        template_id: null,
        build_id: null,
        failure: null,
        cursor_token: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.schedule(row, 0);
    await audit(this.db.db, {
      actorAccountId: requestedBy,
      ...(actorTokenId && { actorTokenId }),
      action: "extension.e2b_template_build_requested",
      target: row.id,
      detail: { ...detail, alias: row.alias, recipeDigest: row.recipe_digest },
    });
    return row;
  }

  private async schedule(row: E2bTemplateBuild, delay: number) {
    const { id, step, attempt } = row;
    const suffix = attempt === 0 ? "" : `-${step}-${attempt}`;
    await this.outbox.add({
      name,
      queue: MAINTENANCE_QUEUE_NAME,
      jobId: `${name}-${id}${suffix}`,
      data: { id, attempt },
      ...(delay > 0 && {
        runAt: new Date(Math.min(row.updated_at.getTime() + delay, row.deadline_at.getTime())),
      }),
    });
  }

  @Transactional()
  async apply(
    id: string,
    actor: string,
    actorTokenId?: string,
    detail?: Record<string, unknown>,
  ): Promise<E2bTemplateBuild> {
    await this.admins.lockAndAuthorize(actor);
    const row = await this.latest();
    if (
      !row ||
      row.id !== id ||
      row.phase !== "ready" ||
      !(await this.config.apply(row, actor, actorTokenId, detail))
    )
      throw new E2bTemplateUnavailableError();
    return this.update(row, { phase: "applied", step: "done" });
  }

  private latest() {
    return this.db
      .selectFrom(table)
      .selectAll()
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
  }

  private update(row: E2bTemplateBuild, transition: Transition) {
    return this.db
      .updateTable(table)
      .set({ ...transition, attempt: row.attempt + 1, updated_at: sql<Date>`clock_timestamp()` })
      .where("id", "=", row.id)
      .where("attempt", "=", row.attempt)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  // Claim before crossing the network. A crash leaves a delayed recovery delivery.
  // Successful settlement advances the attempt again, making recovery a no-op.
  @Transactional()
  private async claim({ id, attempt }: Delivery) {
    const row = await this.db
      .selectFrom(table)
      .selectAll()
      .select(sql<boolean>`deadline_at <= clock_timestamp()`.as("expired"))
      .where("id", "=", id)
      .where("attempt", "=", attempt)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.step === "done") return;
    if (row.step === "apply") {
      if (!row.expired) return row;
      await this.update(row, { step: "done" });
      return;
    }
    if (row.expired) {
      await this.update(row, failed("timeout"));
      return;
    }
    const claimed = await this.update(row, { step: recovery(row.step) });
    await this.schedule(claimed, 30000);
    return { ...row, attempt: claimed.attempt };
  }

  @Transactional()
  private async settle(row: E2bTemplateBuild, transition: Transition) {
    const current = await this.db
      .selectFrom(table)
      .select(sql<boolean>`deadline_at <= clock_timestamp()`.as("expired"))
      .where("id", "=", row.id)
      .where("attempt", "=", row.attempt)
      .forUpdate()
      .executeTakeFirst();
    if (!current) return;
    const next = await this.update(row, current.expired ? failed("timeout") : transition);
    if (next.step !== "done") await this.schedule(next, next.step === "poll" ? 3000 : 0);
  }

  @Transactional()
  private async applyRequested(row: E2bTemplateBuild) {
    // Match the lock order used by request and manual apply.
    await this.admins.lock();
    const latest = await this.latest();
    if (latest?.id !== row.id || latest.step !== "apply" || latest.attempt !== row.attempt) return;
    const applied =
      latest.requested_by !== null && (await this.config.apply(latest, latest.requested_by));
    await this.update(latest, { phase: applied ? "applied" : "ready", step: "done" });
  }

  async process(data: Delivery) {
    const row = await this.claim(data);
    if (!row) return;
    if (row.step === "apply") return this.applyRequested(row);
    const config = await this.config.read();
    // The config lock may have blocked past our recovery delivery or deadline.
    const current = await this.db
      .selectFrom(table)
      .select(sql<boolean>`deadline_at <= clock_timestamp()`.as("expired"))
      .where("id", "=", row.id)
      .where("attempt", "=", row.attempt)
      .executeTakeFirst();
    if (!current) return;
    if (current.expired) return this.settle(row, failed("timeout"));
    const transition =
      !config ||
      config.endpointDigest !== row.endpoint_digest ||
      config.configVersion !== row.config_version ||
      row.recipe_digest !== E2B_RECIPE_DIGEST
        ? failed("config_changed")
        : await advance(row, this.host.e2bEndpoint(), config.apiKey);
    await this.settle(row, transition);
  }
}
