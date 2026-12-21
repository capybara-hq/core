import { expect, it, vi } from "vitest";
import { TargetIcons } from "../../src/conversations/external/target-icons.js";

it("resolves all named targets in one batch and warns once per missing key and serving revision", async () => {
  const current = vi.fn((name: string) =>
    name === "fixture"
      ? { source: "config", sha256: "ignored" }
      : { source: "install", sha256: `sha-${name}` },
  );
  const icon = { light: "/org/a/brand", dark: "/org/a/dark" };
  const named = vi.fn(
    async () =>
      new Map([
        ["a", { brand: icon }],
        ["b", {}],
      ]),
  );
  const warn = vi.fn();
  const icons = new TargetIcons({ current } as never, { named }, { warn });
  const refs = [
    { extension: "a", iconKey: "brand" },
    { extension: "a", iconKey: "constructor" },
    { extension: "a", iconKey: "unknown" },
    { extension: "b", iconKey: "brand" },
    { extension: "fixture", iconKey: "brand" },
    { extension: "a" },
  ];
  expect(await icons.resolve("org", "viewer", refs)).toEqual([icon, null, null, null, null, null]);
  expect(named).toHaveBeenCalledTimes(1);
  expect(named).toHaveBeenCalledWith(
    new Map([
      ["a", "sha-a"],
      ["b", "sha-b"],
    ]),
    { kind: "viewer", orgId: "org", accountId: "viewer" },
  );
  await icons.resolve("org", "viewer", refs);
  expect(warn).toHaveBeenCalledTimes(3);
  current.mockImplementation((name) => ({ source: "install", sha256: `new-${name}` }));
  await icons.resolve("org", "viewer", [{ extension: "a", iconKey: "missing" }]);
  expect(warn).toHaveBeenCalledTimes(4);
});

it("does not guess icons for old records or fetch a catalog when no key is stored", async () => {
  const named = vi.fn();
  const icons = new TargetIcons({ current: vi.fn() }, { named }, { warn: vi.fn() });
  expect(await icons.resolve("o", "a", [null, { extension: "old" }])).toEqual([null, null]);
  expect(named).not.toHaveBeenCalled();
});
