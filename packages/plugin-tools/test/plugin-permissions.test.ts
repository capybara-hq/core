import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkPluginPermissions } from "../src/check/plugin-permissions.js";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

/** 行尾标 FLAG 的行号。 */
function flagged(name: string): number[] {
  return readFileSync(fixture(`${name}/src/index.ts`), "utf8")
    .split("\n")
    .flatMap((l, i) => (l.includes("// FLAG") ? [i + 1] : []));
}

describe("违规 fixture：每条规则一个，恰好报行尾标 FLAG 的那些", () => {
  const cases: [string, string, number][] = [
    ["plugin-perm-secrets", "perm-secrets", 1],
    ["plugin-perm-http", "perm-http", 3],
    ["plugin-perm-tools", "perm-tools", 2],
    ["plugin-perm-capability", "perm-extension-point", 4],
    ["plugin-perm-storage", "perm-storage", 3],
    ["plugin-perm-models", "perm-models", 2],
    ["plugin-perm-ui", "perm-ui", 5],
    ["plugin-perm-ui-places", "perm-ui", 1],
    ["plugin-perm-hooks", "perm-hooks", 4],
    ["plugin-perm-device-access", "perm-device-access", 1],
    ["plugin-perm-triggers", "perm-triggers", 1],
    ["plugin-perm-inbox", "perm-inbox", 1],
    ["plugin-perm-agents", "perm-agents", 1],
    ["plugin-perm-conversations", "perm-conversations", 1],
    ["plugin-perm-people", "perm-people", 1],
  ];
  for (const [dir, rule, count] of cases) {
    it(`${rule}`, () => {
      const f = checkPluginPermissions([fixture(dir)]);
      expect(flagged(dir).length).toBe(count);
      expect(f.map((x) => x.line)).toEqual(flagged(dir));
      expect(f.every((x) => x.rule === rule)).toBe(true);
    });
  }

  it("报错信息指出清单里要改哪一项", () => {
    const msg = (d: string) => checkPluginPermissions([fixture(d)])[0]?.message;
    expect(msg("plugin-perm-secrets")).toContain("permissions.secrets");
    expect(msg("plugin-perm-http")).toContain("permissions.http");
    expect(msg("plugin-perm-tools")).toContain("permissions.tools");
    expect(msg("plugin-perm-capability")).toContain("kernel");
    expect(msg("plugin-perm-ui")).toContain("permissions.ui.views");
    expect(msg("plugin-perm-storage")).toContain("permissions.storage");
    expect(msg("plugin-perm-models")).toContain("permissions.models");
    expect(msg("plugin-perm-hooks")).toContain("permissions.policyHooks");
    expect(msg("plugin-perm-device-access")).toContain("permissions.deviceAccess");
    expect(msg("plugin-perm-triggers")).toContain("permissions.triggers");
    expect(msg("plugin-perm-inbox")).toContain("permissions.inbox");
    expect(msg("plugin-perm-agents")).toContain("permissions.agents");
    expect(msg("plugin-perm-conversations")).toContain("permissions.conversations");
    expect(msg("plugin-perm-people")).toContain("permissions.people");
  });
});

describe("动态值与豁免", () => {
  it("requires a reason to exempt dynamic routes and tool registrations", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-dynamic")]);
    // Include the final line whose exemption lacks a reason.
    expect(f.map((x) => x.line)).toEqual([...flagged("plugin-perm-dynamic"), 18]);
    expect(f.map((x) => x.rule)).toEqual(["perm-http", "perm-tools", "perm-tools", "perm-tools"]);
    expect(f[0]?.message).toContain("Cannot statically confirm");
    expect(f[3]?.message).toContain("reason");
  });
});

