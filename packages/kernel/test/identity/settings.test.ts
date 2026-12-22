import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { ApiError } from "../../src/errors.js";
import {
  COMPACTION_SETTINGS,
  DEPLOYMENT_SETTINGS,
  type DeploymentSettingsPatch,
  parseClientExtensions,
  readClientExtensions,
  SettingsService,
} from "../../src/identity/settings.js";
import { assertAuthorityHeld } from "../../src/sandbox/permission-authority-lock.js";
import { HTML_CDN_ALLOWLIST_DEFAULT } from "../../src/shares/settings.js";
import {
  accountsFor,
  adminLockFor,
  ceilingWritesFor,
  handlesFor,
  settingsFor,
} from "../helpers/identity.js";

let box: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;

beforeAll(async () => {
  box = await startTestPostgres();
  await migrate(box.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(box.url, 5);
  db = kernelDb(raw);
});
afterAll(async () => {
  await raw.destroy();
  await box.stop();
});

describe("SettingsService", () => {
  it("requires confirmation to repair a malformed platform policy even when clearing all defaults", async () => {
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "retention-repair",
      displayName: "Admin",
      password: "correct horse battery",
      superAdmin: true,
    });
    await db
      .insertInto("deployment_settings")
      .values({ key: "retention", value: JSON.stringify({ conversationDays: "broken" }) })
      .execute();
    const patch = {
      retention: { conversationDays: null },
      confirmRetentionShortening: true as const,
    };
    await expect(s.update(patch, admin.id, "pat")).rejects.toMatchObject({
      code: "retention.confirmation_required",
    });
    await expect(s.update(patch, admin.id)).resolves.toMatchObject({
      retention: { conversationDays: null },
    });
  });
  it("audits confirmed retention activation and refuses token or agent confirmation", async () => {
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "retention-admin",
      displayName: "Admin",
      password: "correct horse battery",
      superAdmin: true,
    });
    const retention = { platformAuditDays: 10 };
    await expect(s.update({ retention }, admin.id)).rejects.toMatchObject({
      code: "retention.confirmation_required",
    });
    await expect(
      s.update({ retention, confirmRetentionShortening: true }, admin.id, undefined, undefined, {
        onlyNarrows: true,
      }),
    ).rejects.toMatchObject({ code: "retention.confirmation_required" });
    await s.update({ retention, confirmRetentionShortening: true }, admin.id);
    const event = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("actor_account_id", "=", admin.id)
      .where("action", "=", "deployment.settings.updated")
      .executeTakeFirstOrThrow();
    expect(event.detail).toMatchObject({
      retentionShortening: { after: { platformAuditDays: 10 } },
    });
    expect(
      (await s.update({ retention: { platformAuditDays: null } }, admin.id)).retention
        .platformAuditDays,
    ).toBeNull();
  });
  it("defaults to requiring publisher proof and audits a super admin's pin-only decision", async () => {
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "publisher-admin",
      displayName: "Admin",
      password: "correct horse battery",
      superAdmin: true,
    });
    expect((await s.get()).officialPublisherProof).toBe("require");
    const patch = { officialPublisherProof: "pin-only" as const };
    await expect(
      s.update(patch, admin.id, undefined, undefined, { onlyNarrows: true }),
    ).rejects.toMatchObject({ code: "deployment.publisher_policy_requires_session" });
    expect((await s.update(patch, admin.id)).officialPublisherProof).toBe("pin-only");
    const row = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("actor_account_id", "=", admin.id)
      .where("action", "=", "deployment.settings.updated")
      .executeTakeFirstOrThrow();
    expect(row.detail).toMatchObject({ ...patch, officialPublisherProofPrevious: "require" });
    expect(
      (await s.update({ officialPublisherProof: "require" }, admin.id)).officialPublisherProof,
    ).toBe("require");
  });

  it("requires a current super admin to configure and clear live model budgets", async () => {
    const s = settingsFor(db);
    const accounts = accountsFor(db);
    const person = await accounts.createLocal({
      login: "budget-user",
      displayName: "Member",
      password: "correct horse battery",
    });
    const admin = await accounts.createLocal({
      login: "budget-admin",
      displayName: "Admin",
      password: "correct horse battery",
      superAdmin: true,
    });
    const modelBudgets = {
      orgCeiling: { tokens: 0 },
      memberDefault: { spend: { amount: "0.125", currency: "USD" } },
    };
    await expect(s.update({ modelBudgets }, person.id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await s.update({ modelBudgets }, admin.id)).modelBudgets).toEqual(modelBudgets);
    expect((await s.update({ modelBudgets: null }, admin.id)).modelBudgets).toEqual({});
  });
  it("默认 anyone；更新后读到新值；非法值抛 validation_failed", async () => {
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "root",
      password: "correct horse battery",
      displayName: "R",
      superAdmin: true,
    });
    expect((await s.get()).orgCreation).toBe("anyone");
    expect((await s.update({ orgCreation: "super_admin" }, admin.id)).orgCreation).toBe(
      "super_admin",
    );
    expect((await s.get()).orgCreation).toBe("super_admin");
    try {
      // biome-ignore lint/suspicious/noExplicitAny: 故意传非法值
      await s.update({ orgCreation: "nobody" as any }, admin.id);
      expect.unreachable();
    } catch (e) {
      expect((e as ApiError).code).toBe("validation_failed");
    }
  });

  it("逐键校验：表里非法的 orgCreation 回落默认值并 warn 点名该键；未知的未来键不影响其他键", async () => {
    await db.deleteFrom("deployment_settings").execute();
    await db
      .insertInto("deployment_settings")
      .values([
        { key: "orgCreation", value: JSON.stringify("nobody") },
        { key: "futureKey", value: JSON.stringify({ enabled: true }) },
      ])
      .execute();
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    const log = {
      info: () => {},
      error: () => {},
      warn: (msg: string, fields?: Record<string, unknown>) =>
        warns.push({ msg, ...(fields && { fields }) }),
    };
    const s = settingsFor(db, log);
    expect(await s.get()).toEqual({
      orgCreation: "anyone",
      runConcurrencyOverrides: {},
      uiArrangement: {},
      retention: {
        conversationDays: null,
        auditDays: null,
        usageDays: null,
        platformAuditDays: null,
      },
      officialPublisherProof: "require",
      modelBudgets: {},
      priceCurrency: "USD",
      sandboxLimitOverrides: {},
      subagentLimitOverrides: {},
      customConnectors: "allow",
      customSkills: "allow",
      orgMarketplaceBrowse: true,
      uiTheme: { id: null },
      clientExtensions: { enabled: true, disabled: [] },
      compaction: {
        enabled: true,
        threshold: 0.8,
        keepRecentTurns: 4,
        reserveTokens: 8000,
        maxOutputTokens: 20_000,
        idleEnabled: true,
        idleMinTokensFloor: 200_000,
        idleMinWindowRatio: 0.3,
        idleDelayMinutes: 30,
      },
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
      htmlRenderCdnAllowlist: [...HTML_CDN_ALLOWLIST_DEFAULT],
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]?.fields).toMatchObject({ key: "orgCreation" });
  });

  it("逐键校验：合法的键保留（另一个键非法不会丢掉它）", async () => {
    await db.deleteFrom("deployment_settings").execute();
    await db
      .insertInto("deployment_settings")
      .values({ key: "orgCreation", value: JSON.stringify("super_admin") })
      .execute();
    const warns: string[] = [];
    const s = settingsFor(db, { warn: (msg) => warns.push(msg) });
    expect((await s.get()).orgCreation).toBe("super_admin");
    expect(warns).toEqual([]);
  });

  it("refuses an org's sandbox limits above the platform maxima at save time, naming the maximum", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const s = settingsFor(db, undefined, { maxCpu: 2, maxMemoryMb: 2048 });
    const admin = await accountsFor(db).createLocal({
      login: "maxima-admin",
      password: "correct horse battery",
      displayName: "M",
      superAdmin: true,
    });
    for (const [override, field] of [
      [{ cpu: 4 }, "sandbox.limits.maxCpu"],
      [{ memoryMb: 4096 }, "sandbox.limits.maxMemoryMb"],
    ] as const) {
      const error = await s.update({ sandboxLimitOverrides: { orgA: override } }, admin.id).then(
        () => undefined,
        (e: unknown) => e as { code?: string; message?: string },
      );
      expect(error?.code).toBe("deployment.sandbox_limit_above_maximum");
      expect(error?.message).toContain(field);
    }
    expect((await s.get()).sandboxLimitOverrides).toEqual({});
    const ok = await s.update(
      { sandboxLimitOverrides: { orgA: { cpu: 2, memoryMb: 2048 } } },
      admin.id,
    );
    expect(ok.sandboxLimitOverrides).toEqual({ orgA: { cpu: 2, memoryMb: 2048 } });
  });

  it("sandboxLimitOverrides 按组织合并（整项替换，null 删除）；customConnectors / customSkills；审计", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "limits-admin",
      password: "correct horse battery",
      displayName: "L",
      superAdmin: true,
    });
    const r1 = await s.update(
      { sandboxLimitOverrides: { orgA: { cpu: 2, memoryMb: 4096 }, orgB: { cpu: 0.25 } } },
      admin.id,
    );
    expect(r1.sandboxLimitOverrides).toEqual({
      orgA: { cpu: 2, memoryMb: 4096 },
      orgB: { cpu: 0.25 },
    });
    // 只改列出的组织；给出的组织整项替换；null 删除；其他键不受影响
    const r2 = await s.update(
      {
        sandboxLimitOverrides: { orgA: { memoryMb: 262144 }, orgB: null, orgC: { cpu: 64 } },
        customConnectors: "deny",
      },
      admin.id,
    );
    expect(r2).toMatchObject({
      sandboxLimitOverrides: { orgA: { memoryMb: 262144 }, orgC: { cpu: 64 } },
      customConnectors: "deny",
      customSkills: "allow",
      orgCreation: "anyone",
    });
    expect((await s.update({ customSkills: "deny" }, admin.id)).customSkills).toBe("deny");
    expect((await s.get()).sandboxLimitOverrides).toEqual({
      orgA: { memoryMb: 262144 },
      orgC: { cpu: 64 },
    });
    const ev = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("action", "=", "deployment.settings.updated")
      .where("actor_account_id", "=", admin.id)
      .orderBy("id")
      .execute();
    expect(ev.map((e) => e.detail)).toContainEqual({
      sandboxLimitOverrides: { orgA: { memoryMb: 262144 }, orgB: null, orgC: { cpu: 64 } },
      customConnectors: "deny",
    });
  });

  it("sandboxLimitOverrides 越界 / 非整数 / 空项与 customSkills 非法值 → validation_failed，库不变", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "limits-admin-2",
      password: "correct horse battery",
      displayName: "L2",
      superAdmin: true,
    });
    for (const patch of [
      { sandboxLimitOverrides: { orgA: { cpu: 0.2 } } },
      { sandboxLimitOverrides: { orgA: { cpu: 64.5 } } },
      { sandboxLimitOverrides: { orgA: { memoryMb: 255 } } },
      { sandboxLimitOverrides: { orgA: { memoryMb: 262145 } } },
      { sandboxLimitOverrides: { orgA: { memoryMb: 512.5 } } },
      { sandboxLimitOverrides: { orgA: {} } },
      { sandboxLimitOverrides: { orgA: { cpu: 1, gpu: 1 } } },
      { customSkills: "maybe" },
    ]) {
      try {
        // biome-ignore lint/suspicious/noExplicitAny: 故意传非法值
        await s.update(patch as any, admin.id);
        expect.unreachable(JSON.stringify(patch));
      } catch (e) {
        expect((e as ApiError).code, JSON.stringify(patch)).toBe("validation_failed");
      }
    }
    expect(await db.selectFrom("deployment_settings").selectAll().execute()).toEqual([]);
  });

  it("clientExtensions: each given field replaces the stored one; disabled is stored sorted once; invalid input is refused", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "client-kill-admin",
      password: "correct horse battery",
      displayName: "K",
      superAdmin: true,
    });
    expect((await s.get()).clientExtensions).toEqual({ enabled: true, disabled: [] });
    expect(await readClientExtensions(db)).toEqual({ enabled: true, disabled: [] });
    const r1 = await s.update(
      { clientExtensions: { disabled: ["b-ext", "a-ext", "b-ext"] } },
      admin.id,
    );
    expect(r1.clientExtensions).toEqual({ enabled: true, disabled: ["a-ext", "b-ext"] });
    const r2 = await s.update({ clientExtensions: { enabled: false } }, admin.id);
    expect(r2.clientExtensions).toEqual({ enabled: false, disabled: ["a-ext", "b-ext"] });
    expect(await readClientExtensions(db)).toEqual({
      enabled: false,
      disabled: ["a-ext", "b-ext"],
    });
    for (const patch of [
      { clientExtensions: {} },
      { clientExtensions: { disabled: ["Not A Name"] } },
      { clientExtensions: { enabled: "no" } },
      { clientExtensions: { enabled: true, other: 1 } },
      { clientExtensions: { disabled: Array.from({ length: 201 }, (_, i) => `ext-${i}`) } },
    ]) {
      try {
        // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
        await s.update(patch as any, admin.id);
        expect.unreachable(JSON.stringify(patch).slice(0, 80));
      } catch (e) {
        expect((e as ApiError).code, JSON.stringify(patch).slice(0, 80)).toBe("validation_failed");
      }
    }
    // an invalid stored value reads as everything on
    await db
      .updateTable("deployment_settings")
      .set({ value: JSON.stringify({ enabled: "x" }) })
      .where("key", "=", "clientExtensions")
      .execute();
    const warned: Record<string, unknown>[] = [];
    const log = {
      warn: (_msg: string, fields?: Record<string, unknown>) => warned.push(fields ?? {}),
    };
    expect(await readClientExtensions(db, log)).toEqual({ enabled: true, disabled: [] });
    expect(warned).toEqual([{ key: "clientExtensions", issues: expect.any(Array) }]);
    // a missing row is the default, without a warning
    expect(parseClientExtensions(undefined, log)).toEqual({ enabled: true, disabled: [] });
    expect(warned).toHaveLength(1);
  });

  it("读：库里非法的 sandboxLimitOverrides 回落为 {}", async () => {
    await db.deleteFrom("deployment_settings").execute();
    await db
      .insertInto("deployment_settings")
      .values({ key: "sandboxLimitOverrides", value: JSON.stringify({ orgA: { cpu: 999 } }) })
      .execute();
    const warns: string[] = [];
    const s = settingsFor(db, { warn: (msg) => warns.push(msg) });
    expect((await s.get()).sandboxLimitOverrides).toEqual({});
    expect(warns).toHaveLength(1);
  });

  it("compaction: built-in defaults, a patch merges only the fields it gives, ranges are enforced", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const defaults = COMPACTION_SETTINGS.parse({});
    expect(DEPLOYMENT_SETTINGS.parse({}).compaction).toEqual(defaults);
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "compaction-admin",
      password: "correct horse battery",
      displayName: "C",
      superAdmin: true,
    });
    const r1 = await s.update({ compaction: { threshold: 0.6 } }, admin.id);
    expect(r1.compaction).toEqual({ ...defaults, threshold: 0.6 });
    // a later patch changes only the fields it gives; the stored threshold stays
    const r2 = await s.update({ compaction: { keepRecentTurns: 2 } }, admin.id);
    expect(r2.compaction).toEqual({ ...defaults, threshold: 0.6, keepRecentTurns: 2 });
    expect((await s.get()).compaction).toEqual(r2.compaction);
    for (const patch of [
      { compaction: { threshold: 0.99 } },
      { compaction: { threshold: 0.49 } },
      { compaction: { keepRecentTurns: 21 } },
      { compaction: { reserveTokens: 50_001 } },
      { compaction: { maxOutputTokens: 1023 } },
      { compaction: { idleMinTokensFloor: 49_999 } },
      { compaction: { idleMinTokensFloor: 2_000_001 } },
      { compaction: { idleMinWindowRatio: 0.95 } },
      { compaction: { idleDelayMinutes: 4 } },
      { compaction: { idleDelayMinutes: 1441 } },
      { compaction: { idleDelayMinutes: 30.5 } },
      { compaction: { idleEnable: false } },
      { compaction: { enabled: "yes" } },
      { compaction: { other: true } },
    ]) {
      try {
        // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
        await s.update(patch as any, admin.id);
        expect.unreachable(JSON.stringify(patch));
      } catch (e) {
        expect((e as ApiError).code, JSON.stringify(patch)).toBe("validation_failed");
      }
    }
  });

  it("promptCache: defaults off, a patch sets longTtl, a misspelled field is refused", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const s = settingsFor(db);
    const admin = await accountsFor(db).createLocal({
      login: "prompt-cache-admin",
      password: "correct horse battery",
      displayName: "P",
      superAdmin: true,
    });
    expect((await s.get()).promptCache).toEqual({ longTtl: false });
    const r = await s.update({ promptCache: { longTtl: true } }, admin.id);
    expect(r.promptCache).toEqual({ longTtl: true });
    expect((await s.get()).promptCache).toEqual({ longTtl: true });
    try {
      // biome-ignore lint/suspicious/noExplicitAny: invalid on purpose
      await s.update({ promptCache: { longTTL: true } } as any, admin.id);
      expect.unreachable("a misspelled field is refused");
    } catch (e) {
      expect((e as ApiError).code).toBe("validation_failed");
    }
  });

  it("runtime no longer carries the two compaction fields", () => {
    const config = KernelConfigSchema.parse({
      db: { url: "postgres://x" },
      redis: { url: "redis://x" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
    });
    expect(config.runtime).not.toHaveProperty("compactionThreshold");
    expect(config.runtime).not.toHaveProperty("keepRecentTurns");
  });
});

