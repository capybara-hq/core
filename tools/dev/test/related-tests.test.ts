import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMPUTED_IMPORTS,
  FAST_TEST_PROJECTS,
  fastTestProjects,
  selectRelatedTests,
  type TestProject,
} from "../src/related-tests.ts";

const projects: TestProject[] = [
  { name: "tools", include: ["tools/*/test/**/*.test.ts"], exclude: [], setupFiles: [] },
  {
    name: "web",
    include: ["apps/web/test/**/*.test.tsx"],
    exclude: [],
    setupFiles: ["apps/web/test/setup.ts"],
  },
  {
    name: "kernel-unit",
    include: ["packages/kernel/test/unit/*.test.ts"],
    exclude: [],
    setupFiles: [],
  },
];

const tree: Record<string, string> = {
  "packages/design/package.json": JSON.stringify({
    name: "@capybara-hq/design",
    exports: {
      ".": { "@capybara-hq/source": "./src/index.ts", default: "./dist/index.js" },
      "./icons/*": { "@capybara-hq/source": "./src/icons/*.ts", default: "./dist/icons/*.js" },
    },
  }),
  "packages/design/src/index.ts": 'export * from "./button.js";\n',
  "packages/design/src/button.ts": "export const button = 1;\n",
  "packages/design/src/icons/star.ts": "export const star = 1;\n",
  "apps/web/src/app/[id]/page.tsx": 'import View from "./view";\nexport default View;\n',
  "apps/web/src/app/[id]/view.tsx": 'import { label } from "@/lib/label";\nexport default label;\n',
  "apps/web/src/lib/label.ts":
    'import type { Shape } from "./shape";\nexport const label: Shape = 1;\n',
  "apps/web/src/lib/shape.ts": "export type Shape = number;\n",
  "apps/web/src/lib/lazy.ts": "export const lazy = 1;\n",
  "apps/web/messages/en.json": "{}\n",
  "apps/web/test/setup.ts": 'import "./support/clients";\n',
  "apps/web/test/support/clients.ts": 'import "../../src/lib/client";\n',
  "apps/web/src/lib/client.ts": "export const client = 1;\n",
  "apps/web/test/page.test.tsx": 'import Page from "../src/app/[id]/page";\nvoid Page;\n',
  "apps/web/test/lazy.test.tsx": 'const m = await import("../src/lib/lazy");\nvoid m;\n',
  "apps/web/test/button.test.tsx": 'import { button } from "@capybara-hq/design";\nvoid button;\n',
  "apps/web/test/star.test.tsx":
    'import { star } from "@capybara-hq/design/icons/star";\nvoid star;\n',
  "apps/web/test/text.test.tsx": 'import en from "../messages/en.json";\nvoid en;\n',
  "apps/web/test/support/query.tsx":
    "export const open = (file: string) => import(/* @vite-ignore */ file);\n",
  "apps/web/test/route.test.tsx": 'import { open } from "./support/query";\nvoid open;\n',
  "apps/web/src/app/home/page.tsx": "export default 1;\n",
  "packages/kernel/test/unit/computed.test.ts": "const f = String(1);\nawait import(f);\n",
  "packages/kernel/src/migrate.ts":
    'import { readdirSync } from "node:fs";\nexport const list = () => readdirSync("x");\n',
  "packages/kernel/src/math.ts": "export const add = 1;\n",
  "packages/kernel/src/migrations/0001_init.sql": "select 1;\n",
  "packages/kernel/test/unit/migrate.test.ts": 'import "../../src/migrate.js";\n',
  "packages/kernel/test/unit/math.test.ts": 'import "../../src/math.js";\n',
  "packages/kernel/test/unit/scan.test.ts": 'import { scan } from "../scan.js";\nscan();\n',
  "packages/kernel/test/scan.ts":
    'import { readFileSync } from "node:fs";\nexport const scan = () => readFileSync("a");\n',
  "packages/kernel/test/other.test.ts": 'import "../src/math.js";\n',
  "packages/kernel/test/unit-tests.json": "[]\n",
  "tools/checks/test/rule.test.ts": "export {};\n",
};

/** What every selection holds: the tools project and tests that read files or compute imports. */
const always = [
  "packages/kernel/test/unit/computed.test.ts",
  "packages/kernel/test/unit/scan.test.ts",
  "tools/checks/test/rule.test.ts",
];

