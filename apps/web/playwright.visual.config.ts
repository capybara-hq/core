import { defineConfig, devices } from "@playwright/test";

// Visual workers render design fixtures from the same package export as the Web app.
// Preserve the original Node options for the catalog build and server.
const nodeOptions = process.env.NODE_OPTIONS ?? "";
if (!nodeOptions.includes("--conditions=@capybara-hq/source")) {
  process.env.NODE_OPTIONS = `${nodeOptions} --conditions=@capybara-hq/source`.trim();
}

/** The catalog server's port: 3100, or CAPYBARA_VISUAL_PORT when another worktree holds it. */
const PORT = process.env.CAPYBARA_VISUAL_PORT ?? "3100";

/**
 * 截图回归（`pnpm --filter @capybara-hq/web visual`）：对 `/dev/ui` 目录页截图并与基准逐像素比对。
 * 入库的基准只在 Docker 镜像 `mcr.microsoft.com/playwright:v<@playwright/test 版本>-noble` 中生成
 * （CI job `visual` 与 workflow `visual-update` 用同一镜像）；本地 darwin 截图不入库。
 */
export default defineConfig({
  testDir: "./visual",
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // CI also writes visual-report.json so visual/durations.json can be refreshed from the shards'
  // uploaded artifacts (`node visual/shard.mjs --update <reports>`).
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }], ["json", { outputFile: "visual-report.json" }]]
    : "list",
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0, animations: "disabled" },
  },
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    // the UI language follows Accept-Language when no NEXT_LOCALE cookie is set: baselines are zh
    locale: "zh-CN",
    // without a cb-theme choice the page follows the system scheme (#1226): the specs and baselines
    // assume a dark system (Playwright emulates light by default); a spec emulates light itself
    colorScheme: "dark",
  },
  webServer: [
    {
      command: "node reference/serve.mjs",
      url: `http://127.0.0.1:${process.env.REFERENCE_PORT ?? "3200"}/pages/assets.js`,
      reuseExistingServer: false,
    },
    {
      command: `node scripts/gen-client-host.mjs && next build && next start -p ${PORT}`,
      url: `http://localhost:${PORT}/dev/ui`,
      env: { CAPYBARA_DEV_UI: "1", NODE_OPTIONS: nodeOptions },
      reuseExistingServer: !process.env.CI,
      timeout: 300_000,
    },
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // The composer editor's caret and IME behaviour in Safari's engine (composer inline tokens
    // spec §2); every other spec stays Chromium only.
    {
      name: "webkit",
      testMatch: /composer-editor\.interaction\.spec\.ts$/,
      use: { ...devices["Desktop Safari"] },
    },
  ],
});