describe("豁免注释只放行「无法静态确认」", () => {
  it("明确违规（secrets / http / tools / capability / storage / models / ui）带豁免注释仍报", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-marker")]);
    expect(f.map((x) => x.line)).toEqual(flagged("plugin-perm-marker"));
    expect(f.map((x) => x.rule)).toEqual([
      "perm-secrets",
      "perm-http",
      "perm-tools",
      "perm-extension-point",
      "perm-storage",
      "perm-models",
      "perm-ui",
    ]);
    expect(f.some((x) => x.message.includes("Cannot statically"))).toBe(false);
  });
});

describe("perm-ui 的动态 id 与别名", () => {
  it("动态 id 与 ctx.ui 别名报无法静态确认，带原因的豁免不报", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-ui")]);
    const unconfirmed = f.filter((x) => x.message.includes("Cannot statically confirm"));
    expect(unconfirmed.length).toBe(2);
    expect(f.filter((x) => x.message.includes("is not declared")).length).toBe(3);
  });
});

describe("perm-ui and components", () => {
  it("ctx.ui.view on a component id passes perm-ui", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-ui-components")]);
    // view and action on the component id pass; only the undeclared id is reported
    expect(f.map((x) => x.line)).toEqual(flagged("plugin-perm-ui-components"));
    expect(f.map((x) => x.rule)).toEqual(["perm-ui"]);
    expect(f[0]?.message).toContain("permissions.ui.components");
  });
});

describe("perm-ui and ctx.ui.query", () => {
  it("ctx.ui.query passes on a component id and is reported on a view id or an undeclared id", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-ui-query")]);
    expect(f.map((x) => x.line)).toEqual(flagged("plugin-perm-ui-query"));
    expect(f.map((x) => x.rule)).toEqual(["perm-ui", "perm-ui"]);
    expect(f.every((x) => x.message.includes("permissions.ui.components"))).toBe(true);
    expect(f.some((x) => x.message.includes("Cannot statically"))).toBe(false);
  });
});

describe("perm-hooks", () => {
  it("undeclared mount or policy mount is reported; a variable mount cannot be confirmed; declared mounts pass", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-hooks")]);
    expect(f.map((x) => x.line)).toEqual(flagged("plugin-perm-hooks"));
    expect(f[0]?.message).toContain('Policy hook "tool.preExecute" is not declared');
    expect(f[1]?.message).toContain("Cannot statically confirm");
    expect(f[2]?.message).toContain('Hook "tool.postExecute" is not declared');
    expect(f[3]?.message).toContain("Cannot statically confirm how ctx.hooks is used");
  });
});

describe("perm-setup-check", () => {
  it("undeclared id fails perm-setup-check, even with an exemption comment", () => {
    const d = "plugin-perm-setup-check-undeclared";
    const f = checkPluginPermissions([fixture(d)]);
    expect(f.map((x) => x.line)).toEqual(flagged(d));
    expect(f.every((x) => x.rule === "perm-setup-check")).toBe(true);
    expect(f[0]?.message).toContain('Setup check "bot-scopes" is not declared');
    expect(f[0]?.message).toContain("permissions.setupChecks");
    expect(f[1]?.message).toContain('Setup check "app-token" is not declared');
    expect(f.some((x) => x.message.includes("Cannot statically"))).toBe(false);
  });

  it('dynamic id reports "Cannot statically confirm"; exempted dynamic id passes; empty reason fails', () => {
    const d = "plugin-perm-setup-check-dynamic";
    const f = checkPluginPermissions([fixture(d)]);
    // the FLAG lines, plus the last call whose exemption has an empty reason
    expect(f.map((x) => x.line)).toEqual([...flagged(d), 19]);
    expect(f.every((x) => x.rule === "perm-setup-check")).toBe(true);
    expect(f[0]?.message).toContain("Cannot statically confirm the ctx.setup.check id");
    expect(f[1]?.message).toContain("Cannot statically confirm how ctx.setup is used");
    expect(f[2]?.message).toContain("reason");
  });

  it("declared literal and same-file const pass (also through a same-file function)", () => {
    expect(checkPluginPermissions([fixture("plugin-perm-setup-check-ok")])).toEqual([]);
  });
});

