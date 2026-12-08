import { expect, test } from "vitest";
import { credentialPlacementKey } from "../src/credential-placement.js";
import { permissionCatalogMatches, permissionKeys } from "../src/permission-catalog.js";
import {
  PUSH_TOKEN_PLACEHOLDER,
  pushDeliveryEndpointsSchema,
  pushDeliveryKey,
} from "../src/push-delivery.js";

const purpose = { en: "Send a device notification", zh: "发送设备通知" };
const endpoint = {
  id: "production",
  origin: "https://api.push.apple.com",
  method: "POST",
  path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}`,
  token: { kind: "path-segment" },
  credential: {
    scheme: "apns-provider-token",
    privateKeyField: "key",
    teamIdField: "teamId",
    keyIdField: "keyId",
  },
  purpose,
} as const;

test("reviews each push endpoint as a separate sensitive permission", () => {
  const endpoints = pushDeliveryEndpointsSchema.parse([
    endpoint,
    { ...endpoint, id: "sandbox", origin: "https://api.sandbox.push.apple.com" },
  ]);
  const keys = endpoints.map(pushDeliveryKey);
  expect(new Set(keys).size).toBe(2);
  expect(keys.every((key) => permissionCatalogMatches(key)[0]?.risk === "sensitive")).toBe(true);
  expect(permissionKeys({ permissions: { pushDelivery: endpoints } })).toEqual(
    expect.arrayContaining(keys),
  );
});

test("rejects ambiguous or unreviewable placements", () => {
  for (const modified of [
    { origin: "https://api.push.apple.com/" },
    { origin: "https://user@api.push.apple.com" },
    { path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}/${PUSH_TOKEN_PLACEHOLDER}` },
    { path: "/3/device/../device" },
    { token: { kind: "body-field", pointer: "/constructor/token" } },
  ]) {
    expect(pushDeliveryEndpointsSchema.safeParse([{ ...endpoint, ...modified }]).success).toBe(
      false,
    );
  }
});

test("identifies the point in a credential-exchange key from its operation", () => {
  const exchange = {
    id: "tenant",
    scheme: "credential-exchange",
    placement: { kind: "bearer" },
    destination: { kind: "origin", origin: "https://example.com" },
    method: "POST",
    pathPrefix: "/search",
    exchange: {
      destination: { kind: "origin", origin: "https://auth.example.com" },
      path: "/token",
      fields: [{ name: "secret", configField: "secret" }],
      tokenPath: ["token"],
      expiresInPath: ["expires"],
    },
    purpose,
  } as const;
  const policy = {
    ...exchange,
    exchange: {
      ...exchange.exchange,
      fields: [...exchange.exchange.fields],
      tokenPath: [...exchange.exchange.tokenPath],
      expiresInPath: [...exchange.exchange.expiresInPath],
    },
  };
  expect(credentialPlacementKey({ ...policy, operation: "web-search.search" })).toMatch(
    /^permissions\.net\.credential-exchange:body-field:web-search:tenant:bearer:/,
  );
  expect(credentialPlacementKey({ ...policy, operation: "directory.listMembers" })).toMatch(
    /^permissions\.net\.credential-exchange:body-field:directory:tenant:bearer:/,
  );
});
