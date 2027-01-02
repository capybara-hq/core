// test-plugins-check: ignore-file -- plugin paths here are synthetic diffs, not plugin loads.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FULL_LOAD_INPUTS,
  FULL_LOAD_LABEL,
  FULL_SHARDS,
  ISOLATION_LOAD_INPUTS,
  isolationLoadPlan,
  loadWorkspace,
  planAll,
  planFromFiles,
  planVersionPr,
  toOutputs,
  type Workspace,
  type WorkspacePackage,
} from "../src/affected.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const pkg = (dir: string, deps: string[] = [], hasTests = true): WorkspacePackage => ({
  dir,
  name: `@x/${dir.split("/")[1]}`,
  deps: deps.map((d) => `@x/${d.split("/")[1]}`),
  hasTests,
});

/** A small workspace shaped like the real one. */
const ws: Workspace = {
  packages: [
    pkg("packages/sdk"),
    pkg("packages/kernel", ["packages/sdk", "packages/testing"]),
    pkg("packages/testing", ["packages/kernel", "packages/sdk"]),
    pkg("packages/design"),
    pkg("apps/web", ["packages/design"]),
    pkg("apps/capybara", ["packages/kernel", "packages/testing"]),
    pkg("plugins/todo", ["packages/sdk", "packages/testing"]),
    pkg("plugins/slack", ["packages/sdk", "packages/testing"]),
    pkg("plugins/lonely", ["packages/sdk"]),
    pkg("plugins/model-fake", ["packages/sdk"]),
    pkg("tools/checks", ["packages/kernel"]),
    pkg("tools/worktree"),
    pkg("tools/ci"),
    pkg("tools/release"),
    pkg("packages/plugin-tools", ["packages/sdk"]),
    pkg("tools/no-tests", [], false),
  ],
  testPlugins: {
    "packages/kernel/test": ["todo", "slack"],
    "apps/web/e2e": ["todo"],
  },
};

const plan = (...files: string[]) => planFromFiles(files, ws);

describe("planFromFiles: run everything", () => {
  it.each([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "vitest.config.ts",
    "tsconfig.json",
    "tsconfig.base.json",
    "tsconfig.test.json",
    "biome.json",
    ".github/workflows/ci.yml",
    ".github/scripts/anything.sh",
    ".github/workflows/new-workflow.yml",
    "tools/ci/test-plugins.json",
    "tools/ci/src/affected.ts",
    "packages/testing/src/containers.ts",
    "packages/testing/README.md",
    // Outside every workspace package and not a doc: unknown, so everything.
    "docker/compose.dev.yaml",
    "docker/kernel.Dockerfile",
    "docker/test/compose-smoke.sh",
    ".dockerignore",
    "commitlint.config.ts",
    "tools/fixtures/vectors.json",
    "LICENSE",
  ])("%s", (f) => {
    const p = plan("plugins/slack/src/index.ts", f);
    expect(p.all).toBe(true);
    expect(p).toMatchObject({
      test: true,
      shards: FULL_SHARDS,
      web: true,
      visual: true,
      e2e: true,
      docker: true,
    });
    expect(p.testDirs).toEqual([]);
    expect(p.reason).toContain(f);
  });

  it("only root files of those names count: a package's own package.json / tsconfig does not", () => {
    expect(plan("plugins/lonely/package.json", "plugins/lonely/tsconfig.json").all).toBe(false);
  });

  it("planAll (push to main, diff unavailable)", () => {
    expect(planAll("push")).toMatchObject({
      all: true,
      test: true,
      e2e: true,
      docker: true,
      reason: "push",
    });
  });
});

describe("planFromFiles: docs-only fast path", () => {
  it.each([
    [["docs/plan.md"]],
    [["docs/design/README.md", "README.md", "AGENTS.md"]],
    [[".claude/skills/x/SKILL.md", ".gitignore", ".changeset/brave-cats.md"]],
    [[".agents/skills/writing-extensions/SKILL.md"]],
    [[".agents/skills/x/scripts/helper.sh", ".agents/skills/x/reference.json"]],
    [[".github/CODEOWNERS", ".github/workflows/cla.yml", ".github/workflows/community.yml"]],
    [[".github/workflows/visual-update.yml", ".github/workflows/reference-update.yml"]],
    [[".github/workflows/merge-queue.yml"]],
    [[".github/workflows/pr-event.yml"]],
    [[".github/workflows/node-bump.yml"]],
    [[]],
    [["", "  "]],
  ])("%j runs nothing", (files) => {
    expect(planFromFiles(files, ws)).toMatchObject({
      all: false,
      test: false,
      web: false,
      visual: false,
      e2e: false,
      docker: false,
      testDirs: [],
    });
  });
});

