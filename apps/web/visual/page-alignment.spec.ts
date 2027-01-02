import { expect, type Page } from "@playwright/test";
import { PAGE_IDS, pageBlockIds, pageOptions } from "../reference/pages";
import { ACCEPTED_PAGES, UNIMPLEMENTED_PAGES } from "./page-acceptance";
import {
  capture,
  checkHovers,
  checkPair,
  compareScreen,
  hoverSidebar,
  openScreen,
} from "./page-comparison";
import { compareParts, partBoxes } from "./page-parts";
import { checkTargets } from "./page-targets";
import { openWholePage, THEMES } from "./reference-page";
import { test } from "./test";

// Hover repaints can split rounded edges across dirty tiles. Rasterize whole
// tiles in Chromium so both tabs compare the same full pixels at zero tolerance.
test.use({ reducedMotion: "reduce", launchOptions: { args: ["--disable-partial-raster"] } });

test("every page block has exactly one acceptance status", () => {
  const listed = [...ACCEPTED_PAGES, ...UNIMPLEMENTED_PAGES].sort();
  for (const id of PAGE_IDS) expect(id).toMatch(/^page-[a-z]+-[a-z0-9-]+$/);
  expect(PAGE_IDS.length).toBeGreaterThan(0);
  expect(pageBlockIds()).toEqual(PAGE_IDS);
  expect(listed).toEqual(PAGE_IDS);
});

async function openDesign(page: Page, id: string, theme: "light" | "dark") {
  await openScreen(page, id, theme, "design");
  return partBoxes(page, id);
}

for (const id of PAGE_IDS) {
  test.describe(id, () => {
    test.use(pageOptions(id));
    test(`${id} matches an independent render in both themes`, async ({ context }) => {
      for (const theme of THEMES) await checkPair(context, id, theme, "design");
    });
  });
}

// The React control takes the very same path as every accepted catalog page.
const probe = "page-test-probe";
for (const id of [probe, ...ACCEPTED_PAGES]) {
  test.describe(id, () => {
    test.use(pageOptions(id));
    for (const theme of THEMES) {
      test(`${id} real components match the ${theme} design`, async ({ context }) => {
        await checkPair(context, id, theme, "react");
      });
    }
  });
}
test("a state change in the hydrated React control fails the page comparison", async ({ page }) => {
  await openScreen(page, probe, "dark", "design");
  const before = await capture(page, probe);
  await openScreen(page, probe, "dark", "react");
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByRole("button")).toHaveText("已发送");
  await expect(compareScreen(page, probe, before, await capture(page, probe))).rejects.toThrow(
    /changed pixels: expected 0, actual [1-9][\s\S]*send#0 label/,
  );
});
const sample = "page-chat-running";

const mutations = [
  ["narrow sidebar", "sidebar", "width:256px", "width"],
  ["tall row", "nav-item", "height:34px", "height"],
  ["monospace navigation", "nav-item", "font-family:monospace", "fontFamily"],
  ["larger title", "title", "font-size:14px", "fontSize"],
  ["wrong indentation", "nav-item", "padding-left:11px", "textX"],
  ["smaller corners", "composer", "border-radius:8px", "borderRadius"],
  ["wrong color", "agent-name", "color:red", "color"],
] as const;

for (const [name, part, style, property] of mutations) {
  test(`detects ${name}`, async ({ page }) => {
    const before = await openDesign(page, sample, "dark");
    await page.addStyleTag({ content: `[data-part="${part}"]{${style} !important}` });
    const after = await partBoxes(page, sample);
    expect(() => compareParts(sample, before, after)).toThrow(
      new RegExp(`${sample} ${part}#0 ${property}: expected .+, actual .+`),
    );
  });
}

for (const [name, expected] of [
  ["missing", "send#0 presence: expected present, actual missing"],
  ["extra", "send#1 presence: expected missing, actual present"],
  ["reordered", "nav-item#0 index:"],
  ["swapped rows", "nav-item#0 label:"],
] as const) {
  test(`detects ${name} parts`, async ({ page }) => {
    const before = await openDesign(page, sample, "dark");
    const send = page.locator('[data-part="send"]');
    if (name === "missing") await send.evaluate((el) => el.remove());
    if (name === "extra") await send.evaluate((el) => el.after(el.cloneNode(true)));
    const first = page.locator('[data-part="nav-item"]').first();
    if (name === "reordered") await first.evaluate((el) => el.parentElement?.prepend(el));
    if (name === "swapped rows") await first.evaluate((el) => el.nextElementSibling?.after(el));
    const after = await partBoxes(page, sample);
    expect(() => compareParts(sample, before, after)).toThrow(`${sample} ${expected}`);
  });
}

