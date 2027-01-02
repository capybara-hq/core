import type { Page } from "@playwright/test";

/** Measure in CSS pixels relative to the block, so catalog margins cannot move the origin. */
export async function partBoxes(page: Page, id: string) {
  const block = page.locator(`[data-ref-block="${id}"]`);
  const count = await block.count();
  if (count !== 1) throw new Error(`${id} root count: expected 1, actual ${count}`);
  return block.evaluate((root) => {
    const origin = root.getBoundingClientRect();
    const seen = new Map<string, number>();
    function textStart(el: Element) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const offset = node.textContent?.search(/\S/) ?? -1;
        if (offset < 0) continue;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        const rect = range.getClientRects()[0];
        if (rect?.width) return rect.left - origin.left;
      }
      return null;
    }
    function background(el: Element) {
      for (let layer: Element | null = el; layer; layer = layer.parentElement) {
        const color = getComputedStyle(layer).backgroundColor;
        if (color !== "rgba(0, 0, 0, 0)") return color;
      }
      return "transparent";
    }
    function overflow(el: Element, css: CSSStyleDeclaration) {
      const x = el.scrollWidth > el.clientWidth;
      const y = el.scrollHeight > el.clientHeight;
      const clips = (value: string) => ["hidden", "clip"].includes(value);
      const scrolls = (value: string) => ["auto", "scroll"].includes(value);
      return {
        truncated: (x && clips(css.overflowX)) || (y && clips(css.overflowY)),
        scrollX: x && scrolls(css.overflowX),
        scrollY: y && scrolls(css.overflowY),
        overflowX: css.overflowX,
        overflowY: css.overflowY,
      };
    }
    return [root, ...root.querySelectorAll("[data-part]")].map((el, index) => {
      const name = el === root ? "root" : el.getAttribute("data-part");
      if (!name)
        throw new Error(`${root.dataset.refBlock} part ${index}: expected name, actual empty`);
      const n = seen.get(name) ?? 0;
      seen.set(name, n + 1);
      const box = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      const key = `${name}#${n}`;
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
        return { key, hidden: true as const };
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      // Repeated rows can trade places without moving any boxes. Their first text or
      // accessible name identifies the fixture item independently of DOM occurrence.
      const text = el instanceof HTMLElement ? el.innerText.trim().split("\n")[0] : "";
      return {
        key,
        hidden: false as const,
        tag: el.localName,
        role: el.getAttribute("role"),
        covered: hit !== null && !el.contains(hit),
        ...overflow(el, css),
        textOverflow: css.textOverflow,
        whiteSpace: css.whiteSpace,
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft,
        surface: background(el),
        borderColor: css.borderColor,
        borderWidth: css.borderWidth,
        boxShadow: css.boxShadow,
        index,
        label: text || el.getAttribute("aria-label") || "",
        x: box.left - origin.left,
        y: box.top - origin.top,
        width: box.width,
        height: box.height,
        right: box.right - origin.left,
        textX: textStart(el),
        fontSize: css.fontSize,
        fontWeight: css.fontWeight,
        fontFamily: css.fontFamily,
        lineHeight: css.lineHeight,
        color: css.color,
        backgroundColor: css.backgroundColor,
        borderRadius: css.borderRadius,
        visibility: css.visibility,
        opacity: css.opacity,
      };
    });
  });
}

type Parts = Awaited<ReturnType<typeof partBoxes>>;

export function compareParts(id: string, expected: Parts, actual: Parts) {
  const differences: string[] = [];
  const wanted = new Map(expected.map((p) => [p.key, p]));
  const found = new Map(actual.map((p) => [p.key, p]));
  for (const key of new Set([...wanted.keys(), ...found.keys()])) {
    const left = wanted.get(key);
    const right = found.get(key);
    if (!left || !right) {
      differences.push(
        `${id} ${key} presence: expected ${left ? "present" : "missing"}, actual ${right ? "present" : "missing"}`,
      );
      continue;
    }
    if (left.hidden || right.hidden) {
      if (left.hidden !== right.hidden)
        differences.push(`${id} ${key} hidden: expected ${left.hidden}, actual ${right.hidden}`);
      continue;
    }
    for (const prop of Object.keys(left) as (keyof typeof left)[]) {
      const want = left[prop];
      const got = right[prop];
      if (want === got) continue;
      if (
        prop !== "index" &&
        prop !== "scrollTop" &&
        prop !== "scrollLeft" &&
        typeof want === "number" &&
        typeof got === "number" &&
        Math.abs(want - got) <= 1
      )
        continue;
      differences.push(`${id} ${key} ${prop}: expected ${want}, actual ${got}`);
    }
  }
  if (differences.length) throw new Error(differences.join("\n"));
}
