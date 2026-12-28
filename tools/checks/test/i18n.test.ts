import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  checkDesignI18n,
  checkI18n,
  checkSourceZh,
  checkWebI18nKeys,
  flattenKeys,
} from "../src/i18n.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/i18n/${name}`, import.meta.url));
const webMessages = fileURLToPath(new URL("../../../apps/web/messages", import.meta.url));
const designMessages = fileURLToPath(
  new URL("../../../packages/design/src/i18n.ts", import.meta.url),
);

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dirWith = (files: Record<string, string>): string => {
  const d = mkdtempSync(join(tmpdir(), "capybara-i18n-"));
  tmp.push(d);
  for (const [name, body] of Object.entries(files)) {
    const full = join(d, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return d;
};

describe("flattenKeys", () => {
  it("嵌套对象展平为点路径，只收叶子", () => {
    expect(flattenKeys({ a: { b: "x", c: { d: "y" } }, e: "z" })).toEqual(["a.b", "a.c.d", "e"]);
  });
});

describe("checkI18n", () => {
  it("missing-key -> 恰好 1 条 i18n-missing-key，点路径正确，带修正方法", () => {
    const f = checkI18n(fixture("missing-key"));
    expect(f.map((x) => x.rule)).toEqual(["i18n-missing-key"]);
    expect(f[0]?.message).toContain("common.cancel");
    expect(f[0]?.message).toContain("在 en.json 中补上该 key");
    expect(f[0]?.file).toMatch(/en\.json$/);
  });

  it("extra-key -> 恰好 1 条 i18n-extra-key，点路径正确，行号指向该 key", () => {
    const f = checkI18n(fixture("extra-key"));
    expect(f.map((x) => x.rule)).toEqual(["i18n-extra-key"]);
    expect(f[0]?.message).toContain("login.subtitle");
    expect(f[0]?.message).toContain("删除该 key");
    expect(f[0]?.line).toBe(7);
  });

  it("同名 key 一边是对象一边是字符串 -> 缺失与多出各报一条", () => {
    const d = dirWith({ "zh.json": '{"a":{"b":"x"}}', "en.json": '{"a":"x"}' });
    const f = checkI18n(d);
    expect(f.map((x) => x.rule)).toEqual(["i18n-missing-key", "i18n-extra-key"]);
    expect(f[0]?.message).toContain("「a.b」");
    expect(f[1]?.message).toContain("「a」");
  });

  it("文案文件缺失 -> i18n-missing-file（不会空扫描假绿）", () => {
    const d = dirWith({ "zh.json": '{"a":"x"}' });
    expect(checkI18n(d).map((x) => x.rule)).toEqual(["i18n-missing-file"]);
    expect(checkI18n(join(d, "nope")).map((x) => x.rule)).toEqual([
      "i18n-missing-file",
      "i18n-missing-file",
    ]);
  });

  it("a message next-intl cannot parse (an unescaped tag, an unclosed brace) -> i18n-invalid-message", () => {
    const d = dirWith({
      "zh.json": '{"a":{"ok":"共 {count} 个","tag":"例如 1.0.0+git.<sha>"}}',
      "en.json": '{"a":{"ok":"{count} in all","tag":"for example 1.0.0+git.<commit>."}}',
    });
    const f = checkI18n(d);
    expect(f.map((x) => [x.rule, x.file.endsWith("zh.json")])).toEqual([
      ["i18n-invalid-message", true],
      ["i18n-invalid-message", false],
    ]);
    expect(f[1]?.message).toContain("「a.tag」");
    expect(f[1]?.message).toContain("UNCLOSED_TAG");

    const brace = dirWith({ "zh.json": '{"b":"{count"}', "en.json": '{"b":"x"}' });
    expect(checkI18n(brace).map((x) => x.rule)).toEqual(["i18n-invalid-message"]);
  });

  it("quoted brackets, rich-text tags and plurals are valid messages", () => {
    const d = dirWith({
      "zh.json": `{"q":"'<'commit'>'","r":"<b>粗</b>","p":"{n, plural, one {# 个} other {# 个}}"}`,
      "en.json": `{"q":"'<'commit'>'","r":"<b>bold</b>","p":"{n, plural, one {# item} other {# items}}"}`,
    });
    expect(checkI18n(d)).toEqual([]);
  });

  it("a title, label or button ending with a period -> i18n-label-period (zh and en)", () => {
    const f = checkI18n(fixture("label-period"));
    expect(f.map((x) => [x.rule, x.file.endsWith("zh.json") ? "zh" : "en"])).toEqual([
      ["i18n-label-period", "zh"],
      ["i18n-label-period", "zh"],
      ["i18n-label-period", "en"],
    ]);
    expect(f.map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "agents.form.submit",
      "agents.form.confirmLabel",
      "agents.title",
    ]);
    // the line points at the key; sentences (hints) and an ellipsis are fine
    expect(f[0]?.line).toBe(5);
  });

  it("label keys: the last segment or its camelCase last word, case-insensitive", () => {
    const d = dirWith({
      "zh.json": JSON.stringify({
        a: { Title: "x。", pageTitle: "y。", subtitle: "z。", titled: "w。", menuItem: "v。" },
      }),
      "en.json": JSON.stringify({
        a: { Title: "x", pageTitle: "y", subtitle: "z.", titled: "w.", menuItem: "v" },
      }),
    });
    expect(checkI18n(d).map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "a.Title",
      "a.pageTitle",
      "a.menuItem",
    ]);
  });

  it("three dots in a message -> i18n-ellipsis (zh and en), the single character is fine", () => {
    const f = checkI18n(fixture("ellipsis"));
    expect(f.map((x) => [x.rule, x.file.endsWith("zh.json") ? "zh" : "en"])).toEqual([
      ["i18n-ellipsis", "zh"],
      ["i18n-ellipsis", "zh"],
      ["i18n-ellipsis", "en"],
      ["i18n-ellipsis", "en"],
    ]);
    expect(f[0]?.message).toContain("org.delete");
    expect(f[0]?.line).toBe(3);
  });

  it("a half-width ? ! : ; right after a CJK character in zh -> i18n-cjk-halfwidth", () => {
    const f = checkI18n(fixture("cjk-halfwidth"));
    expect(f.map((x) => x.rule)).toEqual(Array(4).fill("i18n-cjk-halfwidth"));
    expect(f.every((x) => x.file.endsWith("zh.json"))).toBe(true);
    expect(f.map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "chat.placeholder",
      "chat.warn",
      "chat.colon",
      "chat.semi",
    ]);
  });

  it("企业 or another name for the super admin in a zh message -> i18n-zh-enterprise (zh only; en may say enterprise)", () => {
    const f = checkI18n(fixture("zh-enterprise"));
    expect(f.map((x) => x.rule)).toEqual(Array(5).fill("i18n-zh-enterprise"));
    expect(f.every((x) => x.file.endsWith("zh.json"))).toBe(true);
    expect(f.map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "admin.role",
      "admin.catalog",
      "admin.platformAdmin",
      "admin.systemAdmin",
      "admin.shortAdmin",
    ]);
    expect(f[0]?.message).toContain("超级管理员");
    expect(f[0]?.line).toBe(3);
  });

  it("the Latin word agent in a zh message -> i18n-zh-agent; placeholders and select keys are not text", () => {
    const f = checkI18n(fixture("zh-agent"));
    expect(f.map((x) => x.rule)).toEqual(Array(4).fill("i18n-zh-agent"));
    expect(f.every((x) => x.file.endsWith("zh.json"))).toBe(true);
    expect(f.map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "agents.title",
      "agents.new",
      "agents.sub",
      "agents.branch",
    ]);
    expect(f[1]?.message).toContain("智能体");
  });

  it("the literal Capybara in a message -> i18n-product-name; {product}, program and format names, and the allowlist pass", () => {
    const f = checkI18n(fixture("product-name"));
    expect(f.map((x) => x.rule)).toEqual(["i18n-product-name", "i18n-product-name"]);
    expect(f.every((x) => x.file.endsWith("zh.json"))).toBe(true);
    expect(f.map((x) => x.message.match(/「([^」]+)」/)?.[1])).toEqual([
      "bind.goHome",
      "bind.select",
    ]);
    expect(f[0]?.message).toContain("{product}");
  });

  it("JSON 解析失败 -> i18n-invalid-json", () => {
    const d = dirWith({ "zh.json": '{"a":"x"}', "en.json": "{" });
    expect(checkI18n(d).map((x) => x.rule)).toEqual(["i18n-invalid-json"]);
  });
});