const drawer = "page-chat-narrow-drawer";
const pixelError = /viewport changed pixels: expected 0, actual [1-9]/;

test("rest captures clear an incidental hover at the phone viewport origin", async ({ page }) => {
  const id = "page-chat-narrow";
  await openScreen(page, id, "light", "design");
  await page.mouse.move(-1, -1);
  const expected = await capture(page, id);
  await page.mouse.move(0, 0);
  const toggle = page.locator('[data-part="title-bar"] [data-part="icon-button"]').first();
  expect(await toggle.evaluate((el) => el.matches(":hover"))).toBe(true);
  const actual = await capture(page, id);
  expect(await toggle.evaluate((el) => el.matches(":hover"))).toBe(false);
  await compareScreen(page, id, expected, actual);
});

for (const [name, id, selector, style, diagnostic] of [
  ["sidebar surface", sample, "body", "background:red", "sidebar#0 surface"],
  ["paper surface", sample, ".panel", "background:red", "panel-body#0 surface"],
  ["task card", sample, ".work", "background:red", "task-list#0 surface"],
  ["code background", "page-chat-approval", "pre", "background:red", "code-block#0 surface"],
  ["selected segment", "page-overview-default", ".seg .on", "background:red", "segment#0 surface"],
  ["unread badge", sample, ".num", "background:red", "nav-count#0 surface"],
  ["border color", sample, ".comp", "border-color:red", "composer#0 borderColor"],
  ["border width", sample, ".comp", "border-width:2px", "composer#0 borderWidth"],
  ["shadow", sample, ".comp", "box-shadow:0 0 4px red", "composer#0 boxShadow"],
  ["heading weight", "page-chat-first", "h1", "font-weight:800", "heading#0 fontWeight"],
  [
    "clipped label",
    sample,
    ".nav .lbl",
    "overflow:hidden;white-space:nowrap;text-indent:250px",
    "label#0 truncated",
  ],
  ["locked scroll", drawer, ".scroll", "overflow-y:hidden", "sidebar-scroll#0 scrollY"],
  ["mobile mask", drawer, ".scrim", "background:red", "sidebar-drawer-scrim#0 surface"],
  [
    "transparent obstruction",
    sample,
    "body::after",
    "content:'';position:fixed;inset:0;z-index:999",
    "send#0 covered",
  ],
  ["scaled icon", sample, ".nav .i", "transform:scale(.5)", pixelError],
  ["recolored icon", sample, ".nav .i", "color:red", pixelError],
  [
    "single stray pixel",
    sample,
    "body::after",
    "content:'';position:fixed;top:0;left:0;width:1px;height:1px;background:red;z-index:999",
    /changed pixels: expected 0, actual 1\b/,
  ],
] as const) {
  test.describe(id, () => {
    test.use(pageOptions(id));
    test(`detects ${name}`, async ({ page }) => {
      await openScreen(page, id, "dark", "design");
      const expected = await capture(page, id);
      await page.addStyleTag({ content: `${selector}{${style}!important}` });
      const actual = await capture(page, id);
      if (name === "clipped label") {
        const box = (screen: typeof expected) => screen.parts.find((p) => p.key === "label#0");
        const original = box(expected);
        if (!original || original.hidden) throw new Error("Expected visible label");
        expect(box(actual)).toMatchObject({ width: original.width, height: original.height });
      }
      await expect(compareScreen(page, id, expected, actual)).rejects.toThrow(diagnostic);
    });
  });
}

for (const [name, diagnostic] of [
  ["different icon", pixelError],
  ["empty avatar", pixelError],
  ["unmarked content", pixelError],
  ["span replacing button", "send#0 tag: expected button, actual span"],
  ["wrong role", "send#0 role: expected null, actual link"],
  ["hidden control", "send#0 hidden: expected false, actual true"],
] as const) {
  test(`detects ${name}`, async ({ page }) => {
    await openScreen(page, sample, "light", "design");
    const before = await capture(page, sample);
    const send = page.locator('[data-part="send"]');
    if (name === "different icon")
      await page
        .locator(".nav .i")
        .first()
        .evaluate((el) => el.replaceChildren());
    if (name === "empty avatar")
      await page
        .locator(".bot .av")
        .first()
        .evaluate((el) => el.replaceChildren());
    if (name === "unmarked content")
      await page.evaluate(() => {
        const extra = document.createElement("div");
        extra.style.cssText = "position:fixed;left:0;top:0;z-index:100";
        extra.textContent = "Extra";
        document.body.append(extra);
      });
    if (name === "span replacing button")
      await send.evaluate((el) => {
        const span = document.createElement("span");
        for (const a of el.attributes) span.setAttribute(a.name, a.value);
        span.append(...el.childNodes);
        el.replaceWith(span);
      });
    if (name === "wrong role") await send.evaluate((el) => el.setAttribute("role", "link"));
    if (name === "hidden control")
      await send.evaluate((el) => {
        el.style.display = "none";
      });
    await expect(compareScreen(page, sample, before, await capture(page, sample))).rejects.toThrow(
      diagnostic,
    );
  });
}

