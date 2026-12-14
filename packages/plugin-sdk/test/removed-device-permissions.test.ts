import { expect, it } from "vitest";
import { validatePermissions } from "../src/permissions.js";

it("rejects retired signing templates even for a declared host service", () => {
  const deviceAccess = { services: ["local"], hostServices: ["local"] };
  expect(validatePermissions("example", { deviceAccess })).toEqual([]);
  const stale = { ...deviceAccess, signingTexts: { run: { zh: "批准", en: "Approve" } } };
  expect(validatePermissions("example", { deviceAccess: stale }).join()).toContain(
    "permissions.deviceAccess",
  );
});
