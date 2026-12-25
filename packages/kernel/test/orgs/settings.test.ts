import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { COMPACTION_SETTINGS, readPromptSuggestions } from "../../src/identity/settings.js";
import { resolveModelBudgets } from "../../src/models/budget-policy.js";
import {
  effectivePromptSuggestions,
  invalidStoredDeviceNetwork,
  type OrgSettings,
  OrgSettingsPatchSchema,
  type OrgSettingsService,
  parseOrgSettings,
} from "../../src/orgs/settings.service.js";
import { DEVICES_NETWORK_SETTING } from "../../src/sandbox/device-sandbox-settings.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, orgSettingsFor, orgsFor } from "../helpers/identity.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let accountId: string;
let orgId: string;

const LIMITS = { cpu: 1, memoryMb: 2048 };
const settingsWith = (
  network: { mode?: "open" | "allowlist"; hosts?: string[] } = {},
): OrgSettingsService =>
  orgSettingsFor(db, () => ({
    sandbox: { limits: LIMITS },
    devices: { network },
    runtime: { memberRunConcurrency: 3 },
    attribution: {},
    platform: {},
    http: { publicUrl: undefined },
  }));

/** The platform's stored network choice. */
const storePlatformNetwork = (value: unknown) =>
  db
    .insertInto("deployment_settings")
    .values({ key: DEVICES_NETWORK_SETTING, value: JSON.stringify(value) })
    .execute();

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pg.url, 5);
  db = kernelDb(raw);
});

afterAll(async () => {
  await raw.destroy();
  await pg.stop();
});

beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.memberships, capybara.deployment_settings, capybara.audit_events",
  );
  const alice = await accountsFor(db).createLocal({
    login: "alice",
    password: "correct horse battery",
    displayName: "Alice",
  });
  accountId = alice.id;
  const org = await orgsFor(db).create({ name: "Acme" }, alice);
  orgId = org.id;
});

describe("organization retention", () => {
  it("requires a person to repair a blocked sweep even when the parsed policy looks unchanged", async () => {
    const s = settingsWith();
    await db
      .insertInto("deployment_settings")
      .values({ key: "retention", value: JSON.stringify({ conversationDays: 20 }) })
      .execute();
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ retention: { usageDays: "invalid" } }) })
      .where("id", "=", orgId)
      .execute();
    await s.update(orgId, { locale: "zh" }, accountId);
    await expect(s.effectiveRetention(orgId)).rejects.toThrow();
    for (const extra of [{}, { locale: "en" as const }]) {
      await expect(
        s.update(
          orgId,
          { ...extra, retention: { usageDays: null }, confirmRetentionShortening: true },
          accountId,
          "pat",
        ),
      ).rejects.toMatchObject({ code: "retention.confirmation_required" });
      expect((await s.get(orgId)).locale).toBe("zh");
    }
    await s.update(
      orgId,
      { retention: { usageDays: null }, confirmRetentionShortening: true },
      accountId,
    );
    expect((await s.effectiveRetention(orgId)).conversationDays).toBe(20);
  });

  it("inherits each platform limit and requires a person to shorten the effective period", async () => {
    const s = settingsWith();
    expect(await s.effectiveRetention(orgId)).toEqual({
      conversationDays: null,
      auditDays: null,
      usageDays: null,
    });
    await db
      .insertInto("deployment_settings")
      .values({
        key: "retention",
        value: JSON.stringify({ conversationDays: 20, auditDays: 40 }),
      })
      .execute();
    const patch = {
      retention: { conversationDays: 10 },
      confirmRetentionShortening: true as const,
    };
    await expect(s.update(orgId, { retention: patch.retention }, accountId)).rejects.toMatchObject({
      code: "retention.confirmation_required",
    });
    await expect(
      s.update(orgId, patch, accountId, undefined, undefined, { onlyNarrows: true }),
    ).rejects.toMatchObject({ code: "retention.confirmation_required" });
    await s.update(orgId, patch, accountId);
    expect(await s.effectiveRetention(orgId)).toEqual({
      conversationDays: 10,
      auditDays: 40,
      usageDays: null,
    });
    await expect(
      s.update(orgId, { retention: { auditDays: 41 } }, accountId),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await s.update(orgId, { retention: { conversationDays: null } }, accountId);
    expect((await s.effectiveRetention(orgId)).conversationDays).toBe(20);
  });
});

