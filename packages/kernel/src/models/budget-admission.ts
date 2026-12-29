import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { Cacheable } from "../infra/cache/cacheable.decorator.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { readStoredOrgSettings } from "../orgs/settings.service.js";
import { currentExecutionClaim } from "../runtime/run-execution.js";
import { runPrincipalAccount } from "../runtime/run-principal.js";
import { readSettledModelUsage, type SettledUsageTotals } from "./budget-counters.js";
import {
  compareBudgetAmounts,
  type ModelBudget,
  orgModelBudgetCacheKey,
  PLATFORM_MODEL_BUDGET_CACHE_KEY,
  readPlatformModelBudgets,
  resolveModelBudgets,
} from "./budget-policy.js";

export type ModelBudgetSite = { conversationId: string; runId?: string } | { evalRunId: string };

export interface ModelBudgetErrorDetail {
  scope?: "org" | "member";
  constraint?: "tokens" | "spend";
  resetAt?: string;
}

export class ModelBudgetRefused extends ApiError {
  constructor(
    code: "model.budget_exceeded" | "model.budget_currency_mismatch" | "model.budget_unavailable",
    message: string,
    readonly budgetDetail?: ModelBudgetErrorDetail,
  ) {
    super(code, message, budgetDetail ? [budgetDetail] : undefined);
  }
}

/** The account comes only from rows resolved by the kernel or its own invocation claim. */
export async function readModelBudgetAccount(
  db: KernelSchemaDb,
  orgId: string,
  site?: ModelBudgetSite,
): Promise<string | null> {
  const claim = currentExecutionClaim();
  let source = site;
  if (!(site && "evalRunId" in site) && claim?.orgId === orgId) {
    source = claim;
  }
  if (!source) return null;
  if ("evalRunId" in source) {
    const evalRun = await db
      .selectFrom("eval_runs")
      .select("created_by")
      .where("id", "=", source.evalRunId)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    return evalRun.created_by;
  }
  if (source.runId) {
    const run = await db
      .selectFrom("runs")
      .innerJoin("conversations", "conversations.id", "runs.conversation_id")
      .select([
        "runs.id",
        "runs.budget_run_id",
        "runs.trigger_account_id",
        "runs.compact_origin",
        "conversations.kind",
      ])
      .where("runs.id", "=", source.runId)
      .where("runs.conversation_id", "=", source.conversationId)
      .where("conversations.org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    return (await runPrincipalAccount(db, run, run.kind)) ?? null;
  }
  const conversation = await db
    .selectFrom("conversations")
    .select("account_id")
    .where("id", "=", source.conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  return conversation.account_id;
}

function hasBudget(budget: ModelBudget): boolean {
  return (
    budget.tokens !== undefined || budget.spend !== undefined || budget.currencyConflict === true
  );
}

function hasMemberOverrides(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || !("memberModelBudgets" in raw)) return false;
  return Object.keys(raw.memberModelBudgets ?? {}).length > 0;
}

function enforce(
  scope: "org" | "member",
  budget: ModelBudget,
  total: SettledUsageTotals,
  currency: string,
  resetAt: string,
): void {
  if (budget.currencyConflict || (budget.spend && budget.spend.currency !== currency)) {
    throw new ModelBudgetRefused(
      "model.budget_currency_mismatch",
      "The configured spend budget uses a different currency from model pricing. Ask an organization or platform administrator to align the currencies before retrying.",
      { scope, constraint: "spend" },
    );
  }
  let constraint: "tokens" | "spend" | undefined;
  if (budget.tokens !== undefined && BigInt(total.tokens) >= BigInt(budget.tokens)) {
    constraint = "tokens";
  } else if (
    budget.spend &&
    compareBudgetAmounts(total.amounts[budget.spend.currency] ?? "0", budget.spend.amount) >= 0
  ) {
    constraint = "spend";
  }
  if (constraint) {
    const who = scope === "org" ? "organization" : "member";
    throw new ModelBudgetRefused(
      "model.budget_exceeded",
      `The monthly ${who} ${constraint === "tokens" ? "token" : "spend"} budget has been reached. Wait until ${resetAt} UTC or ask an organization administrator to change the budget.`,
      { scope, constraint, resetAt },
    );
  }
}

@Injectable()
export class ModelBudgetAdmission {
  constructor(
    @Inject(CacheService) readonly cacheService: CacheService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  @Cacheable({ key: PLATFORM_MODEL_BUDGET_CACHE_KEY, ttl: 30 })
  private readPlatformPolicy() {
    return readPlatformModelBudgets(this.db.db, { strict: true });
  }

  @Cacheable({ key: orgModelBudgetCacheKey("#{0}"), ttl: 30, cacheNull: true })
  private async readOrgPolicy(orgId: string) {
    return (await readStoredOrgSettings(this.db.db, orgId)) ?? null;
  }

  async check(orgId: string, site?: ModelBudgetSite): Promise<void> {
    try {
      const [platform, raw] = await Promise.all([
        this.readPlatformPolicy(),
        this.readOrgPolicy(orgId),
      ]);
      const defaults = resolveModelBudgets(platform, raw);
      const accountId =
        hasBudget(defaults.member) || hasMemberOverrides(raw)
          ? await readModelBudgetAccount(this.db.db, orgId, site)
          : null;
      const { org, member } =
        accountId === null ? defaults : resolveModelBudgets(platform, raw, accountId);
      const memberApplies = accountId !== null && hasBudget(member);
      if (!hasBudget(org) && !memberApplies) return;
      const totals = await readSettledModelUsage(
        this.db.db,
        orgId,
        memberApplies ? accountId : null,
        new Date(),
      );
      enforce("org", org, totals.org, totals.priceCurrency, totals.resetAt);
      if (memberApplies) {
        if (!totals.member) throw new Error("Member usage totals were missing");
        enforce("member", member, totals.member, totals.priceCurrency, totals.resetAt);
      }
    } catch (error) {
      if (error instanceof ModelBudgetRefused) throw error;
      this.log.warn("could not check model budget", { orgId, err: error });
      throw new ModelBudgetRefused(
        "model.budget_unavailable",
        "Model usage budgets could not be checked. Try again later or ask an administrator to check model usage accounting.",
      );
    }
  }
}
