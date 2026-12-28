import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KERNEL_VERSION } from "../../version.js";
import { E2bTemplateConfig } from "./config.js";
import { E2B_RECIPE_DIGEST } from "./recipe.js";
import { templateState } from "./state.js";

@Injectable()
export class E2bTemplateStatus {
  constructor(
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(E2bTemplateConfig) private readonly config: E2bTemplateConfig,
  ) {}
  // Keep the deployment lock through both reads so the alias and phase agree.
  @Transactional()
  async get() {
    const { alias, reason, configVersion, endpointDigest } = await this.config.availability();
    const builds = this.db.db.selectFrom("device_e2b_template_builds");
    const latest = await builds
      .select([
        "id",
        "alias",
        "phase",
        "step",
        sql<boolean>`deadline_at <= clock_timestamp()`.as("expired"),
        "failure",
        "created_at",
        "updated_at",
        "recipe_digest",
        "recipe_release",
        "config_version",
        "endpoint_digest",
      ])
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
    const installed = alias
      ? await builds
          .select(["recipe_digest", "recipe_release"])
          .where("phase", "=", "applied")
          .where("alias", "=", alias)
          .where("endpoint_digest", "=", endpointDigest ?? "")
          .executeTakeFirst()
      : undefined;
    if (latest?.expired && ["requested", "submitted", "building"].includes(latest.phase)) {
      latest.phase = "failed";
      latest.failure = "timeout";
    }
    const state =
      latest?.step === "apply" && !latest.expired
        ? "building"
        : templateState(
            alias,
            latest?.phase,
            installed ? installed.recipe_digest === E2B_RECIPE_DIGEST : undefined,
          );
    const stale =
      latest?.phase === "ready" &&
      (latest.config_version !== configVersion ||
        latest.endpoint_digest !== endpointDigest ||
        latest.recipe_digest !== E2B_RECIPE_DIGEST);
    let resolvedState: "unavailable" | "outdated" | typeof state = state;
    if (reason) resolvedState = "unavailable";
    else if (stale) resolvedState = "outdated";
    return {
      state: resolvedState,
      unavailable: reason,
      alias,
      release: installed?.recipe_release ?? null,
      currentRelease: KERNEL_VERSION,
      latest: latest
        ? {
            id: latest.id,
            release: latest.recipe_release,
            alias: latest.alias,
            phase: latest.phase,
            failure: latest.failure,
            createdAt: latest.created_at.toISOString(),
            updatedAt: latest.updated_at.toISOString(),
          }
        : null,
    } as const;
  }
}
