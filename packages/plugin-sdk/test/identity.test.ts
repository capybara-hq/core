import { describe, expect, it } from "vitest";
import {
  IdentitySourceRefused,
  identityExchangeKey,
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

describe("identityPolicySchema emailVerifiedRequireAny", () => {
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
    mapping: {
      subject: "sub",
      tenant: { kind: "claim", field: "hd", fallback: "consumer" },
      email: "email",
      emailVerified: "email_verified",
    },
  } as const;
  const google = [{ claimPresent: "hd" }, { emailDomain: ["gmail.com"] }];
  const withRule = (rule: unknown, mapping: Record<string, unknown> = policy.mapping) =>
    identityPolicySchema.safeParse({
      ...policy,
      mapping: { ...mapping, emailVerifiedRequireAny: rule },
    });

  it("accepts a Google-style rule and binds it to the exchange key", () => {
    expect(withRule(google).success).toBe(true);
    const key = identityExchangeKey(identityPolicySchema.parse(withRule(google).data));
    expect(key).not.toBe(identityExchangeKey(identityPolicySchema.parse(policy)));
    expect(
      identityExchangeKey(identityPolicySchema.parse(withRule([{ claimPresent: "hd" }]).data)),
    ).not.toBe(key);
  });

  it("keeps the exchange key of a policy without a rule as on main", () => {
    // Computed on main before emailVerifiedRequireAny existed: a policy without the rule must keep
    // the key its reviewed grants bind, so a schema change (e.g. a default) must not alter it.
    expect(identityExchangeKey(identityPolicySchema.parse(policy))).toBe(
      "permissions.net.credential-exchange:body-field:identity-source:https://identity.example/token:500bc778754daa1cb1b4b5e556219b81eda36007b8744f829c45a793a2532b75",
    );
  });

  it.each([
    ["an empty list", []],
    ["an unknown condition", [{ claimEquals: "hd" }]],
    ["two keys in one condition", [{ claimPresent: "hd", emailDomain: ["gmail.com"] }]],
    ["an invalid claim name", [{ claimPresent: "has space" }]],
    ["an empty domain list", [{ emailDomain: [] }]],
    ["an upper-case domain", [{ emailDomain: ["Gmail.com"] }]],
    ["a single-label domain", [{ emailDomain: ["localhost"] }]],
    ["a domain with an at sign", [{ emailDomain: ["@gmail.com"] }]],
    ["a wildcard domain", [{ emailDomain: ["*.gmail.com"] }]],
    ["a non-list", { claimPresent: "hd" }],
    ["too many conditions", Array.from({ length: 9 }, () => ({ claimPresent: "hd" }))],
  ])("refuses %s", (_name, rule) => {
    expect(withRule(rule).success).toBe(false);
  });

  it("refuses a rule without the email and email_verified claims it narrows", () => {
    const { emailVerified: _verified, ...noVerified } = policy.mapping;
    const { email: _email, ...noEmail } = policy.mapping;
    expect(withRule(google, noVerified).success).toBe(false);
    expect(withRule(google, noEmail).success).toBe(false);
  });
});
