import type { Page } from "@playwright/test";

// Compare only painted indicators in the control's immediate neighborhood. Examples
// include an input wrapper, a native checkbox's sibling and a sort button's pseudo.
export async function checkFocus(page: Page, id: string, maxSteps = 256) {
  await page.mouse.move(-1, -1);
  const probe = await page.evaluateHandle(() => {
    const visited = new Set<Element>();
    const colors = new Set<string>();
    for (const token of ["--cb-accent", "--cb-focus-ring"]) {
      const swatch = document.createElement("span");
      swatch.style.color = `var(${token})`;
      document.body.append(swatch);
      const style = getComputedStyle(swatch);
      if (style.getPropertyValue(token)) colors.add(style.color);
      swatch.remove();
    }

    function neighborhood(control: Element) {
      const nodes = [control];
      for (const sibling of [control.previousElementSibling, control.nextElementSibling])
        if (sibling) nodes.push(sibling);
      let node = control.parentElement;
      for (let i = 0; node && i < 3; i++, node = node.parentElement) {
        if (
          node.matches(
            "body,main,aside,nav,section,form,[role=navigation],[data-ref-block],[data-part=sidebar]",
          )
        )
          break;
        nodes.push(node);
      }
      return nodes;
    }
    function indicators(node: Element) {
      const marks = new Map<string, string>();
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return marks;
      for (const pseudo of ["", "::before", "::after"]) {
        const css = getComputedStyle(node, pseudo);
        if (
          pseudo &&
          (css.content === "none" ||
            css.content === "normal" ||
            css.display === "none" ||
            css.visibility !== "visible" ||
            Number(css.opacity) === 0)
        )
          continue;
        const inner =
          node.matches('[data-variant="primary"]') &&
          Number.parseFloat(css.outlineOffset) < 0 &&
          css.outlineColor === css.color;
        if (
          css.outlineStyle !== "none" &&
          Number.parseFloat(css.outlineWidth) > 0 &&
          (colors.has(css.outlineColor) || inner)
        )
          marks.set(`${pseudo}outline`, `${css.outline} ${css.outlineOffset}`);
        for (const side of ["top", "right", "bottom", "left"]) {
          const key = `border-${side}`;
          const color = css.getPropertyValue(`${key}-color`);
          if (colors.has(color) && Number.parseFloat(css.getPropertyValue(`${key}-width`)) > 0)
            marks.set(pseudo + key, color);
        }
        for (const shadow of css.boxShadow.split(/, (?![^()]*\))/)) {
          if ([...colors].some((color) => shadow.includes(color)) && /[1-9]\d*px/.test(shadow))
            marks.set(`${pseudo}shadow`, shadow);
        }
      }
      return marks;
    }

    const before = new Map<Element, Map<string, string>>();
    let expected = false;
    let checked = 0;
    return {
      prepare() {
        before.clear();
        for (const control of document.querySelectorAll<HTMLElement>(
          "button,a[href],input,textarea,select,[tabindex],[contenteditable],summary",
        )) {
          if (
            control.matches("iframe,:disabled,[inert],[inert] *") ||
            (control.tabIndex < 0 && !control.isContentEditable) ||
            !control.checkVisibility({ visibilityProperty: true })
          )
            continue;
          expected = true;
          for (const node of neighborhood(control))
            if (!before.has(node)) before.set(node, indicators(node));
        }
      },
      async check() {
        const el = document.activeElement;
        // The outer document keeps the same iframe active at each inner Tab stop.
        if (!el || el.localName === "iframe") return;
        if (visited.has(el)) return expected && !checked ? "Tab reached no control" : "done";
        visited.add(el);
        if (el === document.body || !el.checkVisibility({ visibilityProperty: true })) return;
        const css = getComputedStyle(el);
        if (
          !el.matches(
            "button,a[href],input,textarea,select,summary,[tabindex],[contenteditable],[role]",
          ) &&
          ((el.scrollHeight > el.clientHeight && /auto|scroll/.test(css.overflowY)) ||
            (el.scrollWidth > el.clientWidth && /auto|scroll/.test(css.overflowX)))
        )
          return;
        checked++;
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a instanceof CSSTransition)
            .map((a) => a.finished),
        );
        for (const node of neighborhood(el)) {
          const previous = before.get(node);
          if (!previous) continue;
          for (const [key, value] of indicators(node)) if (previous.get(key) !== value) return;
        }
        const part = el.getAttribute("data-part") ?? el.getAttribute("type") ?? el.localName;
        return `${part} focus: expected a visible design focus indicator, actual no matching change`;
      },
    };
  });
  try {
    for (let i = 0; i < maxSteps; i++) {
      await probe.evaluate((state) => state.prepare());
      await page.keyboard.press("Tab");
      const result = await probe.evaluate((state) => state.check());
      if (result === "done") return;
      if (result) throw new Error(`${id} ${result}`);
    }
    throw new Error(`${id} Tab step limit (${maxSteps}) exceeded`);
  } finally {
    await probe.dispose();
  }
}
