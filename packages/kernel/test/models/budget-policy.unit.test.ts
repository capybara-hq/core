import { describe, expect, it } from "vitest";
import { ModelBudgetSchema, resolveModelBudgets } from "../../src/models/budget-policy.js";

describe("monthly model budget policy", () => {
  const spend = (amount: string, currency = "USD") => ({ amount, currency });
  it("inherits each constraint independently and applies ceilings without losing precision", () => {
    const platform = {
      orgCeiling: { spend: spend("9007199254740993.01") },
      memberDefault: { tokens: 15, spend: spend("2") },
      memberCeiling: { tokens: 10 },
    };
    const raw = {
      modelBudgets: { org: { spend: spend("9007199254740993.02") }, memberDefault: { tokens: 8 } },
      memberModelBudgets: { alice: { spend: spend("0") } },
    };
    expect(resolveModelBudgets(platform, raw, "alice")).toEqual({
      org: platform.orgCeiling,
      member: { tokens: 8, spend: spend("0") },
    });
    expect(resolveModelBudgets(platform, raw, "bob").member).toEqual({
      tokens: 8,
      spend: spend("2"),
    });
    expect(resolveModelBudgets({}, {}).org).toEqual({});
  });
  it("preserves token constraints when spend and ceiling currencies disagree", () => {
    expect(
      resolveModelBudgets(
        { orgCeiling: { spend: spend("2") } },
        {
          modelBudgets: { org: { tokens: 0, spend: spend("1", "EUR") } },
        },
      ).org,
    ).toMatchObject({ tokens: 0, currencyConflict: true });
  });
  it("rejects unsafe token and monetary inputs and unreadable stored policy", () => {
    for (const value of [
      { tokens: 2 ** 53 },
      { tokens: -1 },
      { spend: spend("1e2") },
      { spend: { amount: 0.2, currency: "USD" } },
    ]) {
      expect(ModelBudgetSchema.safeParse(value).success).toBe(false);
    }
    expect(() => resolveModelBudgets({}, { modelBudgets: { org: { tokens: "12" } } })).toThrow();
  });
});