describe("selectRelatedTests", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cap-related-"));
    for (const [file, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const select = (...changed: string[]) =>
    selectRelatedTests({ root, files: Object.keys(tree), changed, projects });
  /** The selected tests beyond the ones that always run. */
  const extra = (...changed: string[]) =>
    select(...changed).files?.filter((f) => !always.includes(f));

  it("without a related change runs only the tests that always run", () => {
    expect(select("docs/a.md", ".changeset/b.md", "apps/web/README.md").files).toEqual(always);
    expect(select().files).toEqual(always);
  });

  it("follows imports through route folders, the @/ alias and package exports", () => {
    expect(extra("apps/web/src/lib/label.ts")).toEqual([
      "apps/web/test/page.test.tsx",
      "apps/web/test/route.test.tsx",
    ]);
    expect(extra("packages/design/src/button.ts")).toEqual(["apps/web/test/button.test.tsx"]);
    expect(extra("packages/design/src/icons/star.ts")).toEqual(["apps/web/test/star.test.tsx"]);
  });

  it("follows dynamic imports and imported data files", () => {
    expect(extra("apps/web/src/lib/lazy.ts")).toEqual(["apps/web/test/lazy.test.tsx"]);
    expect(extra("apps/web/messages/en.json")).toEqual(["apps/web/test/text.test.tsx"]);
  });

  it("knows the pages the web tests' route helper can load", () => {
    expect(extra("apps/web/src/app/home/page.tsx")).toEqual(["apps/web/test/route.test.tsx"]);
  });

  it("ignores type-only imports: typecheck covers them", () => {
    expect(extra("apps/web/src/lib/shape.ts")).toEqual([]);
  });

  it("selects a changed test itself, and only tests of the fast projects", () => {
    expect(extra("apps/web/test/star.test.tsx")).toEqual(["apps/web/test/star.test.tsx"]);
    expect(extra("packages/kernel/src/math.ts")).toEqual([
      "packages/kernel/test/unit/math.test.ts",
    ]);
  });

  it("runs a whole project when what its setup file loads changed", () => {
    const web = Object.keys(tree).filter((f) => f.endsWith(".test.tsx"));
    expect(extra("apps/web/src/lib/client.ts")).toEqual(web.sort());
  });

  it("for a data file nothing imports, runs the tests of the package's code that reads files", () => {
    expect(extra("packages/kernel/src/migrations/0001_init.sql")).toEqual([
      "packages/kernel/test/unit/migrate.test.ts",
    ]);
    expect(extra("packages/kernel/src/migrations/0000_deleted.sql")).toEqual([
      "packages/kernel/test/unit/migrate.test.ts",
    ]);
  });

  it("selects nothing for deleted code: its importers changed too, or typecheck fails", () => {
    expect(extra("apps/web/src/lib/gone.ts")).toEqual([]);
  });

  it("selects nothing for the lists that only place tests in projects", () => {
    expect(extra("packages/kernel/test/unit-tests.json")).toEqual([]);
  });

  it("runs everything for shared configuration, the test kit and unknown files", () => {
    for (const file of [
      "package.json",
      "pnpm-lock.yaml",
      "vitest.config.ts",
      "tsconfig.base.json",
      "patches/x.patch",
      "packages/design/package.json",
      "packages/testing/src/index.ts",
      "unknown.bin",
    ]) {
      const got = select("apps/web/src/lib/label.ts", file);
      expect(got.files, file).toBeNull();
      expect(got.reason).toContain(file);
    }
  });

  it("counts the selected and the possible tests", () => {
    expect(select("apps/web/src/lib/label.ts")).toMatchObject({ total: 11 });
  });
});

describe("COMPUTED_IMPORTS", () => {
  it("names helpers that exist and still compute an import", () => {
    for (const file of Object.keys(COMPUTED_IMPORTS)) {
      const text = readFileSync(join(import.meta.dirname, "../../..", file), "utf8");
      expect(text, file).toMatch(/import\(\/\* @vite-ignore \*\//);
    }
  });
});

describe("fastTestProjects", () => {
  it("reads every fast project from the repository's vitest config", () => {
    const got = fastTestProjects(join(import.meta.dirname, "../../.."));
    expect(got.map((p) => p.name).sort()).toEqual([...FAST_TEST_PROJECTS].sort());
    expect(got.every((p) => p.include.length > 0)).toBe(true);
    expect(got.find((p) => p.name === "web")?.setupFiles).toEqual(["apps/web/test/setup.ts"]);
  });
});