describe("planFromFiles: by diff", () => {
  it("a plugin nothing depends on: its own tests plus the kernel tests that load it", () => {
    expect(plan("plugins/slack/src/index.ts")).toMatchObject({
      all: false,
      testDirs: ["packages/kernel", "plugins/slack", "tools/checks"],
      shards: FULL_SHARDS,
      web: false,
      visual: false,
      e2e: false,
      docker: false,
    });
  });

  it("a plugin no other test loads: one shard", () => {
    expect(plan("plugins/lonely/src/index.ts")).toMatchObject({
      testDirs: ["plugins/lonely", "tools/checks"],
      shards: 1,
      e2e: false,
    });
  });

  it("files inside a package count for it, docs included", () => {
    expect(plan("plugins/lonely/README.md").testDirs).toEqual(["plugins/lonely", "tools/checks"]);
  });

  it("a plugin e2e loads runs e2e", () => {
    expect(plan("plugins/todo/src/index.ts")).toMatchObject({ e2e: true, web: false });
  });

  it("design: design and web tests, web build, visual and e2e; no kernel", () => {
    expect(plan("packages/design/src/button.tsx")).toMatchObject({
      testDirs: ["apps/web", "packages/design", "tools/checks"],
      shards: 1,
      web: true,
      visual: true,
      e2e: true,
    });
  });

  it("the sdk: every dependent, transitively", () => {
    const p = plan("packages/sdk/src/index.ts");
    expect(p.testDirs).toEqual([
      "apps/capybara",
      "packages/kernel",
      "packages/plugin-tools",
      "packages/sdk",
      "packages/testing",
      "plugins/lonely",
      "plugins/model-fake",
      "plugins/slack",
      "plugins/todo",
      "tools/checks",
    ]);
    expect(p).toMatchObject({ shards: FULL_SHARDS, web: false, visual: false, e2e: true });
  });

  it("the kernel runs e2e but not the web build or visual", () => {
    expect(plan("packages/kernel/src/kernel.ts")).toMatchObject({ e2e: true, web: false });
  });

  it("kernel sources also run the web tests, whose audit-action test scans them", () => {
    const src = plan("packages/kernel/src/extensions/realm-retirement.ts");
    expect(src.testDirs).toContain("apps/web");
    expect(src).toMatchObject({ web: false, visual: false });
    // a kernel test or migration-only change reads no audit literal the web test scans
    expect(plan("packages/kernel/test/kernel.test.ts").testDirs).not.toContain("apps/web");
  });

  it("runs the personal launcher and required storage tests on the Docker runner", () => {
    for (const file of [
      "docker/test/personal-smoke.sh",
      "docker/personal-store/slot.c",
      "packages/testing/test/personal-storage.container.test.ts",
      "packages/testing/fixtures/extensions/isolation-object-store/src/index.ts",
    ]) {
      expect(plan(file).docker, file).toBe(true);
    }
    expect(plan("tools/release/src/personal-manifest.ts")).toMatchObject({
      all: false,
      docker: true,
    });
    expect(plan("tools/release/src/unrelated.ts").docker).toBe(false);
    const workflow = readFileSync(
      new URL("../../../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    );
    const docker = workflow.split("\n  docker-tests:\n")[1]?.split(/\n {2}[a-z-]+:\n/)[0] ?? "";
    expect(docker).toContain("sh docker/test/personal-smoke.sh");
    expect(docker).toContain("pnpm exec tsc -b packages/plugin-tools packages/testing");
    expect(docker).toContain(
      "CAPYBARA_TEST_PERSONAL_STORAGE=1 pnpm exec vitest run --project testing-container --maxWorkers=1 packages/testing/test/personal-storage.container.test.ts",
    );
  });

  it("docker: the images' inputs (CLI and web closures) and the plugin the smoke test installs", () => {
    for (const f of [
      "apps/capybara/src/cli.ts",
      "apps/web/server.mjs",
      "apps/web/next.config.mjs",
      "apps/web/package.json",
      "apps/web/public/favicon.ico",
      "packages/design/package.json",
      "packages/kernel/src/kernel.ts",
      "packages/sdk/src/index.ts",
      "plugins/model-fake/src/index.ts",
    ]) {
      expect(plan(f).docker, f).toBe(true);
    }
    expect(plan("plugins/model-fake/src/index.ts")).toMatchObject({ e2e: false, docker: true });
    for (const f of [
      "plugins/todo/src/index.ts",
      "plugins/lonely/src/index.ts",
      "tools/checks/x.ts",
    ]) {
      expect(plan(f).docker, f).toBe(false);
    }
  });

  it("docker: web and design sources reach the image only through next build, which web runs", () => {
    for (const f of [
      "apps/web/src/app/page.tsx",
      "apps/web/messages/zh.json",
      "apps/web/e2e/chat.spec.ts",
      "apps/web/visual/sidebar.interaction.spec.ts",
      "apps/web/playwright.config.ts",
      "packages/design/src/button.tsx",
      "packages/design/test/button.test.tsx",
      "docs/design/tokens.json",
    ]) {
      expect(plan(f), f).toMatchObject({ web: true, docker: false });
    }
    // the kernel is also in the CLI image: a mixed diff still builds
    expect(plan("apps/web/src/app/page.tsx", "packages/kernel/src/kernel.ts").docker).toBe(true);
  });

  it("bootstrap.json (npm pins): the CLI tests, e2e and docker, explicitly", () => {
    // A workspace where the CLI does not reach the kernel: the manifest still runs them.
    const loose: Workspace = {
      ...ws,
      packages: ws.packages.map((p) => (p.dir === "apps/capybara" ? { ...p, deps: [] } : p)),
    };
    expect(planFromFiles(["packages/kernel/bootstrap.json"], loose)).toMatchObject({
      e2e: true,
      docker: true,
      bootstrapNetwork: true,
    });
    expect(planFromFiles(["packages/kernel/bootstrap.json"], loose).testDirs).toContain(
      "apps/capybara",
    );
    expect(planFromFiles(["packages/kernel/src/x.ts"], loose).testDirs).not.toContain(
      "apps/capybara",
    );
  });

  it("packages/plugin-tools (the plugin packer): its tests, the CLI tests and docker, not e2e", () => {
    expect(plan("packages/plugin-tools/src/pack/pack.ts")).toMatchObject({
      testDirs: ["apps/capybara", "packages/plugin-tools", "tools/checks"],
      e2e: false,
      docker: true,
      web: false,
    });
  });

  it("the network half of check:bootstrap runs only when one of its inputs changes", () => {
    for (const f of [
      "packages/kernel/bootstrap.json",
      // the check's own code
      "tools/checks/src/bootstrap.ts",
      "tools/checks/src/bootstrap-network.ts",
      "tools/checks/src/bootstrap-compose.ts",
      "tools/checks/src/cli/bootstrap.ts",
      "packages/plugin-tools/src/pack/npm.ts",
      "packages/plugin-sdk/src/bootstrap.ts",
      // docker/ belongs to no package: everything runs, the network check included
      "docker/sandbox-proxy/haproxy.cfg",
      "docker/compose.yaml",
      "docker/compose.dev.yaml",
    ]) {
      expect(plan(f).bootstrapNetwork, f).toBe(true);
    }
    for (const f of [
      "tools/checks/src/terms.ts",
      "tools/checks/test/bootstrap.test.ts",
      "packages/plugin-tools/src/pack/pack.ts",
    ]) {
      expect(plan(f).bootstrapNetwork, f).toBe(false);
    }
    // the publisher verifier and its trust material; these workspaces hold the package, so its
    // other files do not run everything
    const kernel: Workspace = { ...ws, packages: [...ws.packages, pkg("packages/kernel")] };
    for (const f of [
      "packages/kernel/src/packages/official-publisher.ts",
      "packages/kernel/src/packages/provenance.ts",
      "packages/kernel/src/packages/sigstore-trusted-root.json",
      "packages/kernel/src/packages/npm-publish-keys.json",
      // the permission lint each npm pin passes (bootstrap-permissions)
      "packages/kernel/src/extensions/execution-realm.ts",
      "packages/kernel/src/extensions/permission-set.ts",
      "packages/kernel/src/extensions/isolated/admission.ts",
      // and the kernel readers it unpacks and reads a pin with
      "packages/kernel/src/extensions/package.ts",
      "packages/kernel/src/extensions/bootstrap-packages.ts",
      "packages/kernel/src/extensions/bootstrap-review.ts",
      "packages/kernel/src/extensions/bootstrap-review/hash.ts",
      "packages/kernel/src/extensions/bootstrap-review/approve.ts",
      "packages/kernel/src/catalog/plugin-package.ts",
      "packages/kernel/src/packages/tgz.ts",
    ]) {
      expect(planFromFiles([f], kernel).bootstrapNetwork, f).toBe(true);
    }
    const tools: Workspace = { ...ws, packages: [...ws.packages, pkg("packages/plugin-tools")] };
    for (const f of [
      "packages/plugin-tools/src/check/permission-review.ts",
      "packages/plugin-tools/src/bootstrap/check.ts",
    ]) {
      expect(planFromFiles([f], tools).bootstrapNetwork, f).toBe(true);
    }
    const sdk: Workspace = { ...ws, packages: [...ws.packages, pkg("packages/plugin-sdk")] };
    const sdkPlan = (f: string) => planFromFiles([f], sdk);
    for (const f of [
      "packages/plugin-sdk/src/bootstrap.ts",
      "packages/plugin-sdk/src/permission-catalog.ts",
      "packages/plugin-sdk/src/permissions.ts",
    ]) {
      expect(sdkPlan(f).bootstrapNetwork, f).toBe(true);
    }
    for (const f of [
      "packages/plugin-sdk/src/device-provider.ts",
      "packages/plugin-sdk/test/bootstrap.test.ts",
    ]) {
      expect(sdkPlan(f).bootstrapNetwork, f).toBe(false);
    }
    expect(
      plan("packages/kernel/src/kernel.ts", "plugins/model-fake/src/index.ts").bootstrapNetwork,
    ).toBe(false);
    expect(plan("docs/plan.md").bootstrapNetwork).toBe(false);
    expect(plan(".github/workflows/ci.yml").bootstrapNetwork).toBe(true);
    expect(planAll("push").bootstrapNetwork).toBe(true);
  });

  it("the device's OS sandbox jobs run only for the device and the SDK's device files", () => {
    const device: Workspace = {
      ...ws,
      packages: [...ws.packages, pkg("packages/plugin-sdk"), pkg("packages/device")],
    };
    const devicePlan = (f: string) => planFromFiles([f], device);
    for (const f of [
      "packages/device/src/exec/linux-overlay.ts",
      "packages/device/test/runtime-backend-linux.test.ts",
      "packages/device/package.json",
      "packages/device/tools/runtime-manifest.ts",
      "packages/plugin-sdk/src/device-rules.ts",
      "packages/plugin-sdk/src/device-protocol.ts",
      "packages/plugin-sdk/src/dial-in.ts",
      "packages/plugin-sdk/src/network-classes.ts",
      "packages/plugin-sdk/src/canonical-host.ts",
      "packages/plugin-sdk/src/service-network.ts",
      "packages/plugin-sdk/src/service-network-access.ts",
      "packages/plugin-sdk/src/sandbox-write-denies.ts",
      "packages/plugin-sdk/src/device-provider.ts",
    ]) {
      expect(devicePlan(f).deviceOs, f).toBe(true);
    }
    for (const f of [
      "packages/device/README.md",
      "packages/device/CHANGELOG.md",
      "packages/plugin-sdk/src/model.ts",
      "packages/plugin-sdk/test/device-rules.test.ts",
      "packages/kernel/src/devices/x.ts",
      "docs/plan.md",
    ]) {
      expect(devicePlan(f).deviceOs, f).toBe(false);
    }
    // the runtime's patch and the CI files belong to no package: everything runs, these included
    for (const f of [
      "patches/@anthropic-ai__sandbox-runtime@0.0.81.patch",
      ".github/workflows/ci.yml",
      "tools/ci/src/affected.ts",
    ]) {
      expect(devicePlan(f).deviceOs, f).toBe(true);
    }
    expect(planAll("push").deviceOs).toBe(true);
    expect(toOutputs(devicePlan("packages/device/src/cli.ts"))["device-os"]).toBe("true");
  });

  it("packages without a test dir are not passed to vitest", () => {
    expect(plan("tools/no-tests/src/x.ts")).toMatchObject({ testDirs: ["tools/checks"] });
  });

  it("extra inputs outside packages map to the package whose tests read them", () => {
    expect(plan(".githooks/pre-push").testDirs).toEqual(["tools/checks", "tools/worktree"]);
    expect(plan(".claude/hooks/guard.sh").testDirs).toEqual(["tools/checks", "tools/worktree"]);
    expect(plan(".claude/settings.json").testDirs).toEqual(["tools/checks", "tools/worktree"]);
    expect(plan("docs/config.md").testDirs).toEqual(["tools/checks"]);
  });

  it("release.yml selects release tests and the personal launcher smoke", () => {
    expect(plan(".github/workflows/release.yml")).toMatchObject({
      all: false,
      testDirs: ["tools/checks", "tools/release"],
      docker: true,
      e2e: false,
    });
  });

  it("isolation-load.yml runs the workflow contract tests without a full CI run", () => {
    expect(plan(".github/workflows/isolation-load.yml")).toMatchObject({
      all: false,
      testDirs: ["tools/checks", "tools/ci"],
      docker: false,
      e2e: false,
    });
  });

  it("docs/design/tokens.json runs design (and what depends on it) and tools/checks", () => {
    expect(plan("docs/design/tokens.json")).toMatchObject({
      testDirs: ["apps/web", "packages/design", "tools/checks"],
      web: true,
    });
  });

  it.each(["pages/page-chat-new.html", "pages/pages.css", "pages/app.js", "sidebar.html"])(
    "reference source %s runs the visual job",
    (file) => {
      const input = `docs/design/reference/src/${file}`;
      expect(plan(input)).toMatchObject({ visual: true, web: false, e2e: false });
      expect(plan(input, "packages/kernel/src/index.ts").visual).toBe(true);
      expect(plan("docs/design/reference/sidebar-dark.png").visual).toBe(false);
    },
  );

  it("docs/design/spec.md runs design, web and the visual job (size tables, state lists)", () => {
    expect(plan("docs/design/spec.md")).toMatchObject({
      testDirs: ["apps/web", "packages/design", "tools/checks"],
      web: true,
      visual: true,
    });
  });

  it("web messages run the web tests and tools/checks (its error-copy test reads them)", () => {
    expect(plan("apps/web/messages/en.json").testDirs).toEqual(["apps/web", "tools/checks"]);
  });

  it("the longest package directory wins", () => {
    const nested: Workspace = { ...ws, packages: [...ws.packages, pkg("plugins/slack/sub")] };
    expect(planFromFiles(["plugins/slack/sub/x.ts"], nested).testDirs).toContain(
      "plugins/slack/sub",
    );
  });
});

describe("planVersionPr", () => {
  const files = ["docker/compose.yaml", "packages/kernel/package.json"];

  it("runs the images, the pins and the tests that read versions, not the whole suite", () => {
    expect(planVersionPr(files)).toMatchObject({
      all: false,
      test: true,
      testDirs: ["packages/plugin-sdk", "tools/checks", "tools/release"],
      shards: 1,
      web: false,
      visual: false,
      e2e: false,
      docker: true,
      bootstrapNetwork: true,
      deviceOs: false,
    });
  });

  it("keeps the device's OS sandbox jobs when the device itself is released", () => {
    expect(planVersionPr([...files, "packages/device/package.json"]).deviceOs).toBe(true);
  });

  it("names directories that exist and have tests", () => {
    const real = loadWorkspace(repoRoot).packages;
    for (const dir of planVersionPr(files).testDirs)
      expect(real.find((p) => p.dir === dir)?.hasTests, dir).toBe(true);
  });

  it("is reached only from the release branch of this repository, on a green main commit", () => {
    const text = readFileSync(
      new URL("../../../.github/workflows/ci.yml", import.meta.url),
      "utf8",
    );
    const job = text.split("\n  changes:\n")[1]?.split("\n  ci:\n")[0] ?? "";
    expect(job).toContain("github.head_ref == 'changeset-release/main'");
    expect(job).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job).toContain("head_sha=$base&event=push&branch=main&status=success");
    expect(job.match(/--version-pr/g)).toHaveLength(1);
    // A changed plan or workflow is judged first, by the shell, and runs everything.
    expect(job.indexOf("CI definition changed")).toBeLessThan(
      job.indexOf('cli.ts "${version_args[@]}"'),
    );
  });
});

describe("toOutputs", () => {
  it("full run: no filter, ten shards", () => {
    expect(toOutputs(planAll("push"))).toMatchObject({
      test: "true",
      "test-dirs": "",
      "test-shards": "[1,2,3,4,5,6,7,8,9,10]",
      "test-shard-total": "10",
      e2e: "true",
      docker: "true",
      "bootstrap-network": "true",
      "device-os": "true",
    });
  });

  it("by diff: directories end with a slash so plugins/openai doesn't match openai-compatible", () => {
    expect(toOutputs(plan("plugins/lonely/src/index.ts"))).toMatchObject({
      "test-dirs": "plugins/lonely/ tools/checks/",
      "test-shards": "[1]",
      "test-shard-total": "1",
      web: "false",
      docker: "false",
    });
  });
});

describe("the real workspace", () => {
  const real = loadWorkspace(repoRoot);

  it("reads every workspace package and the test-plugins mapping", () => {
    const dirs = real.packages.map((p) => p.dir);
    expect(dirs).toEqual(
      expect.arrayContaining(["packages/kernel", "apps/web", "plugins/model-fake"]),
    );
    // The official plugins live in capybara-hq/plugins; model-fake is the only plugin in core.
    expect(dirs.filter((d) => d.startsWith("plugins/"))).toEqual(["plugins/model-fake"]);
    expect(real.packages.find((p) => p.dir === "packages/testing")?.deps).toContain(
      "@capybara-hq/kernel",
    );
    // After phase A3a core tests load only model-fake (check:test-plugins, test-plugins-official)
    expect(real.testPlugins["packages/kernel/test"]).toEqual(["model-fake"]);
    expect(real.testPlugins).not.toHaveProperty("$comment");
    // bootstrap.json holds npm pins only: no workspace plugin directory is an input any more.
    expect(real).not.toHaveProperty("bootstrapPlugins");
  });

  it("a model-fake change reruns the core tests that load it", () => {
    const dirs = planFromFiles(["plugins/model-fake/src/index.ts"], real).testDirs;
    for (const dir of ["packages/kernel", "packages/plugin-tools", "packages/testing"]) {
      expect(dirs).toContain(dir);
    }
  });

  it("a testing change runs every test (plugin tests use its kernel helpers and fakes)", () => {
    const p = planFromFiles(["packages/testing/src/kernel-helpers.ts"], real);
    expect(p.all).toBe(true);
    expect(p.test).toBe(true);
  });

  it("docker runs for every directory the images or the compose smoke test are built from (P-12)", () => {
    for (const dir of [
      "apps/capybara",
      "packages/kernel",
      "packages/plugin-sdk",
      "plugins/model-fake",
      "packages/plugin-tools",
    ]) {
      expect(planFromFiles([`${dir}/src/x.ts`], real).docker, dir).toBe(true);
    }
    for (const dir of ["apps/web", "packages/design"]) {
      expect(planFromFiles([`${dir}/src/x.ts`], real).docker, dir).toBe(false);
      expect(planFromFiles([`${dir}/package.json`], real).docker, dir).toBe(true);
    }
    expect(planFromFiles(["tools/worktree/src/x.ts"], real).docker).toBe(false);
  });

  it("the CLI prints the outputs and runs everything when asked", () => {
    const run = (args: string[], input: string) =>
      execFileSync(process.execPath, [`${repoRoot}/tools/ci/src/cli.ts`, ...args], {
        input,
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: "" },
      });
    expect(run([], "packages/design/src/x.tsx\n")).toContain(
      "test-dirs=apps/web/ packages/design/ tools/checks/",
    );
    expect(run(["--all", "push to main"], "")).toContain("reason=push to main");
  });
});