describe("SettingsService devicesDefaultProvider", () => {
  const serviceWith = (provider: string | undefined, source: "env" | "file" | undefined) => {
    const h = handlesFor(db);
    return new SettingsService(
      h.db,
      h.txHost,
      adminLockFor(db),
      { warn: () => {} },
      {
        get: () =>
          ({
            devices: { defaultProvider: provider },
            attribution: {},
            platform: {},
            sharing: {},
          }) as never,
        fieldSource: (path: string) =>
          path === "devices.defaultProvider" && provider !== undefined ? source : undefined,
      },
      ceilingWritesFor(db),
      { assertCurrent: async () => {} },
    );
  };

  it("devicesDefaultProvider: stored, read back with source db, cleared with null, read-only when configured", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await accountsFor(db).createLocal({
      login: "default-provider",
      password: "correct horse battery",
      displayName: "dp",
      superAdmin: true,
    });
    const s = serviceWith(undefined, undefined);
    expect((await s.view()).devicesDefaultProvider).toEqual({ provider: null, source: "default" });
    expect(
      await s.update({ devicesDefaultProvider: { provider: "device-fake-b" } }, admin.id),
    ).toMatchObject({ devicesDefaultProvider: { provider: "device-fake-b", source: "db" } });
    expect(await s.update({ devicesDefaultProvider: { provider: null } }, admin.id)).toMatchObject({
      devicesDefaultProvider: { provider: null, source: "default" },
    });
    await expect(
      s.update({ devicesDefaultProvider: { provider: "Bad Name" } }, admin.id),
    ).rejects.toMatchObject({ code: "validation_failed" });
    // an invalid stored value reads as none
    await db
      .insertInto("deployment_settings")
      .values({ key: "devicesDefaultProvider", value: JSON.stringify({ provider: 5 }) })
      .execute();
    expect((await s.view()).devicesDefaultProvider).toEqual({ provider: null, source: "db" });
    await db.deleteFrom("deployment_settings").execute();
    for (const source of ["env", "file"] as const) {
      const c = serviceWith("device-fake-a", source);
      expect((await c.view()).devicesDefaultProvider).toEqual({
        provider: "device-fake-a",
        source,
      });
      const err = await c
        .update({ devicesDefaultProvider: { provider: null } }, admin.id)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "deployment.setting_readonly" });
    }
    // an empty configured value reads as none
    expect((await serviceWith("", "env").view()).devicesDefaultProvider).toEqual({
      provider: null,
      source: "env",
    });
  });
});