describe("checkDesignI18n", () => {
  it("applies the zh word rules to the design system's zh strings; en and placeholders pass", () => {
    const file = join(fixture("design-zh"), "i18n.ts");
    const f = checkDesignI18n(file);
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["i18n-zh-agent", 4],
      ["i18n-zh-enterprise", 5],
    ]);
    expect(f.every((x) => x.file === file)).toBe(true);
    expect(f[0]?.message).toContain("nav.agents");
    expect(f[1]?.message).toContain("平台");
  });

  it("an entry of the zh object that is not a plain string literal cannot be confirmed", () => {
    const file = join(fixture("design-unreadable"), "i18n.ts");
    const f = checkDesignI18n(file);
    expect(f.map((x) => [x.rule, x.line])).toEqual([["i18n-design-unreadable", 3]]);
    expect(f[0]?.message).toContain("cannot be confirmed statically");
  });

  it("a file without a zh object is reported", () => {
    const d = dirWith({ "i18n.ts": "export const en = {};\n" });
    expect(checkDesignI18n(join(d, "i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
    ]);
  });

  it("follows local relative spreads into submodules and passes clean split zh tables", () => {
    const d = dirWith({
      "i18n/zh-core.ts":
        'export const zhCore = {\n  "ok": "完成",\n  "new": "新建 {agent}",\n} as const;\n',
      "i18n/zh-features.ts":
        'export const zhFeatures = {\n  "sub.running": "正在运行 {n} 个子智能体",\n};\n',
      "i18n.ts": [
        'import { zhCore } from "./i18n/zh-core";',
        'import { zhFeatures } from "./i18n/zh-features";',
        "const zh = {",
        "  ...zhCore,",
        "  ...zhFeatures,",
        "};",
        'export const en = { ok: "Enterprise Agent" };',
        "",
      ].join("\n"),
    });
    expect(checkDesignI18n(join(d, "i18n.ts"))).toEqual([]);
  });

  it("flags banned zh words inside imported submodules and transitive spreads", () => {
    const d = dirWith({
      "i18n/zh-leaf.ts": [
        "export const zhLeaf = {",
        '  "nav.agents": "Agents",',
        '  "nav.catalog": "企业目录",',
        '  "sub.kind": "子代理",',
        '  "nav.new": "新建 {agent}",',
        "};",
        "",
      ].join("\n"),
      "i18n/zh-mid.ts": [
        'import { zhLeaf } from "./zh-leaf";',
        "export const zhMid = {",
        "  ...zhLeaf,",
        "};",
        "",
      ].join("\n"),
      "i18n.ts": [
        'import { zhMid } from "./i18n/zh-mid";',
        "const zh = {",
        "  ...zhMid,",
        "};",
        "",
      ].join("\n"),
    });
    const f = checkDesignI18n(join(d, "i18n.ts"));
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["i18n-zh-agent", 2],
      ["i18n-zh-enterprise", 3],
      ["i18n-zh-subagent", 4],
    ]);
    expect(f.every((x) => x.file === join(d, "i18n/zh-leaf.ts"))).toBe(true);
  });

  it("flags unreadable entries and unresolvable spreads inside imported submodules", () => {
    const d = dirWith({
      "i18n/zh-bad.ts": [
        "export const zhBad = {",
        '  "ok": "完成",',
        '  "joined": "新建" + " agent",',
        "  ...unknownSpread,",
        "};",
        "",
      ].join("\n"),
      "i18n.ts": [
        'import { zhBad } from "./i18n/zh-bad";',
        "const zh = {",
        "  ...zhBad,",
        "};",
        "",
      ].join("\n"),
    });
    const f = checkDesignI18n(join(d, "i18n.ts"));
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["i18n-design-unreadable", 3],
      ["i18n-design-unreadable", 4],
    ]);
    expect(f.every((x) => x.file === join(d, "i18n/zh-bad.ts"))).toBe(true);
  });

  it("fails closed on missing, external, non-static, mutable, or circular spread targets", () => {
    const missing = dirWith({
      "i18n.ts": 'import { zhMissing } from "./i18n/missing";\nconst zh = { ...zhMissing };\n',
    });
    expect(checkDesignI18n(join(missing, "i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
    ]);

    const external = dirWith({
      "i18n.ts": 'import { zhExt } from "some-package";\nconst zh = { ...zhExt };\n',
    });
    expect(checkDesignI18n(join(external, "i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
    ]);

    const dynamic = dirWith({
      "i18n/zh-dyn.ts": "export const zhDyn = build();\nexport let zhMut = { ok: '完成' };\n",
      "i18n.ts": [
        'import { zhDyn, zhMut } from "./i18n/zh-dyn";',
        "const zh = {",
        "  ...zhDyn,",
        "  ...zhMut,",
        "};",
        "",
      ].join("\n"),
    });
    expect(checkDesignI18n(join(dynamic, "i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
      "i18n-design-unreadable",
    ]);

    const cyclic = dirWith({
      "i18n/a.ts": 'import { b } from "./b";\nexport const a = { ...b };\n',
      "i18n/b.ts": 'import { a } from "./a";\nexport const b = { ...a };\n',
      "i18n.ts": 'import { a } from "./i18n/a";\nconst zh = { ...a };\n',
    });
    expect(checkDesignI18n(join(cyclic, "i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
    ]);

    const escaping = dirWith({
      "outside.ts": 'export const ext = { ok: "确定" };\n',
      "sub/i18n.ts": 'import { ext } from "../outside";\nconst zh = { ...ext };\n',
    });
    expect(checkDesignI18n(join(escaping, "sub/i18n.ts")).map((x) => x.rule)).toEqual([
      "i18n-design-unreadable",
    ]);
  });

  it("maps JS import extensions strictly to their matching TS counterpart", () => {
    const dir = dirWith({
      "i18n/part.ts": 'export const part = { ok: "确定" };\n',
      "i18n/part.mts": 'export const part = { bad: "企业管理" };\n',
      "i18n/part.tsx": 'export const jsxPart = { bad: "子代理" };\n',
      "i18n.ts": [
        'import { part as tsPart } from "./i18n/part.js";',
        'import { part as mtsPart } from "./i18n/part.mjs";',
        'import { jsxPart } from "./i18n/part.jsx";',
        "const zh = { ...tsPart, ...mtsPart, ...jsxPart };",
      ].join("\n"),
    });
    const f = checkDesignI18n(join(dir, "i18n.ts"));
    expect(f.map((x) => [x.file.slice(dir.length + 1), x.rule])).toEqual([
      ["i18n/part.mts", "i18n-zh-enterprise"],
      ["i18n/part.tsx", "i18n-zh-subagent"],
    ]);
  });
});

describe("checkWebI18nKeys", () => {
  it("flags static keys missing from zh.json, per translator namespace and scope", () => {
    const dir = fixture("unknown-key");
    const f = checkWebI18nKeys(join(dir, "src"), join(dir, "messages"));
    expect(f.map((x) => [x.rule, x.line, x.message.split(" ")[0]])).toEqual([
      ["i18n-unknown-key", 7, "page.missing"],
      ["i18n-unknown-key", 10, "page.group"],
      ["i18n-unknown-key", 14, "page.nope"],
      ["i18n-unknown-key", 22, "page.group.b"],
      ["i18n-unknown-key", 27, "other.anything"],
    ]);
    expect(f[1]?.message).toContain("a group, not a message");
    expect(f.every((x) => x.file.endsWith("view.tsx"))).toBe(true);
  });
});

describe("checkSourceZh", () => {
  it("applies the zh word rules to zh: strings in source; en, tests and clean strings pass", () => {
    const dir = fixture("source-zh");
    const f = checkSourceZh([dir]);
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["i18n-zh-subagent", 2],
      ["i18n-zh-agent", 3],
      ["i18n-zh-enterprise", 4],
    ]);
    expect(f.every((x) => x.file.endsWith("labels.ts"))).toBe(true);
    expect(f[0]?.message).toContain("子智能体");
  });

  it("子代理 in a zh message -> i18n-zh-subagent", () => {
    const d = dirWith({ "zh.json": '{"a":"子代理"}', "en.json": '{"a":"Sub-agent"}' });
    expect(checkI18n(d).map((x) => x.rule)).toEqual(["i18n-zh-subagent"]);
  });
});