describe("isolationLoadPlan", () => {
  const pr = (files: string[], labels: string[] = []) =>
    isolationLoadPlan({ event: "pull_request", files, labels });
  /** A concrete path a glob matches: `**` and `*` filled in. */
  const exampleOf = (glob: string) => glob.replaceAll("**", "a/b.ts").replaceAll("*", "x");

  it("runs the full ci profile on pushes to main, the nightly schedule and manual dispatches", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
      expect(isolationLoadPlan({ event, files: [], labels: [] })).toMatchObject({
        run: true,
        tier: "full",
      });
    }
  });

  it("runs the smoke profile on a dispatch that asks for it, and only there", () => {
    const plan = (event: string, requested: string) =>
      isolationLoadPlan({ event, files: [], labels: [], requested });
    expect(plan("workflow_dispatch", "smoke")).toMatchObject({ run: true, tier: "smoke" });
    expect(plan("workflow_dispatch", "full")).toMatchObject({ run: true, tier: "full" });
    expect(plan("schedule", "smoke")).toMatchObject({ run: true, tier: "full" });
  });

  it("skips a PR that touches none of the workflow's inputs", () => {
    expect(pr(["packages/design/src/button.tsx", "docs/x.md"])).toMatchObject({ run: false });
  });

  it.each(ISOLATION_LOAD_INPUTS)("starts on a PR that touches %s", (glob) => {
    expect(pr(["packages/design/src/button.tsx", exampleOf(glob)])).toMatchObject({ run: true });
  });

  it("runs the smoke profile on a PR that touches only isolation correctness code", () => {
    expect(
      pr([
        "packages/kernel/src/extensions/isolated/child-connector.ts",
        "packages/kernel/src/extensions/isolated/broker.ts",
        "packages/kernel/src/extensions/isolated/codecs/connector.ts",
        "packages/testing/src/isolation/harness.ts",
        "packages/testing/test/isolation.container.test.ts",
        ".github/workflows/isolation-load.yml",
        "docker/kernel.Dockerfile",
      ]),
    ).toMatchObject({ run: true, tier: "smoke" });
  });

  it.each([
    "packages/testing/test/storage-gateway.ts",
    "packages/testing/test/personal-storage/gates.ts",
  ])("runs both storage suites for a shared gateway change in %s", (file) => {
    expect(plan(file).docker).toBe(true);
    expect(pr([file])).toMatchObject({ run: true, tier: "smoke" });
  });

  it.each(FULL_LOAD_INPUTS)("runs the full ci profile on a PR that touches %s", (glob) => {
    const file = exampleOf(glob);
    expect(pr(["packages/kernel/src/extensions/isolated/child.ts", file])).toMatchObject({
      run: true,
      tier: "full",
      reason: expect.stringContaining(file),
    });
  });

  it.each([
    "lanes.ts",
    "lane-config.ts",
    "cold-start.ts",
    "engine-admission.ts",
    "node-budget.ts",
    "demand.ts",
    "capacity-overrides.ts",
    "capacity-overrides.controller.ts",
    "model-lane.ts",
    "rpc.ts",
    "rpc/transport.ts",
    "rpc-frame.ts",
    "rpc-stream.ts",
    "request-bus.ts",
    "child-request-bus.ts",
    "child-streams.ts",
    "codecs/framing.ts",
    "pg-upstream.ts",
    "pg-multiplexer.ts",
    "pg-multiplexer/backend-pool.ts",
  ])("counts the isolated host's %s as a performance path", (file) => {
    expect(pr([`packages/kernel/src/extensions/isolated/${file}`])).toMatchObject({ tier: "full" });
  });

  it.each([
    "packages/testing/fixtures/extensions/isolation-load-model/src/index.ts",
    "docker/extension-engine-proxy/haproxy.cfg",
    "packages/kernel/src/net/upgrade.ts",
    "packages/kernel/src/ctx/net.ts",
    "packages/kernel/src/ctx/net/fetch.ts",
    "packages/kernel/src/config/capacity-presets.ts",
  ])("counts %s as a performance path", (file) => {
    expect(pr([file])).toMatchObject({ tier: "full" });
  });

  it("does not take a file merely named like a performance path", () => {
    expect(
      pr([
        "packages/kernel/src/extensions/isolated/child.ts",
        "packages/kernel/test/extensions/isolated/lanes.test.ts",
        "packages/kernel/src/ctx/net-handle.ts",
        "packages/kernel/src/config/capacity-presets.md",
      ]),
    ).toMatchObject({ tier: "smoke" });
  });

  it("runs the full ci profile on any PR labelled full-load, inside the inputs or not", () => {
    expect(FULL_LOAD_LABEL).toBe("full-load");
    for (const files of [["packages/kernel/src/extensions/isolated/child.ts"], ["docs/x.md"]]) {
      expect(pr(files, ["ready", "full-load"])).toMatchObject({
        run: true,
        tier: "full",
        reason: expect.stringContaining("full-load"),
      });
    }
  });

  it("fails safe to the full profile when the PR diff is unknown", () => {
    expect(pr([])).toMatchObject({ run: true, tier: "full" });
    expect(pr(["", "  "])).toMatchObject({ run: true, tier: "full" });
  });

  it("the CLI prints whether to run, the tier and the reason", () => {
    const run = (args: string[], input: string) =>
      execFileSync(process.execPath, [`${repoRoot}/tools/ci/src/cli.ts`, ...args], {
        input,
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: "" },
      });
    const child = "packages/kernel/src/extensions/isolated/child.ts\n";
    expect(run(["--isolation-load-tier", "pull_request", ""], child)).toMatch(
      /^run=true\ntier=smoke$/m,
    );
    expect(run(["--isolation-load-tier", "pull_request", "full-load"], child)).toMatch(
      /^tier=full$/m,
    );
    expect(run(["--isolation-load-tier", "pull_request", ""], "docs/x.md\n")).toMatch(
      /^run=false$/m,
    );
    expect(run(["--isolation-load-tier", "schedule", ""], "")).toMatch(/^tier=full$/m);
    expect(run(["--isolation-load-tier", "workflow_dispatch", "", "smoke"], "")).toMatch(
      /^tier=smoke$/m,
    );
  });
});

