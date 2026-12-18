import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./tools/ci/src/duration-sequencer.ts";

// 内部包 exports 里的 "@capybara-hq/source" 条件指向 src，测试直接跑源码而非可能过期的 dist。
// 其余是 Vite 服务端默认条件（设置 conditions 会替换默认值，所以要写全）。
const conditions = ["@capybara-hq/source", "module", "node", "development|production"];

/**
 * `CAPYBARA_TEST_WORKERS` caps vitest's worker pool, so a local run leaves the machine usable
 * (`CAPYBARA_TEST_WORKERS=4 pnpm verify`). Anything that is not a positive integer is ignored,
 * keeping today's behaviour (no cap: one worker per core).
 */
export function maxWorkersFromEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

const maxWorkers = maxWorkersFromEnv(process.env.CAPYBARA_TEST_WORKERS);
// The local control run for the performance comparison can select off. CI always enforces.
const kernelTestRls =
  !process.env.CI && process.env.CAPYBARA_TEST_RLS === "off" ? "off" : "enforce";

// Kernel test projects. Membership is a checked-in list, not a naming convention: unit tests are
// pure functions (no database, no container, no HTTP server, no queue and no Nest app); container
// tests drive real processes or two replicas. Everything else in packages/kernel/test is
// integration (the default category). See
// docs/superpowers/specs/2026-11-14-test-portfolio-design.md.
const kernelTest = (p: string) => `packages/kernel/test/${p}`;
const unitTests = JSON.parse(
  readFileSync(new URL("./packages/kernel/test/unit-tests.json", import.meta.url), "utf8"),
) as string[];
const containerTests = JSON.parse(
  readFileSync(new URL("./packages/kernel/test/container-tests.json", import.meta.url), "utf8"),
) as string[];
// Testing-package container tests: real hardened Docker containers (each file skips cleanly
// without Docker) and real-OS helper runs (the native conformance spawns a fresh Python helper per
// operation). Checked-in list, like the kernel's (check:test-portfolio enforces it).
const testingContainerTests = (
  JSON.parse(
    readFileSync(new URL("./packages/testing/test/container-tests.json", import.meta.url), "utf8"),
  ) as string[]
).map((p) => `packages/testing/test/${p}`);
// Device tests that drive the real OS: sandbox-exec workers, the native helper, real HTTP from
// sandboxed commands, and the pnpm pack + npm install of the published package. Checked-in list;
// the project runs after the parallel projects (groupOrder) so this load never competes with them.
const deviceOsTests = (
  JSON.parse(
    readFileSync(new URL("./packages/device/test/os-tests.json", import.meta.url), "utf8"),
  ) as string[]
).map((p) => `packages/device/test/${p}`);