for (const part of ["conversation-row", "agent-row", "convlist-section-label"]) {
  test(`detects a missing action on ${part} hover`, async ({ page }) => {
    await openScreen(page, sample, "dark", "design");
    await hoverSidebar(page, part);
    const before = await capture(page, sample, "hover");
    await page.addStyleTag({
      content: `[data-part="${part}"]:hover .acts button{visibility:hidden!important}`,
    });
    await expect(
      compareScreen(page, sample, before, await capture(page, sample, "hover")),
    ).rejects.toThrow(/changed pixels: expected 0, actual [1-9][\s\S]*icon-button#\d+ hidden/);
  });
}

test.describe("mobile hit testing", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const [name, id, selector, rule, diagnostic] of [
    ["small send", "page-chat-narrow", ".send", "width:42px;height:42px", "actual 42x42"],
    ["short switch", "page-plugins-narrow", ".sw", "height:40px", "actual 52x40"],
    [
      "short connection dialog button",
      "page-direct-narrow-connect",
      ".dlg .cmd .ib",
      "height:42px",
      "actual 44x42",
    ],
    ["short drawer row", drawer, ".row.sub", "height:31px", "actual 303x31"],
    ["short inline menu", drawer, ".sub .ib", "height:23px", "actual 44x23"],
    [
      "overlapping controls",
      "page-chat-narrow",
      ".bar .only",
      "right:-12px",
      "overlap: expected none",
    ],
    [
      "row stealing a click",
      drawer,
      ".sub .ib",
      "pointer-events:none",
      "expected own action, actual conversation-row",
    ],
  ] as const) {
    test(`detects ${name}`, async ({ page }) => {
      await openScreen(page, id, "light", "design");
      await page.addStyleTag({ content: `${selector} > [data-hit]{${rule}!important}` });
      await expect(checkTargets(page, id)).rejects.toThrow(diagnostic);
    });
  }
  test("rejects a missing direct chat drawer scrim", async ({ page }) => {
    const id = "page-direct-narrow-drawer";
    await openScreen(page, id, "dark", "design");
    await page.locator('[data-part="sidebar-drawer-scrim"]').evaluate((el) => el.remove());
    await expect(checkTargets(page, id)).rejects.toThrow("scrim: expected drawer dismissal");
  });
  test("rejects a dialog backdrop that exposes a background control away from the probe", async ({
    page,
  }) => {
    const id = "page-direct-narrow-connect";
    await openScreen(page, id, "light", "design");
    await page.addStyleTag({ content: ".veil{top:50px}" });
    await expect(checkTargets(page, id)).rejects.toThrow("background icon-button is reachable");
  });
  test("the scrim owns the exposed strip and dismisses the drawer", async ({ page }) => {
    await openScreen(page, drawer, "dark", "design");
    const style = await page.addStyleTag({ content: ".scrim{pointer-events:none}" });
    await expect(checkTargets(page, drawer)).rejects.toThrow("scrim: expected drawer dismissal");
    await style.evaluate((el) => el.parentNode?.removeChild(el));
    await page.touchscreen.tap(370, 422);
    await expect(page.locator(".drawer")).toHaveCount(0);
  });
  test("tapping the extended inline menu opens the menu and keeps the drawer open", async ({
    page,
  }) => {
    await openScreen(page, drawer, "light", "design");
    const action = page.locator(".sub .ib [data-hit]").first();
    await action.tap({ position: { x: 2, y: 2 } });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.locator(".drawer")).toBeVisible();
  });
});

test("both light and dark are required", () => {
  expect([...THEMES].sort()).toEqual(["dark", "light"]);
});

test("rejects console errors during comparison", async ({ page }) => {
  const ready = await openScreen(page, sample, "dark", "design");
  await page.evaluate(() => console.error("broken page"));
  await expect(ready()).rejects.toThrow("broken page");
});

test("rejects running infinite animations before capture", async ({ page }) => {
  await openScreen(page, sample, "dark", "design");
  await page
    .locator('[data-part="send"]')
    .evaluate((el) =>
      el.animate([{ opacity: 1 }, { opacity: 0.9 }], { duration: 1000, iterations: Infinity }),
    );
  await expect(capture(page, sample)).rejects.toThrow(/infinite animation.*send/);
});