describe("isolation-load workflow", () => {
  const workflow = readFileSync(
    new URL("../../../.github/workflows/isolation-load.yml", import.meta.url),
    "utf8",
  );

  it("keeps the regular profile and opts into short diagnostic spans explicitly", () => {
    expect(workflow).toMatch(
      / {6}profile:[\s\S]*?default: ci\s+options: \[ci, reference, channel-heavy\]/,
    );
    expect(workflow).toMatch(/ {6}spans:[\s\S]*?type: boolean\s+default: false/);
    expect(workflow).toContain('if [ "$PROFILE" != ci ]');
    expect(workflow).toContain("src/isolation-load/diagnose.ts");
  });

  it("schedules a nightly run", () => {
    expect(workflow).toMatch(/^ {2}schedule:\n {4}- cron: '25 19 \* \* \*'$/m);
  });

  // GitHub applies a paths filter to labeled events too: the plan job filters instead, so the
  // full-load label works on any PR and the inputs have one source (ISOLATION_LOAD_INPUTS).
  it("lets the plan job decide: no paths filter, labeled events, full-load only", () => {
    const pullRequest = /^ {2}pull_request:\n((?: {4}.*\n)+)/m.exec(workflow)?.[1] ?? "";
    expect(pullRequest).toMatch(/types: \[[^\]]*\blabeled\b[^\]]*\]/);
    expect(pullRequest).not.toContain("paths:");
    expect(workflow).toContain(`github.event.label.name == '${FULL_LOAD_LABEL}'`);
    expect(workflow).toContain("node tools/ci/src/cli.ts --isolation-load-tier");
    expect(workflow).toContain("needs: plan");
    expect(workflow).toContain("if: needs.plan.outputs.run == 'true'");
  });

  it("runs the profile the plan chose and checks the report names it", () => {
    expect(workflow).toContain(
      "LOAD_PROFILE: ${{ needs.plan.outputs.tier == 'smoke' && 'smoke' || 'ci' }}",
    );
    expect(workflow).toContain('isolation-load --profile "$LOAD_PROFILE"');
    expect(workflow).toContain("r.profile !== process.env.LOAD_PROFILE");
    // The harness self-test, the other self-tests and the load each get a runner of their own.
    expect(workflow).toContain(`'["harness-self-test","self-tests","load"]'`);
    expect(workflow).toContain("if: matrix.part == 'self-tests'");
  });

  it("holds the full tier to the smoke checks: no failed call, the sibling refused", () => {
    expect(workflow).toContain("failed calls in the ${arm.kind} arm");
    expect(workflow).toContain('r.revocation?.reason !== "refused"');
  });
});