describe("organization model budgets", () => {
  it.each([{ org: { tokens: 22 } }, null])(
    "isolates malformed org budgets until an authorized repair (%j)",
    async (repair) => {
      const s = settingsWith();
      const malformed = { org: { tokens: "broken" } };
      await db
        .updateTable("orgs")
        .set({ settings: JSON.stringify({ modelBudgets: malformed }) })
        .where("id", "=", orgId)
        .execute();
      const raw = async () =>
        (
          await db
            .selectFrom("orgs")
            .select("settings")
            .where("id", "=", orgId)
            .executeTakeFirstOrThrow()
        ).settings;
      expect((await s.get(orgId)).modelBudgets).toBeUndefined();
      await s.update(orgId, { locale: "zh" }, accountId);
      expect(await raw()).toMatchObject({ modelBudgets: malformed, locale: "zh" });
      const storedAfterLocaleUpdate = await raw();
      expect(() => resolveModelBudgets({}, storedAfterLocaleUpdate)).toThrow();
      await s.update(orgId, { modelBudgets: repair }, accountId);
      expect(resolveModelBudgets({}, await raw()).org).toEqual(repair?.org ?? {});
    },
  );

  it("keeps member overrides private and preserves them across organization writes", async () => {
    const s = settingsWith();
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ memberModelBudgets: { [accountId]: { tokens: 1 } } }) })
      .where("id", "=", orgId)
      .execute();
    await db
      .insertInto("deployment_settings")
      .values({
        key: "modelBudgets",
        value: JSON.stringify({ orgCeiling: { tokens: 12 }, memberDefault: { tokens: 3 } }),
      })
      .execute();
    expect(
      await s.update(
        orgId,
        { modelBudgets: { org: { tokens: 15 } }, memberRunConcurrency: 0 },
        accountId,
      ),
    ).toMatchObject({ modelBudgets: { org: { tokens: 15 } }, memberRunConcurrency: 0 });
    const view = await s.view(orgId, "member");
    expect(view.settings).not.toHaveProperty("memberModelBudgets");
    expect(view.effectiveModelBudgets).toEqual({ org: { tokens: 12 }, member: { tokens: 3 } });
    expect(view.deployment.memberRunConcurrency).toBe(3);
    const cleared = await s.update(
      orgId,
      { modelBudgets: null, memberRunConcurrency: null },
      accountId,
    );
    expect(cleared.modelBudgets).toBeUndefined();
    expect(cleared.memberRunConcurrency).toBeUndefined();
    expect(
      (
        await db
          .selectFrom("orgs")
          .select("settings")
          .where("id", "=", orgId)
          .executeTakeFirstOrThrow()
      ).settings,
    ).toMatchObject({ memberModelBudgets: { [accountId]: { tokens: 1 } } });
  });
});

describe("retired organization settings", () => {
  it("rejects obsolete keys even with a valid edit and omits old stored choices", async () => {
    for (const key of ["autoMode", "fullAccess", "cloudNetwork", "outsideSandbox"]) {
      for (const value of ["off", "allowed", null])
        expect(OrgSettingsPatchSchema.safeParse({ locale: "zh", [key]: value }).success).toBe(
          false,
        );
      expect(parseOrgSettings({ [key]: "off" })).not.toHaveProperty(key);
      expect(await settingsWith().deployment()).not.toHaveProperty(key);
    }
  });
});