test("the route owns hydration and the V2 root", async ({ page }) => {
  await openScreen(page, probe, "dark", "react");
  expect(await page.getByTestId("whole-page-ready").count()).toBe(1);
  const root = page.locator("[data-ref-block]");
  await expect(root).toHaveCSS("font-kerning", "auto");
  await expect(root).toHaveCSS("font-variant-numeric", "normal");
  await expect(page.locator("main > section[data-ref-block]")).toHaveCount(1);
  await expect(root).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const main = root.locator("..");
  const sidebar = await main.evaluate((el) => {
    const swatch = document.createElement("span");
    swatch.style.backgroundColor = "var(--cb-sidebar)";
    el.append(swatch);
    const color = getComputedStyle(swatch).backgroundColor;
    swatch.remove();
    return color;
  });
  expect(sidebar).not.toBe("rgba(0, 0, 0, 0)");
  await expect(main).toHaveCSS("background-color", sidebar);
});

test("rejects a React root that paints the same background as its parent", async ({ page }) => {
  const expected = await openDesign(page, probe, "dark");
  await openScreen(page, probe, "dark", "react");
  await page.locator("[data-ref-block]").evaluate((el: HTMLElement) => {
    el.style.transition = "none";
    el.style.backgroundColor = "var(--cb-sidebar)";
  });
  const actual = await partBoxes(page, probe);
  expect(() => compareParts(probe, expected, actual)).toThrow("root#0 backgroundColor");
});

test("rejects a catalog response without hydration", async ({ page }) => {
  await page.route("**/dev/ui/whole/**", (r) =>
    r.fulfill({ contentType: "text/html", body: "<main>Server only</main>" }),
  );
  await expect(
    openWholePage(page, probe, "dark", String(test.info().project.use.baseURL)),
  ).rejects.toThrow(/whole-page-ready/);
});

for (const [state, style, error] of [
  ["hover", "button:hover{background:red!important}", /hover send.*changed pixels/],
  ["focus", "button:focus-visible{outline:none!important}", /send.*focus/],
] as const) {
  test(`rejects a broken React ${state} state`, async ({ context }) => {
    await context.addInitScript((css) => {
      if (!location.pathname.startsWith("/dev/ui/whole/")) return;
      window.addEventListener("load", () => {
        const tag = document.createElement("style");
        tag.textContent = css;
        document.head.append(tag);
      });
    }, style);
    await expect(checkPair(context, probe, "light", "react")).rejects.toThrow(error);
  });
}

test.describe("phone controls", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("compares text overflow, white space and scroll offsets", async ({ page }) => {
    await openScreen(page, drawer, "dark", "design");
    const before = await partBoxes(page, drawer);
    await page
      .locator(".scroll")
      .first()
      .evaluate((el) => {
        el.scrollTop = 5;
        el.style.whiteSpace = "pre";
        el.style.textOverflow = "ellipsis";
      });
    const after = await partBoxes(page, drawer);
    for (const property of ["textOverflow", "whiteSpace", "scrollTop"])
      expect(() => compareParts(drawer, before, after)).toThrow(`sidebar-scroll#0 ${property}`);
  });

  test("phone inputs are at least 16px", async ({ page }) => {
    await openScreen(page, "page-chat-narrow", "dark", "design");
    await expect(page.locator("textarea")).toHaveCSS("font-size", "16px");
    await page.addStyleTag({ content: "textarea{font-size:14px!important}" });
    await expect(checkTargets(page, "page-chat-narrow")).rejects.toThrow(
      "font size: expected at least 16px, actual 14px",
    );
  });
  test("unknown inline actions cannot borrow dense targets", async ({ page }) => {
    await openScreen(page, drawer, "dark", "design");
    await page
      .locator(".bot .acts .x1")
      .first()
      .evaluate((el) => el.setAttribute("aria-label", "Other"));
    await expect(checkTargets(page, drawer)).rejects.toThrow(
      /icon-button.*expected at least 44x44/,
    );
  });
});
test("rejects desktop emulation for phone hit tests", async ({ page }) => {
  await openScreen(page, drawer, "dark", "design");
  await expect(checkTargets(page, drawer)).rejects.toThrow(/touch/);
});

test("checks a revealed action on another desktop page", async ({ context }) => {
  await context.addInitScript(() => {
    document.addEventListener("mouseover", (event) => {
      if (event.target instanceof Element && event.target.closest(".acts button"))
        console.error("revealed action hovered");
    });
  });
  const id = "page-plugins-list";
  const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
  const ready = await Promise.all([page, other].map((p) => openScreen(p, id, "dark", "design")));
  await expect(
    checkHovers(page, other, async (part) => {
      const [a, b] = await Promise.all([capture(page, id, "hover"), capture(other, id, "hover")]);
      await Promise.all(ready.map((check) => check()));
      await compareScreen(other, part, a, b);
    }),
  ).rejects.toThrow("revealed action hovered");
});
