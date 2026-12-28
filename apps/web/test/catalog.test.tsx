import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DesignProvider, PAGE_TEMPLATES, SIZES, ToastProvider } from "@capybara-hq/design";
import {
  missingStates,
  parseSizeTables,
  parseStateLists,
  partSelector,
} from "@capybara-hq/design/reference";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/dev/catalog";
import {
  CATALOG_ROUTES,
  REFERENCE_COMPONENTS,
  REFERENCE_ROUTES,
  TEMPLATE_ROUTES,
} from "../src/dev/catalog/routes";
import { ACCEPTED } from "../visual/accepted";

const notFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
);
// the catalog draws the /automations calendar page, whose view navigates through the app's router
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({ notFound }));
const connection = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("next/server", () => ({ connection }));

// jsdom 缺少 Radix / cmdk 依赖的若干浏览器 API。
beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver ??= RO as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  notFound.mockClear();
  connection.mockClear();
});

function renderRoute(route: string) {
  return render(
    <DesignProvider locale="zh">
      <ToastProvider>
        <Catalog route={route} />
      </ToastProvider>
    </DesignProvider>,
  );
}

it("documents the button scale in the order of the density examples", () => {
  const { container } = renderRoute("components");
  const steps = ["dense", "default", "prominent"] as const;
  const heights = steps.map((step) => SIZES.control[step]).join(" / ");
  const radii = steps.map((step) => SIZES.radius[`control-${step}`]).join(" / ");
  expect(container.textContent).toContain(`基础高度 ${heights} px，圆角 ${radii} px`);
  const labels = ["表格内", "默认", "页面级"];
  const samples = Array.from(container.querySelectorAll("button")).filter((node) =>
    labels.includes(node.textContent ?? ""),
  );
  expect(samples.map((node) => node.textContent)).toEqual(labels);
  expect(samples.map((node) => node.dataset.density)).toEqual(steps);
});

describe("/dev/ui 目录页", () => {
  it("路由覆盖 13 个模板（kebab 名去掉 Page 后缀）", () => {
    const kebab = PAGE_TEMPLATES.map((n) =>
      n
        .replace(/Page$/, "")
        .replace(/[A-Z]/g, (c, i: number) => (i === 0 ? "" : "-") + c.toLowerCase()),
    );
    expect(TEMPLATE_ROUTES).toEqual(kebab.map((k) => `templates/${k}`));
    for (const r of TEMPLATE_ROUTES) expect(CATALOG_ROUTES).toContain(r);
    expect(CATALOG_ROUTES).toEqual(
      expect.arrayContaining([
        "components",
        "table",
        "overlays/dialog",
        "overlays/danger",
        "overlays/sheet",
        "overlays/menu",
        "overlays/command",
        "overlays/toast",
        "overlays/image-viewer",
        "stress",
      ]),
    );
  });

  it.each(CATALOG_ROUTES)("%s 能渲染且不抛错", (route) => {
    const { container } = renderRoute(route);
    expect(container.textContent?.length ?? 0).toBeGreaterThan(0);
  });

  it("pages and sorts the same agent rows and resets the page when searching", () => {
    renderRoute("templates/list");
    const search = screen.getByLabelText("搜索智能体");
    expect(screen.getByText("support-triage")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.queryByText("support-triage")).toBeNull();
    fireEvent.change(search, { target: { value: " CONTRACT-review " } });
    expect(screen.getByText("contract-review")).toBeTruthy();
    expect(screen.queryByText("support-triage")).toBeNull();
    expect(screen.queryByRole("button", { name: "下一页" })).toBeNull();
    fireEvent.click(screen.getByText("清除筛选"));
    expect(search).toHaveProperty("value", "");
    expect(screen.getByText("support-triage")).toBeTruthy();
    fireEvent.click(screen.getByText("更新"));
    expect(screen.queryByText("support-triage")).toBeNull();
    expect(screen.getByText("contract-review-11")).toBeTruthy();
  });

  it("starts at the first agent after changing the page size", async () => {
    renderRoute("templates/list");
    const user = userEvent.setup();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await user.click(screen.getByLabelText("每页"));
    await user.click(screen.getByRole("option", { name: "每页 50" }));
    expect(screen.getByText("support-triage")).toBeTruthy();
    expect(screen.getByText("support-triage-5")).toBeTruthy();
  });

  it("lists the catalog routes on the index", () => {
    renderRoute("");
    // Compute accessibility once for the whole index instead of walking every link per route.
    const links = new Map<string, Element[]>();
    screen.getAllByRole("link", {
      name: (name, element) => {
        if (element) links.set(name, [...(links.get(name) ?? []), element]);
        return true;
      },
    });
    for (const r of CATALOG_ROUTES) {
      const matching = links.get(r) ?? [];
      expect(matching).toHaveLength(1);

      expect(matching[0]).toHaveProperty("href", expect.stringContaining(`/dev/ui/${r}`));
    }
  });

  it("模板页（认证页除外）套在 AppShell 里", () => {
    renderRoute("templates/list");
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeTruthy();
    cleanup();
    renderRoute("templates/auth");
    expect(screen.queryByRole("navigation", { name: "主导航" })).toBeNull();
  });
});