export default defineConfig({
  resolve: { conditions },
  // 服务端（测试）不带 "module"：vitest 会把 ssr 条件原样作为 Node 的 --conditions 传给 worker，
  // 带上它时，Node 原生加载的外部化依赖会被导到 "module" 指向的 esm 构建（@aws-sdk/*、
  // @opentelemetry/api 等，里面有无扩展名导入），加载失败。生产运行时 Node 本来就不用 "module"。
  // 所以也不再需要用 server.deps.inline 把这类包交给 Vite 转换。
  ssr: { resolve: { conditions: conditions.filter((c) => c !== "module") } },
  test: {
    hookTimeout: 120_000,
    // CI 机器负载高：起子进程的双副本测试、每次都算密码哈希的登录测试在 5s 默认值附近超时（非回归），CI 上放宽。
    testTimeout: process.env.CI ? 30_000 : 5_000,
    // Local runs only: a cap for a machine that must stay responsive (see maxWorkersFromEnv). It
    // relies on every project keeping `extends: true` (Vitest 5 errors otherwise).
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    // `--shard=i/n` (the CI test jobs) splits the files of all projects by measured duration from
    // tools/ci/test-durations.json, not by count; the order inside a run stays vitest's default.
    sequence: { sequencer: DurationSequencer },
    projects: [
      // Node 环境：所有包的 *.test.ts（含 apps/web 的代理路由测试）。
      {
        extends: true,
        test: {
          name: "node",
          include: ["{packages,apps,plugins,tools}/*/test/**/*.test.ts"],
          exclude: [
            "packages/design/**",
            "packages/plugin-client/**",
            "packages/kernel/test/**",
            "tools/**",
            ...testingContainerTests,
            ...deviceOsTests,
            "**/node_modules/**",
          ],
          // One PostgreSQL + one Valkey per run, handed to workers via env vars: startTestPostgres()
          // creates a database per file on it. CAPYBARA_TEST_NO_SHARED=1 restores per-file containers.
          globalSetup: ["packages/testing/src/global-setup.ts"],
        },
      },
      // Internal tools' tests (tools/checks, tools/ci, tools/dev, tools/release, tools/worktree):
      // they read the repository, run git or in-process fake servers, and need no database, so no
      // globalSetup; `pnpm verify --fast` runs this project.
      {
        extends: true,
        test: {
          name: "tools",
          include: ["tools/*/test/**/*.test.ts"],
          exclude: ["**/node_modules/**"],
        },
      },
      // Device real-OS tests: real processes, so an upper bound sized to the category (like
      // kernel-container), run after the other projects in this run.
      {
        extends: true,
        test: {
          name: "device-os",
          include: deviceOsTests,
          testTimeout: 60_000,
          hookTimeout: 300_000,
          sequence: { groupOrder: 1 },
        },
      },
      // Kernel unit tests: pure functions, so no database, no HTTP server, no queue, no app and no
      // globalSetup.
      {
        extends: true,
        test: {
          name: "kernel-unit",
          include: unitTests.map(kernelTest),
          testTimeout: 5_000,
          hookTimeout: 10_000,
        },
      },
      // Kernel integration tests: every kernel test not in the unit or container lists. One
      // PostgreSQL + one Valkey per run via the shared globalSetup.
      {
        extends: true,
        test: {
          name: "kernel-integration",
          env: { CAPYBARA_TEST_RLS: kernelTestRls },
          setupFiles:
            kernelTestRls === "enforce" ? ["packages/testing/test/integration-setup.ts"] : [],
          include: ["packages/kernel/test/**/*.test.ts"],
          exclude: [...unitTests, ...containerTests].map(kernelTest),
          globalSetup: ["packages/testing/src/global-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      // Kernel container tests: real processes or two replicas. The long timeouts are an upper
      // bound sized to the category, not a per-test override.
      {
        extends: true,
        test: {
          name: "kernel-container",
          env: { CAPYBARA_TEST_RLS: kernelTestRls },
          // The same unscoped-query guard as kernel-integration; replicas report to it from their
          // child processes.
          setupFiles:
            kernelTestRls === "enforce" ? ["packages/testing/test/integration-setup.ts"] : [],
          include: containerTests.map(kernelTest),
          globalSetup: ["packages/testing/src/global-setup.ts"],
          testTimeout: 240_000,
          hookTimeout: 300_000,
        },
      },
      // Testing-package container tests: one hardened device container per file running the
      // restricted Linux runtime for real. Upper bounds sized to the category, as kernel-container.
      {
        extends: true,
        test: {
          name: "testing-container",
          include: testingContainerTests,
          // The isolation stack tests each hold the same host Engine guard port until teardown.
          fileParallelism: false,
          testTimeout: 240_000,
          hookTimeout: 300_000,
        },
      },
      // jsdom 环境：设计系统包 @capybara-hq/design 的测试。
      {
        extends: true,
        oxc: { jsx: { runtime: "automatic" } },
        test: {
          name: "design",
          include: ["packages/design/test/**/*.test.{ts,tsx}"],
          environment: "jsdom",
          // A fresh vm context per file in a reused worker, like the web project (about 2.5x
          // faster); `top` and `location` cannot be spied there: test/support/page.ts.
          pool: "vmForks",
          setupFiles: ["packages/design/test/setup.ts"],
        },
      },
      // jsdom: @capybara-hq/plugin-client (hooks need a DOM; no containers).
      {
        extends: true,
        oxc: { jsx: { runtime: "automatic" } },
        test: {
          name: "plugin-client",
          include: ["packages/plugin-client/test/**/*.test.{ts,tsx}"],
          environment: "jsdom",
        },
      },
      // jsdom 环境：apps/web 的组件 / 浏览器端测试（*.test.tsx）。
      {
        extends: true,
        oxc: { jsx: { runtime: "automatic" } },
        test: {
          name: "web",
          include: ["apps/web/test/**/*.test.tsx"],
          environment: "jsdom",
          // Each file in a fresh vm context of a reused worker, not a new process: about 40% faster
          // and a third less CPU, which keeps the project inside `pnpm verify --fast`. jsdom's
          // `window` is then the real global (`location` and `top` cannot be stubbed: use
          // test/support/page.ts).
          pool: "vmForks",
          setupFiles: ["apps/web/test/setup.ts"],
          // next-intl 的 ESM 构建 import "next/navigation"（无扩展名），交给 Vite 解析。
          server: { deps: { inline: ["next-intl", "use-intl"] } },
        },
      },
    ],
  },
});
