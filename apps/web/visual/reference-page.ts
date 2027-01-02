import { expect, type Page } from "@playwright/test";

export const THEMES = ["dark", "light"] as const;
export type Theme = (typeof THEMES)[number];

/**
 * Opens `/dev/ui/reference/<component>` in `theme` (the `cb-theme` cookie), waits for the
 * fonts, for hydration and for content drawn later (both `data-ref-pending`: `RefHydrating`,
 * `RefPending`), and forces the pseudo-states the blocks ask for (`data-ref-force` on
 * `data-ref-force-selector` inside the block) through the DevTools protocol, marking each forced
 * element `data-ref-forced="true"` (design spec §9.2). Chromium only.
 */
export async function openReference(page: Page, component: string, theme: Theme, origin: string) {
  const res = await openCatalogPath(page, `/dev/ui/reference/${component}`, theme, origin);
  await forceStates(page);
  return res;
}

export async function openWholePage(page: Page, id: string, theme: Theme, origin: string) {
  const res = await openCatalogPath(page, `/dev/ui/whole/${id}`, theme, origin);
  await expect(page.getByTestId("whole-page-ready")).toBeAttached();
  return res;
}

async function openCatalogPath(page: Page, path: string, theme: Theme, origin: string) {
  await page.context().addCookies([{ name: "cb-theme", value: theme, url: origin }]);
  const res = await page.goto(path);
  if (!res?.ok()) throw new Error(`${path} answered ${res?.status()}`);
  // Content a block draws later (`RefPending`: the chart images are made on a canvas, then handed
  // out as blob URLs) must be there before states are forced or anything is measured: under load
  // the image block was still empty and its force selector matched nothing.
  // Hydration likewise (`RefHydrating`): before it the app shell draws both sidebar panels and the
  // compact top bar (CSS picks one).
  await waitForCatalogReady(page);
  await page.evaluate(() => document.fonts.ready);
  return res;
}

async function forceStates(page: Page) {
  const asks = await page.$$eval("[data-ref-block][data-ref-force]", (blocks) =>
    blocks.map((b) => ({
      id: b.getAttribute("data-ref-block") ?? "",
      pseudo: (b.getAttribute("data-ref-force") ?? "").split(" ").filter(Boolean),
      selector: b.getAttribute("data-ref-force-selector") ?? "",
    })),
  );
  if (asks.length === 0) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
  for (const a of asks) {
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: `[data-ref-block="${a.id}"] ${a.selector}`,
    });
    if (nodeIds.length === 0)
      throw new Error(`${a.id}: force selector "${a.selector}" matched nothing`);
    for (const nodeId of nodeIds) {
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: a.pseudo });
      await cdp.send("DOM.setAttributeValue", { nodeId, name: "data-ref-forced", value: "true" });
    }
  }
  // Let forced-state transitions (motion.hover) finish before anything is measured.
  await page.waitForTimeout(400);
}

export async function blockIds(page: Page): Promise<string[]> {
  return page.$$eval("[data-ref-block]", (bs) =>
    bs.map((b) => b.getAttribute("data-ref-block") ?? ""),
  );
}

/** Waits for catalog hydration and any explicitly pending reference content. */
export async function waitForCatalogReady(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector("[data-ref-pending]") === null);
}

export async function openInteractive(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await waitForCatalogReady(page);
}
