import { describe, expect, it } from "vitest";
import {
  IdentitySourceRefused,
  identityPolicySchema,
  isIdentitySourceRefused,
} from "../src/index.js";

describe("IdentitySourceRefused", () => {
  it("is an Error named IdentitySourceRefused that keeps its message", () => {
    const err = new IdentitySourceRefused("hosted domain not allowed");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("IdentitySourceRefused");
    expect(err.message).toBe("hosted domain not allowed");
  });

  it("isIdentitySourceRefused: true for the class and for any Error with the marker name", () => {
    expect(isIdentitySourceRefused(new IdentitySourceRefused("x"))).toBe(true);
    // another SDK copy in the plugin's dependency tree: a different class, the same name
    expect(
      isIdentitySourceRefused(Object.assign(new Error("x"), { name: "IdentitySourceRefused" })),
    ).toBe(true);
  });

  it("isIdentitySourceRefused: false for other errors and non-errors", () => {
    expect(isIdentitySourceRefused(new Error("x"))).toBe(false);
    expect(isIdentitySourceRefused(new TypeError("x"))).toBe(false);
    expect(isIdentitySourceRefused({ name: "IdentitySourceRefused", message: "x" })).toBe(false);
    expect(isIdentitySourceRefused("IdentitySourceRefused")).toBe(false);
    expect(isIdentitySourceRefused(undefined)).toBe(false);
    expect(isIdentitySourceRefused(null)).toBe(false);
  });
});

describe("identityPolicySchema claim names", () => {
  const policy = {
    label: { en: "Example", zh: "示例" },
    authorizeUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    body: "form",
    clientIdField: "clientId",
    clientSecretField: "clientSecret",
    publicFields: [],
    pkce: false,
    purpose: { en: "Sign in with Example.", zh: "使用示例登录。" },
    verification: {
      kind: "oidc",
      issuers: ["https://identity.example"],
      jwksUrl: "https://identity.example/keys",
      algorithms: ["RS256"],
      requiredClaims: [],
    },
    mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
  } as const;
  const withTenantClaim = (field: string) =>
    identityPolicySchema.safeParse({
      ...policy,
      verification: { ...policy.verification, requiredClaims: [field] },
      mapping: { subject: field, tenant: { kind: "claim", field } },
    }).success;

  it.each([
    "sub",
    "email_verified",
    "urn:example:tenant",
    "https://slack.com/team_id",
    "https://slack.com/user_id",
    "https://example.com",
    "https://id.example.co.uk/claims/v1/tenant~id",
  ])("accepts %s", (claim) => {
    expect(withTenantClaim(claim)).toBe(true);
  });

  it.each([
    "",
    "has space",
    "a.b",
    "a/b",
    "http://slack.com/team_id",
    "https://Slack.com/team_id",
    "https://slack.com/team_id/",
    "https://slack.com//team_id",
    "https://slack.com/./team_id",
    "https://slack.com/../team_id",
    "https://slack.com/.hidden",
    "https://slack.com:443/team_id",
    "https://user@slack.com/team_id",
    "https://slack.com/team_id?x=1",
    "https://slack.com/team_id#x",
    "https://slack.com/team%20id",
    "https://slack/team_id",
    "https://127.0.0.1/team_id",
    "https://-slack.com/team_id",
    "https://slack.com/team_id\n",
    `https://slack.com/${"a".repeat(250)}`,
    "x".repeat(81),
  ])("refuses %j", (claim) => {
    expect(withTenantClaim(claim)).toBe(false);
  });
});