describe("org deviceDefaultProvider", () => {
  const withProviders = (...names: string[]) =>
    orgSettingsFor(
      db,
      () => ({
        sandbox: { limits: LIMITS },
        devices: {},
        attribution: {},
        http: { publicUrl: undefined },
      }),
      names,
    );

  it("deviceDefaultProvider: accepted only for a provider on in the org; null clears", async () => {
    const s = withProviders("device-fake-a");
    expect((await s.get(orgId)).deviceDefaultProvider).toBeUndefined();
    await expect(
      s.update(orgId, { deviceDefaultProvider: "device-fake-b" }, accountId),
    ).rejects.toMatchObject({ code: "org.device_provider_not_available" });
    expect(
      await s.update(orgId, { deviceDefaultProvider: "device-fake-a" }, accountId),
    ).toMatchObject({ deviceDefaultProvider: "device-fake-a" });
    expect((await s.get(orgId)).deviceDefaultProvider).toBe("device-fake-a");
    expect(await s.update(orgId, { deviceDefaultProvider: null }, accountId)).not.toHaveProperty(
      "deviceDefaultProvider",
    );
  });

  it("an invalid stored value reads absent; the shape is validated", async () => {
    expect(parseOrgSettings({ deviceDefaultProvider: 5 }).deviceDefaultProvider).toBeUndefined();
    expect(OrgSettingsPatchSchema.safeParse({ deviceDefaultProvider: "Bad Name" }).success).toBe(
      false,
    );
  });
});

it("preserves a legacy org host list without marking the whole setting corrupt", () => {
  const raw = { deviceNetwork: { hosts: ["*.github.io", "ok.example.org"] } };
  expect(invalidStoredDeviceNetwork(raw)).toBe(false);
  expect(parseOrgSettings(raw).deviceNetwork).toEqual(raw.deviceNetwork);
});