describe("workflow Node version and cancellation", () => {
  const dir = new URL("../../../.github/workflows/", import.meta.url);
  const workflows = readdirSync(dir)
    .filter((f) => f.endsWith(".yml"))
    .map((f) => ({ name: f, text: readFileSync(new URL(f, dir), "utf8") }));

  it("pins the Node patch version in .node-version", () => {
    const pinned = readFileSync(new URL("../../../.node-version", import.meta.url), "utf8");
    expect(pinned).toMatch(/^24\.\d+\.\d+\n$/);
  });

  it("every setup-node step reads .node-version", () => {
    for (const { name, text } of workflows) {
      const steps = text.split(/\n\s+- /).filter((s) => s.includes("actions/setup-node@"));
      for (const step of steps) {
        expect(step, name).toContain("node-version-file: .node-version");
        expect(step, name).not.toMatch(/node-version: /);
      }
    }
  });

  it("cancels superseded runs on PRs only, so a main run always finishes", () => {
    for (const name of ["ci.yml", "isolation-load.yml"]) {
      const text = workflows.find((w) => w.name === name)?.text ?? "";
      expect(text, name).toMatch(
        /^concurrency:\n(?: {2}.*\n)*? {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
      );
    }
  });

  it("isolates draft PR runs in concurrency.group so a skipped draft run cannot cancel a ready run", () => {
    for (const name of ["ci.yml", "isolation-load.yml"]) {
      const text = workflows.find((w) => w.name === name)?.text ?? "";
      const group = /^concurrency:\n {2}group: (.+)$/m.exec(text)?.[1] ?? "";
      expect(group, name).toContain("github.event.pull_request.draft");
    }
  });
});