describe("/dev/ui/reference (the reference-set blocks, spec §9.2)", () => {
  const spec = readFileSync(resolve(import.meta.dirname, "../../../docs/design/spec.md"), "utf8");

  it("has one route per component with a state list in the design spec", () => {
    const components = parseStateLists(spec).map((l) => l.component);
    expect([...REFERENCE_COMPONENTS].sort()).toEqual([...components].sort());
    expect(REFERENCE_ROUTES).toEqual(REFERENCE_COMPONENTS.map((c) => `reference/${c}`));
  });

  it("keeps the reference routes out of the screenshot routes", () => {
    for (const r of REFERENCE_ROUTES) expect(CATALOG_ROUTES as readonly string[]).not.toContain(r);
  });

  // An accepted component's page is rendered and checked by its own case below (it also asserts
  // the page has content); only the reference pages not accepted yet render here, so no page is
  // rendered twice (#1582: the sidebar page alone is about 0.6-0.9 s of CPU per render).
  it.each(REFERENCE_ROUTES.filter((r) => !ACCEPTED.includes(r.slice("reference/".length))))(
    "%s renders",
    (route) => {
      const { container } = renderRoute(route);
      expect(container.textContent?.length ?? 0).toBeGreaterThan(0);
    },
  );

  // Every accepted component's reference page, one case each: it renders the page once and checks
  // both of what the visual specs measure there. The two whole-catalog cases this replaces each
  // rendered all 104 pages in turn (7.5 s of CPU for one of them) and needed a 30 s budget, which
  // a loaded run still passed (#1582).
  // - Every listed state has its block.
  // - Every size-table row's `<component>-<state>` block has its part (sizes and colors stay
  //   Playwright's, visual/fidelity.spec.ts). A forced pseudo-state is marked `data-ref-forced` by
  //   Playwright (reference-page.ts), so here the part itself is looked up; image parts render only
  //   once their image has loaded, which jsdom never does, so they are left to Playwright.
  const AFTER_IMAGE_LOAD = new Set(["image-frame", "preview-image", "icon-button"]);
  const stateLists = parseStateLists(spec);
  const sizeTables = parseSizeTables(spec);
  it.each(ACCEPTED)(
    "reference/%s renders a block for every listed state and the part of every size-table row",
    (c) => {
      const { container } = renderRoute(`reference/${c}`);
      expect(container.textContent?.length ?? 0).toBeGreaterThan(0);
      // every block once, by id: a document-wide attribute query per size-table row cost about
      // 7 ms each on the largest page (113 rows over 4,000 nodes for the sidebar, #1582)
      const blocks = new Map(
        [...container.querySelectorAll<HTMLElement>("[data-ref-block]")].map((b) => [
          b.getAttribute("data-ref-block") ?? "",
          b,
        ]),
      );
      expect(missingStates(stateLists, [...blocks.keys()], [c])).toEqual([]);
      const missing: string[] = [];
      for (const r of sizeTables.find((t) => t.component === c)?.rows ?? []) {
        if (c.startsWith("file-") && AFTER_IMAGE_LOAD.has(r.part)) continue;
        const block = blocks.get(`${c}-${r.state}`) ?? null;
        const sel = partSelector(r.part.replace("[data-ref-forced=true]", ""));
        const el = block === null ? null : sel === ":scope" ? block : block.querySelector(sel);
        if (el === null) missing.push(`${c}-${r.state} ${r.part} (spec.md:${r.line})`);
      }
      expect(missing).toEqual([]);
    },
  );

  it("is served by the dev/ui page", async () => {
    const { default: Page } = await import("../src/app/dev/ui/[[...slug]]/page");
    await expect(
      Page({ params: Promise.resolve({ locale: "zh", slug: ["reference", "sidebar"] }) }),
    ).resolves.toBeTruthy();
    await expect(
      Page({ params: Promise.resolve({ locale: "zh", slug: ["reference", "nope"] }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("/dev/ui 生产门禁", () => {
  const params = (slug?: string[]) => Promise.resolve({ locale: "zh", ...(slug ? { slug } : {}) });

  it("NODE_ENV=production 且未设 CAPYBARA_DEV_UI=1 时 notFound", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CAPYBARA_DEV_UI", "");
    const { default: Page } = await import("../src/app/dev/ui/[[...slug]]/page");
    await expect(Page({ params: params(["components"]) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFound).toHaveBeenCalled();
  });

  it("CAPYBARA_DEV_UI=1 时生产环境也可访问", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CAPYBARA_DEV_UI", "1");
    const { default: Page } = await import("../src/app/dev/ui/[[...slug]]/page");
    await expect(Page({ params: params(["components"]) })).resolves.toBeTruthy();
    expect(notFound).not.toHaveBeenCalled();
  });

  it("门禁在请求时判断：先 await connection() 再读环境变量（不会被预渲染固化）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CAPYBARA_DEV_UI", "");
    const order: string[] = [];
    connection.mockImplementationOnce(async () => {
      order.push("connection");
    });
    notFound.mockImplementationOnce(() => {
      order.push("notFound");
      throw new Error("NEXT_NOT_FOUND");
    });
    const { default: Page } = await import("../src/app/dev/ui/[[...slug]]/page");
    await expect(Page({ params: params(["components"]) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(order).toEqual(["connection", "notFound"]);
  });

  it("未知路由 notFound", async () => {
    const { default: Page } = await import("../src/app/dev/ui/[[...slug]]/page");
    await expect(Page({ params: params(["nope"]) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