describe("org deviceNetwork", () => {
  const a = "a.example.org";
  const b = "b.example.org";
  const wildcard = "*.example.org";
  const token = (s: OrgSettingsService, hosts: string[] | null) =>
    s.update(
      orgId,
      { deviceNetwork: hosts === null ? null : { hosts } },
      accountId,
      "tok",
      undefined,
      { onlyNarrows: true },
    );

  it.each([[], null, false, 17, "invalid"].map((root) => ({ root })))(
    "fails closed on a damaged settings root under an open platform ($root)",
    async ({ root }) => {
      const s = settingsWith({ mode: "open" });
      await db
        .updateTable("orgs")
        .set({ settings: JSON.stringify(root) })
        .where("id", "=", orgId)
        .execute();
      expect(parseOrgSettings(root).deviceNetwork).toEqual({ hosts: [] });
      expect(await s.view(orgId, null)).toMatchObject({
        deployment: { deviceNetwork: { mode: "open" } },
        settings: { deviceNetwork: { hosts: [] } },
        effectiveNetwork: { mode: "allowlist", hosts: [] },
      });
      for (const patch of [
        { locale: "zh" as const },
        { deviceNetwork: null },
        { deviceNetwork: { hosts: [a] } },
        { deviceNetwork: { hosts: [] } },
      ]) {
        await expect(s.update(orgId, patch, accountId)).rejects.toMatchObject({ code: "conflict" });
        await expect(s.update(orgId, patch, accountId, "tok")).rejects.toMatchObject({
          code: "conflict",
        });
      }
      expect(
        (
          await db
            .selectFrom("orgs")
            .select("settings")
            .where("id", "=", orgId)
            .executeTakeFirstOrThrow()
        ).settings,
      ).toEqual(root);
    },
  );

  it("defaults closed and distinguishes following an open platform from an empty restriction", async () => {
    const closed = settingsWith();
    expect((await closed.deployment()).deviceNetwork).toEqual({
      mode: "allowlist",
      hosts: [],
      sources: { mode: "default", hosts: "default" },
      locked: { mode: false, hosts: false },
    });
    await expect(
      closed.update(orgId, { deviceNetwork: { hosts: [a] } }, accountId),
    ).rejects.toMatchObject({ code: "org.sandbox_egress_not_allowed" });
    const s = settingsWith({ mode: "open", hosts: [a] });
    const view = () => s.view(orgId, null);
    expect((await view()).effectiveNetwork).toEqual({ mode: "open", hosts: [] });
    await token(s, []);
    expect((await view()).effectiveNetwork).toEqual({ mode: "allowlist", hosts: [] });
    await expect(token(s, null)).rejects.toMatchObject({ code: "org.network_not_allowed" });
    await s.update(orgId, { deviceNetwork: null }, accountId);
    expect((await view()).settings).not.toHaveProperty("deviceNetwork");
    expect((await view()).effectiveNetwork).toEqual({ mode: "open", hosts: [] });
  });

  it("validates exact and wildcard hosts and rejects retired choices even in mixed bodies", () => {
    const parse = (deviceNetwork: unknown) => OrgSettingsPatchSchema.safeParse({ deviceNetwork });
    expect(parse({ hosts: [b, a] }).data?.deviceNetwork).toEqual({ hosts: [a, b] });
    expect(parse({ hosts: [wildcard] }).success).toBe(true);
    for (const old of ["base", "default", "ceiling", "extraHosts", "excludedHosts", "mode"])
      expect(parse({ hosts: [], [old]: "open" }).success).toBe(false);
    for (const invalid of [
      {},
      { hosts: null },
      { hosts: [a, a] },
      { hosts: ["127.0.0.1"] },
      { hosts: ["*.com."] },
      { hosts: Array.from({ length: 201 }, (_, i) => `x${i}.example.org`) },
    ]) {
      expect(parse(invalid).success).toBe(false);
      expect(parseOrgSettings({ deviceNetwork: invalid }).deviceNetwork).toEqual({ hosts: [] });
    }
    expect(parseOrgSettings({ deviceNetwork: null }).deviceNetwork).toBeUndefined();
  });

  it("rejects a masked addition, wildcard replacement and clearing without mutating the row", async () => {
    const s = settingsWith({ mode: "allowlist", hosts: [a] });
    await token(s, [a]);
    const before = await s.get(orgId);
    for (const next of [[a, b], [wildcard], null]) {
      await expect(token(s, next)).rejects.toMatchObject({
        code: next === null ? "org.network_not_allowed" : "org.sandbox_egress_not_allowed",
      });
      expect(await s.get(orgId)).toEqual(before);
    }
    await expect(
      s.update(orgId, { deviceNetwork: { hosts: [wildcard] } }, accountId),
    ).rejects.toMatchObject({ code: "org.sandbox_egress_not_allowed" });
    await expect(token(s, [])).resolves.toMatchObject({ deviceNetwork: { hosts: [] } });
  });

  it("checks the stored choice even when the platform would allow another concrete host", async () => {
    const s = settingsWith({ mode: "allowlist", hosts: [wildcard] });
    await token(s, [wildcard]);
    await token(s, [a]);
    for (const next of [[a, b], [wildcard], [b], ["example.org"]])
      await expect(token(s, next)).rejects.toMatchObject({
        code: "org.sandbox_egress_not_allowed",
      });
    await s.update(orgId, { deviceNetwork: { hosts: [a, b] } }, accountId);
    const narrowed = settingsWith({ mode: "allowlist", hosts: [a] });
    expect(await narrowed.view(orgId, null)).toMatchObject({
      settings: { deviceNetwork: { hosts: [a, b] } },
      effectiveNetwork: { mode: "allowlist", hosts: [a] },
    });
    await expect(token(narrowed, [a, b])).rejects.toMatchObject({
      code: "org.sandbox_egress_not_allowed",
    });
    await token(narrowed, [a]);
  });

  it("deployment() carries the platform's device sandbox settings", async () => {
    await storePlatformNetwork({ mode: "allowlist", hosts: [a] });
    const s = settingsWith();
    expect(await s.deployment()).toEqual({
      retention: { conversationDays: null, auditDays: null, usageDays: null },
      modelBudgets: {},
      memberRunConcurrency: 3,
      allowedProfiles: {
        value: ["request-approval", "approve-for-me", "full-access"],
        source: "default",
      },
      deviceNetwork: {
        mode: "allowlist",
        hosts: [a],
        sources: { mode: "db", hosts: "db" },
        locked: { mode: false, hosts: false },
      },
      attribution: {
        commit: "Co-Authored-By: Capybara <noreply@capybarahq.com>",
        pr: "🤖 Generated with [Capybara](https://github.com/capybara-hq/core)",
        sessionUrl: false,
      },
      publicUrl: false,
      // the platform's compaction defaults the org page follows (context compaction spec §4.8)
      compaction: COMPACTION_SETTINGS.parse({}),
      loopDetection: {
        enabled: true,
        sameToolThreshold: 5,
        alternatingCycles: 4,
        repeatedTextThreshold: 4,
        repeatedErrorThreshold: 4,
        sideModelEnabled: false,
        noProgressSteps: 12,
      },
      promptCache: { longTtl: false },
      externalSharing: { value: "deny", source: "default" },
      shareMaxExpiryDays: 30,
      promptSuggestions: "on",
    });
  });
});