describe("audit area message keys", () => {
  it("reports an area missing from both locales once, even when it has several actions", () => {
    const src = dirWith({});
    const lib = join(src, "lib");
    mkdirSync(lib);
    const actions = join(lib, "audit-actions.ts");
    writeFileSync(
      actions,
      'export const AUDIT_ACTION_KEYS = {"account.created": "created", "data_erasure.first": "first", "data_erasure.second": "second"};',
    );
    const catalog = '{"admin":{"audit":{"filters":{"areas":{"account":"Account"}}}}}';
    const messages = dirWith({ "zh.json": catalog, "en.json": catalog });

    expect(checkI18n(messages)).toEqual([]);
    expect(checkWebI18nKeys(src, messages)).toEqual([
      expect.objectContaining({
        file: actions,
        rule: "i18n-unknown-key",
        message: expect.stringContaining("admin.audit.filters.areas.data_erasure"),
      }),
    ]);
  });
});

describe("the real tree", () => {
  // Whole-repo scans, far slower under a loaded parallel run than idle: in the hook, bounded by
  // hookTimeout, so the test timeout covers only the assertions.
  const web = fileURLToPath(new URL("../../../apps/web", import.meta.url));
  const packages = fileURLToPath(new URL("../../../packages", import.meta.url));
  let found: Record<"messages" | "design" | "webKeys" | "sourceZh", unknown[]>;
  beforeAll(() => {
    found = {
      messages: checkI18n(webMessages),
      design: checkDesignI18n(designMessages),
      webKeys: checkWebI18nKeys(join(web, "src"), join(web, "messages")),
      sourceZh: checkSourceZh([join(packages, "kernel/src"), join(packages, "plugin-sdk/src")]),
    };
  });

  it("仓库里的 apps/web/messages -> 0 条", () => {
    expect(found.messages).toEqual([]);
  });

  it("the design system's zh strings pass", () => {
    expect(found.design).toEqual([]);
  });

  it("the web app's keys all exist", () => {
    expect(found.webKeys).toEqual([]);
  });

  it("the kernel and SDK zh strings pass", () => {
    expect(found.sourceZh).toEqual([]);
  });
});
