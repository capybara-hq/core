import { expect, it } from "vitest";
import { ARK_REGION_PROFILE, permissionKeys, validatePermissions } from "../src/index.js";

const arkDiscovery = {
  profile: "ark-v1",
  action: "ListEndpoints",
  accessKeyId: "management.accessKeyId",
  secretAccessKey: "management.secretAccessKey",
  purpose: { en: "Discover endpoints", zh: "发现端点" },
} as const;
const valid = (value: object) =>
  validatePermissions("ark", { arkDiscovery: value }, ["model-provider@2"]);
it("reviews one fixed Ark operation", () => {
  expect(valid(arkDiscovery)).toEqual([]);
  expect(permissionKeys({ permissions: { arkDiscovery } })).toContain(
    "permissions.net.credential-exchange:ark-v1:ListEndpoints",
  );
});
it.each([
  { action: "ListModels" },
  { version: "other" },
  { host: "other" },
  { region: "other" },
  { secretAccessKey: "apiKey" },
])("refuses %j", (extra) => expect(valid({ ...arkDiscovery, ...extra })).not.toEqual([]));
it.each([
  { PageSize: 101 },
  { PageNumber: 0 },
  { PageNumber: 1.1 },
  { unknown: 1 },
  { Authorization: "x" },
  { "X-Date": "x" },
  { query: {} },
  { signature: "x" },
  { credential: "x" },
])("refuses body %j", (extra) => {
  expect(
    ARK_REGION_PROFILE.listEndpoints.body.safeParse({ PageSize: 100, PageNumber: 1, ...extra })
      .success,
  ).toBe(false);
});
it.each(["management.accessKeyId", "management.secretAccessKey"])(
  "keeps %s out of ordinary placements",
  (field) => {
    expect(
      validatePermissions(
        "ark",
        {
          arkDiscovery,
          credentialPlacements: [
            {
              id: "chat",
              scheme: "bearer",
              field,
              operation: "model-provider.stream",
              destination: { kind: "vendor-region", profile: "ark-v1" },
              method: "POST",
              pathPrefix: "/chat/completions",
              placement: { kind: "bearer" },
              purpose: arkDiscovery.purpose,
            },
          ],
        },
        ["model-provider@2"],
      ),
    ).not.toEqual([]);
  },
);