describe("prompt suggestions (effective)", () => {
  const storePlatform = (value: unknown) =>
    db
      .insertInto("deployment_settings")
      .values({ key: "promptSuggestions", value: JSON.stringify(value) })
      .execute();

  it("effectivePromptSuggestions: the platform on and the org not off", () => {
    expect(effectivePromptSuggestions("on", undefined)).toBe(true);
    expect(effectivePromptSuggestions("on", "on")).toBe(true);
    expect(effectivePromptSuggestions("on", "off")).toBe(false);
    expect(effectivePromptSuggestions("off", undefined)).toBe(false);
    expect(effectivePromptSuggestions("off", "on")).toBe(false);
  });

  it("readPromptSuggestions: absent on, stored off, invalid off with a warning", async () => {
    expect(await readPromptSuggestions(db)).toBe("on");
    await storePlatform("off");
    expect(await readPromptSuggestions(db)).toBe("off");
    await db.deleteFrom("deployment_settings").execute();
    await storePlatform("maybe");
    const warns: string[] = [];
    expect(await readPromptSuggestions(db, { warn: (m: string) => warns.push(m) })).toBe("off");
    expect(warns).toHaveLength(1);
  });

  it("promptSuggestionsEnabled follows the platform and the org", async () => {
    const s = settingsWith();
    expect(await s.promptSuggestionsEnabled(orgId)).toBe(true);
    await s.update(orgId, { promptSuggestions: "off" }, accountId);
    expect(await s.promptSuggestionsEnabled(orgId)).toBe(false);
    await s.update(orgId, { promptSuggestions: null }, accountId);
    expect(await s.promptSuggestionsEnabled(orgId)).toBe(true);
    await s.update(orgId, { promptSuggestions: "on" }, accountId);
    await storePlatform("off");
    expect(await s.promptSuggestionsEnabled(orgId)).toBe(false);
  });
});

describe("org settings audit", () => {
  it("an unchanged value writes no audit row", async () => {
    const s = settingsWith();
    const updates = () =>
      db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "org.settings_updated")
        .execute();
    await s.update(orgId, { deviceNetwork: { hosts: [] } }, accountId);
    expect(await updates()).toHaveLength(1);
    await s.update(orgId, { deviceNetwork: { hosts: [] } }, accountId);
    expect(await updates()).toHaveLength(1);
  });

  it("keeps keys this version does not know", async () => {
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ futureKey: { enabled: true } }) })
      .where("id", "=", orgId)
      .execute();
    const s = settingsWith();
    const saved: OrgSettings = await s.update(orgId, { deviceNetwork: { hosts: [] } }, accountId);
    expect(saved).toMatchObject({ deviceNetwork: { hosts: [] } });
    const row = await db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    expect(row.settings).toMatchObject({
      deviceNetwork: { hosts: [] },
      futureKey: { enabled: true },
    });
  });
});