describe("解构、计算成员与参数默认值", () => {
  it("解构 ctx / 计算成员 / 解构参数报无法静态确认（带原因的豁免不报）；默认值参数照常跟踪", () => {
    const f = checkPluginPermissions([fixture("plugin-perm-destructure")]);
    expect(f.map((x) => x.line)).toEqual(flagged("plugin-perm-destructure"));
    expect(f.map((x) => x.rule)).toEqual([
      "perm-reserved",
      "perm-reserved",
      "perm-reserved",
      "perm-secrets",
    ]);
    expect(f[0]?.message).toContain("Cannot statically confirm");
    expect(f[3]?.message).toContain("permissions.secrets");
  });
});

describe("正例与解析失败", () => {
  it("clean fixture（别名、传给同文件函数的 ctx、同文件 const）通过", () => {
    expect(checkPluginPermissions([fixture("plugin-perm-clean")])).toEqual([]);
  });

  it("语法错误 -> parse-error（不能静默放过）", () => {
    const d = mkdtempSync(join(tmpdir(), "capybara-pp-"));
    try {
      writeFileSync(join(d, "index.ts"), "const = ;;; let\n");
      expect(checkPluginPermissions([d]).map((x) => x.rule)).toEqual(["parse-error"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

it("checks bare and inline members without treating a family as a blanket declaration", () => {
  const dir = mkdtempSync(join(tmpdir(), "capybara-inline-permissions-"));
  try {
    writeFileSync(
      join(dir, "index.ts"),
      `
      const purpose = { en: "Read test records", zh: "读取测试记录" };
      const covered = ["read", "list"];
      defineExtension({
        permissions: {
          storage: { purpose },
          tools: [{ covers: covered, purpose }, { value: "search", purpose }],
          http: [{ covers: [{ method: "GET", path: "/records", access: "public" }], purpose }],
        },
        setup(ctx) {
          ctx.storage.get("example");
          ctx.http.registerRouter({ "GET /records": () => {} });
          ctx.tools.register({ name: "read" });
          ctx.tools.register({ name: "list" });
          ctx.tools.register({ name: "search" });
          ctx.tools.register({ name: "write" });
        },
      });
    `,
    );
    const findings = checkPluginPermissions([dir]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      rule: "perm-tools",
      message: expect.stringContaining("write"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Revocable capability declarations", () => {
  it("reports undeclared or disabled capabilities where they are accessed", () => {
    const dir = "plugin-perm-revocable-missing";
    const findings = checkPluginPermissions([fixture(dir)]);
    expect(findings.map(({ file, line }) => [file, line])).toEqual([
      ...flagged(dir).map((line) => [fixture(`${dir}/src/index.ts`), line]),
      [fixture(`${dir}/src/jobs.ts`), 2],
    ]);
    expect(findings.map(({ rule }) => rule)).toEqual(Array(6).fill("capability-undeclared"));
    for (const [index, name] of ["kv", "bus", "outbox", "lock", "lock", "queue"].entries()) {
      expect(findings[index]?.message).toContain(`permissions.${name}`);
    }
  });

  it("accepts boolean and purpose-bearing declarations", () => {
    expect(checkPluginPermissions([fixture("plugin-perm-revocable-declared")])).toEqual([]);
  });
});

it("checks config references against reviewed credential declaration IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "capybara-placement-check-"));
  try {
    writeFileSync(
      join(dir, "index.ts"),
      `
      import { defineExtension } from "@capybara-hq/plugin-sdk";
      export default defineExtension({
        name: "test", provides: ["web-search@1"],
        permissions: { credentialPlacements: [{ id: "search" }] },
        setup(ctx) {
          void ctx.secrets.configReference("search");
          void ctx.secrets.configReference("other");
        },
      });
    `,
    );
    const findings = checkPluginPermissions([dir]);
    expect(findings.map(({ rule }) => rule)).toEqual(["perm-secrets"]);
    expect(findings[0]?.message).toContain("permissions.credentialPlacements");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