describe("SettingsService devicesNetwork", () => {
  const serviceWith = (
    network: { mode?: "allowlist" | "open"; hosts?: string[] } = {},
    source: "env" | "file" | "nacos" = "file",
    assertCurrent: () => Promise<void> = async () => {},
  ) => {
    const h = handlesFor(db);
    return new SettingsService(
      h.db,
      h.txHost,
      adminLockFor(db),
      { warn: () => {} },
      {
        get: () => ({ devices: { network }, attribution: {}, platform: {}, sharing: {} }) as never,
        fieldSource: (path: string) =>
          (path === "devices.network.mode" && network.mode !== undefined) ||
          (path === "devices.network.hosts" && network.hosts !== undefined)
            ? source
            : undefined,
      },
      ceilingWritesFor(db),
      { assertCurrent },
    );
  };
  const adminFor = (login: string) =>
    accountsFor(db).createLocal({
      login,
      password: "correct horse battery",
      displayName: login,
      superAdmin: true,
    });

  it("locks each configured leaf even for equal values and keeps the masked PG choice", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-locked");
    const base = serviceWith();
    await base.update({ devicesNetwork: { mode: "open", hosts: ["a.example.com"] } }, admin.id);
    for (const source of ["env", "file", "nacos"] as const) {
      for (const [field, network] of [
        ["mode", { mode: "allowlist" }],
        ["hosts", { hosts: ["b.example.com"] }],
      ] as const) {
        const configured = serviceWith(
          "hosts" in network ? { hosts: [...network.hosts] } : network,
          source,
        );
        const view = (await configured.view()).devicesNetwork;
        expect(view.sources[field]).toBe(source);
        expect(view.locked[field]).toBe(true);
        await expect(
          configured.update(
            { devicesNetwork: { mode: "allowlist", hosts: ["b.example.com"] } },
            admin.id,
          ),
        ).rejects.toMatchObject({
          code: "deployment.setting_readonly",
          details: [{ path: `devicesNetwork.${field}`, source }],
        });
      }
    }
    expect((await base.view()).devicesNetwork).toMatchObject({
      mode: "open",
      hosts: ["a.example.com"],
    });
    await serviceWith({ mode: "allowlist" }).update({ devicesNetwork: { hosts: [] } }, admin.id);
    expect((await base.view()).devicesNetwork).toMatchObject({ mode: "open", hosts: [] });
    await serviceWith({ hosts: ["b.example.com"] }).update(
      { devicesNetwork: { mode: "allowlist" } },
      admin.id,
    );
    expect((await base.view()).devicesNetwork).toMatchObject({ mode: "allowlist", hosts: [] });
  });

  it("rejects latent host additions under open mode and stored widening behind configured hosts", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-masked");
    const base = serviceWith();
    await base.update({ devicesNetwork: { mode: "open", hosts: ["a.example.com"] } }, admin.id);
    await expect(
      base.update({ devicesNetwork: { hosts: ["*.example.com"] } }, admin.id, "token"),
    ).rejects.toMatchObject({ code: "deployment.network_not_allowed" });
    await base.update({ devicesNetwork: { mode: "allowlist" } }, admin.id);
    await expect(
      serviceWith({ hosts: ["*.example.com"] }).update(
        { devicesNetwork: { mode: "open" } },
        admin.id,
        undefined,
        undefined,
        { onlyNarrows: true },
      ),
    ).rejects.toMatchObject({ code: "deployment.network_not_allowed" });
    expect((await base.view()).devicesNetwork).toMatchObject({
      mode: "allowlist",
      hosts: ["a.example.com"],
    });
  });

  it("allows a mode-only narrowing without resubmitting a legacy wildcard", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-legacy");
    const hosts = ["*.github.io", "ok.example.org"];
    await db
      .insertInto("deployment_settings")
      .values({
        key: "devicesNetwork",
        value: JSON.stringify({ mode: "open", hosts }),
        updated_by: admin.id,
      })
      .execute();
    const settings = serviceWith();
    await settings.update({ devicesNetwork: { mode: "allowlist" } }, admin.id, "token");
    // Repeating the mode must not require the token to edit a stored list.
    await settings.update({ devicesNetwork: { mode: "allowlist" } }, admin.id, "token");
    expect((await settings.view()).devicesNetwork).toMatchObject({ mode: "allowlist", hosts });
    await expect(
      settings.update({ devicesNetwork: { mode: "open" } }, admin.id, "token"),
    ).rejects.toMatchObject({ code: "deployment.network_not_allowed" });
    await expect(
      settings.update({ devicesNetwork: { hosts: ["tenant.github.io"] } }, admin.id, "token"),
    ).rejects.toMatchObject({ code: "deployment.network_not_allowed" });
  });

  it("denies public access on corrupt storage even under a configured open mode", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-invalid");
    await db
      .insertInto("deployment_settings")
      .values({
        key: "devicesNetwork",
        value: JSON.stringify({ mode: "open" }),
        updated_by: admin.id,
      })
      .execute();
    const s = serviceWith({ mode: "open" });
    expect((await s.view()).devicesNetwork).toMatchObject({
      mode: "allowlist",
      hosts: [],
      locked: { mode: true, hosts: false },
    });
    await expect(
      s.update({ devicesNetwork: { hosts: [] } }, admin.id, "token"),
    ).rejects.toMatchObject({ code: "deployment.network_not_allowed" });
  });

  it("checks current publication under authority on GET, Platform preview and write", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-stale");
    let write = false;
    const stale = serviceWith({ mode: "open" }, "file", async () => {
      assertAuthorityHeld("platform", "platform", write);
      if (!write) expect(() => assertAuthorityHeld("platform", "platform", true)).toThrow();
      throw new Error("stale publication");
    });
    const patch = { devicesNetwork: { hosts: [] } };
    await expect(stale.view()).rejects.toThrow("stale publication");
    await expect(stale.checkDeviceSandbox(patch, { onlyNarrows: true })).rejects.toThrow(
      "stale publication",
    );
    write = true;
    await expect(stale.update(patch, admin.id)).rejects.toThrow("stale publication");
    expect(await db.selectFrom("deployment_settings").selectAll().execute()).toEqual([]);
  });

  it("rolls back publication, settings and audit when the response fails after audit", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-rollback");
    let checks = 0;
    const service = serviceWith({}, "file", async () => {
      assertAuthorityHeld("platform", "platform", true);
      if (++checks === 2) {
        const tx = handlesFor(db).db;
        expect(
          await tx
            .selectFrom("deployment_settings")
            .select("key")
            .where("key", "=", "devicesNetwork")
            .execute(),
        ).toHaveLength(1);
        expect(
          await tx
            .selectFrom("audit_events")
            .select("id")
            .where("actor_account_id", "=", admin.id)
            .where("action", "=", "deployment.settings.updated")
            .execute(),
        ).toHaveLength(1);
        throw new Error("after audit");
      }
    });
    const snapshot = async () =>
      Promise.all([
        db.selectFrom("permission_authority_epochs").selectAll().orderBy("kind").execute(),
        db.selectFrom("deployment_settings").selectAll().execute(),
        db.selectFrom("audit_events").select("id").orderBy("id").execute(),
      ]);
    const before = await snapshot();
    await expect(service.update({ devicesNetwork: { mode: "open" } }, admin.id)).rejects.toThrow(
      "after audit",
    );
    expect(await snapshot()).toEqual(before);
  });

  it("publishes dormant host changes once without resetting Full consent", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("network-hidden");
    const s = serviceWith({ mode: "open" });
    const epoch = async () => {
      const row = await db
        .selectFrom("permission_authority_epochs")
        .select(["revision", "full_revision"])
        .where("kind", "=", "platform")
        .executeTakeFirst();
      return { revision: row?.revision ?? 0, full: row?.full_revision ?? 0 };
    };
    const before = await epoch();

    const change = { devicesNetwork: { hosts: ["a.example.com"] } };
    await s.update(change, admin.id);
    const after = await epoch();
    expect(Number(after.revision)).toBeGreaterThan(Number(before.revision));
    expect(after.full).toBe(before.full);
    await s.update(change, admin.id);
    expect(await epoch()).toEqual(after);
  });
  it("the old names are refused and never answered", async () => {
    await db.deleteFrom("deployment_settings").execute();
    const admin = await adminFor("outside-legacy");
    const s = serviceWith();
    for (const patch of [
      { devicesOutsideSandbox: { permission: "off" } },
      { devicesProjectReach: { ceiling: "paths" }, devicesNetwork: { hosts: [] } },
      { devicesNetwork: { hosts: [], default: "open" } },
      { devicesAutoMode: { mode: "off" } },
      { devicesFullAccess: { permission: "off" } },
      { devicesFullAccess: { permission: "off" }, devicesOutsideSandbox: { permission: "off" } },
    ]) {
      const err = await s
        .update(patch as unknown as DeploymentSettingsPatch, admin.id)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed" });
    }
    expect(
      await db
        .selectFrom("deployment_settings")
        .select("key")
        .where("key", "in", ["devicesOutsideSandbox", "devicesFullAccess", "devicesAutoMode"])
        .execute(),
    ).toEqual([]);
    expect(await s.view()).not.toHaveProperty("devicesProjectReach");
    expect(await s.view()).not.toHaveProperty("devicesOutsideSandbox");
    expect(await s.view()).not.toHaveProperty("devicesAutoMode");
    expect(await s.view()).not.toHaveProperty("devicesFullAccess");
  });
});
