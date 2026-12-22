import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { KERNEL_VERSION } from "../../version.js";
import { E2bTemplateConfig } from "./config.js";
import { E2B_RECIPE_DIGEST } from "./recipe.js";
import { templateState } from "./state.js";

@Injectable()
export class E2bTemplateStatus {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(E2bTemplateConfig) private readonly config: E2bTemplateConfig,
  ) {}
  async get() {
    const { alias, reason, configVersion, endpointDigest } = await this.config.availability();
    const builds = this.db.db.selectFrom("device_e2b_template_builds");
    const latest = await builds
      .select([
        "id",
        "alias",
        "phase",
        "failure",
        "created_at",
        "updated_at",
        "recipe_digest",
        "config_version",
        "endpoint_digest",
      ])
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
    const installed = alias
      ? await builds
          .select("recipe_digest")
          .where("phase", "=", "applied")
          .where("alias", "=", alias)
          .where("endpoint_digest", "=", endpointDigest ?? "")
          .executeTakeFirst()
      : undefined;
    const state = templateState(
      alias,
      latest?.phase,
      installed ? installed.recipe_digest === E2B_RECIPE_DIGEST : undefined,
    );
    const stale =
      latest?.phase === "ready" &&
      (latest.config_version !== configVersion ||
        latest.endpoint_digest !== endpointDigest ||
        latest.recipe_digest !== E2B_RECIPE_DIGEST);
    return {
      state: reason ? ("unavailable" as const) : stale ? ("outdated" as const) : state,
      unavailable: reason,
      alias,
      release: KERNEL_VERSION,
      latest: latest
        ? {
            id: latest.id,
            alias: latest.alias,
            phase: latest.phase,
            failure: latest.failure,
            createdAt: latest.created_at.toISOString(),
            updatedAt: latest.updated_at.toISOString(),
          }
        : null,
    };
  }
}
