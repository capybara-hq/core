import { expect, vi } from "vitest";
import { hydrateRouteWithCache } from "./query";
import type { Routes } from "./server";

/** Node and WebKit can list different spellings and numbers of IANA zones. */
export async function expectTimeZoneHydration(path: string, routes: Routes, value: string) {
  const zones = vi.spyOn(Intl, "supportedValuesOf").mockReturnValue(["Africa/Asmera", "UTC"]);
  try {
    const { container, errors, html, unmount } = await hydrateRouteWithCache(path, routes, {
      beforeHydrate: () =>
        zones.mockReturnValue(["Africa/Asmara", "America/Argentina/Buenos_Aires", "UTC"]),
    });
    try {
      expect(errors).toEqual([]);
      expect(html).toContain(`value="${value}"`);
      const select = container.querySelector<HTMLSelectElement>('select[name="timeZone"]');
      expect(select?.value).toBe(value);
      const options = Array.from(select?.options ?? [], (option) => option.value);
      expect(options).toContain("Africa/Asmara");
      expect(options).toContain("America/Argentina/Buenos_Aires");
      expect(options.filter((zone) => zone === "UTC")).toHaveLength(1);
      expect(options.includes("Africa/Asmera")).toBe(value === "Africa/Asmera");
    } finally {
      unmount();
    }
  } finally {
    zones.mockRestore();
  }
}
