import { expect, type Page } from "@playwright/test";

/** Fail the render even if a broken resource leaves enough DOM for a screenshot. */
export function observeRender(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console.error: ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfailed", (request) =>
    errors.push(`${request.url()} ${request.failure()?.errorText}`),
  );
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  return async () => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((image) => image.decode()));
    });
    expect(errors, page.url()).toEqual([]);
  };
}

// Playwright cancels infinite animations for screenshots. Inspect them before it does.
export async function checkReducedMotion(page: Page, id: string) {
  const active = await page.evaluate(() => {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) return [];
    return document
      .getAnimations()
      .filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity)
      .map((a) => {
        const el = (a.effect as KeyframeEffect).target;
        return `${el?.closest("[data-part]")?.getAttribute("data-part") ?? el?.localName} ${a instanceof CSSAnimation ? a.animationName : a.id}`;
      });
  });
  if (active.length)
    throw new Error(`${id} infinite animation with reduced motion: ${active.join(", ")}`);
}
