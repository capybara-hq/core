import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { type ExtensionUsageRow, readExtensionUsagePage } from "../extensions/isolated/usage.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { ExtensionUsageQuery } from "./overview.schemas.js";
import { ADMIN_USAGE_TIMINGS, type AdminUsageTimings } from "./usage.service.js";

type UsagePage = Omit<z.infer<typeof ExtensionUsageQuery>, "orgId">;

export interface ExtensionUsageReport extends UsagePage {
  orgId: string;
  from: string;
  total: number;
  items: (Omit<ExtensionUsageRow, "hour"> & { hour: string })[];
}

@Injectable()
export class ExtensionUsageService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Optional()
    @Inject(ADMIN_USAGE_TIMINGS)
    private readonly timings: Partial<AdminUsageTimings> = {},
  ) {}

  /** Both super-admin entry points narrow their platform scope before opening this snapshot. */
  async read(q: UsagePage): Promise<ExtensionUsageReport> {
    const scope = currentScope();
    if (scope?.kind !== "org") throw new ApiError("forbidden", "Select one organization");
    if (!Number.isSafeInteger((q.page - 1) * q.size)) {
      throw new ApiError("validation_failed", "The page offset exceeds the safe integer range");
    }
    try {
      return await this.snapshot(scope.orgId, q);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "57014") {
        throw new ApiError(
          "admin.usage_unavailable",
          "The extension usage query timed out. Try again later.",
        );
      }
      throw err;
    }
  }

  @Transactional({
    propagation: "requires_new",
    accessMode: "read only",
    isolationLevel: "repeatable read",
  })
  protected async snapshot(
    orgId: string,
    { to: end, page, size }: UsagePage,
  ): Promise<ExtensionUsageReport> {
    const db = this.db.db;
    const timeout = this.timings.statementTimeoutMs ?? 10_000;
    await sql`SELECT set_config('statement_timeout', ${String(timeout)}, true)`.execute(db);
    const org = await db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!org) throw new ApiError("org.not_found", "Organization not found");

    const to = new Date(end);
    const from = new Date(to.getTime() - 24 * 60 * 60 * 1000);
    const { total, items } = await readExtensionUsagePage(db, { orgId, from, to, page, size });
    return {
      orgId,
      from: from.toISOString(),
      to: to.toISOString(),
      page,
      size,
      total,
      items: items.map((row) => ({ ...row, hour: row.hour.toISOString() })),
    };
  }
}
