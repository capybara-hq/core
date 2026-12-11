import {
  defineExtension,
  IDENTITY_SOURCE_EXTENSION_POINT,
  type IdentitySource,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest identity source (`identity-source@1`,
 * an isolatable point since catalog 11). Its reviewed policy signs in with OpenID Connect at
 * `https://identity.isolation.test` (authorize `/authorize`, token `/token`, keys `/keys`, issuer
 * `https://identity.isolation.test`, PKCE). `authorizeUrl` builds the authorize redirect from the
 * platform-only deployment config's `clientId` (the client secret `clientSecret` stays with the
 * kernel). `callback` returns the kernel's exchange evidence as is. No other permissions.
 */

const ORIGIN = "https://identity.isolation.test";

const DeploymentConfig = platformOnly(
  z.object({
    clientId: z
      .string()
      .min(1)
      .meta({
        purpose: {
          en: "Identify the fixture OAuth client.",
          zh: "标识测试 OAuth 客户端。",
        },
      }),
    clientSecret: secret(z.string().min(1)).meta({
      purpose: {
        en: "Authenticate the fixture OAuth client when the kernel exchanges a code.",
        zh: "内核换取授权码时验证测试 OAuth 客户端。",
      },
    }),
  }),
);

export default defineExtension({
  name: "isolation-identity",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: IDENTITY_SOURCE_EXTENSION_POINT,
      purpose: {
        en: "Let people sign in with the fixture identity provider.",
        zh: "让用户通过测试身份提供方登录。",
      },
    },
  ],
  permissions: {
    identityPolicy: {
      label: { en: "Isolation identity", zh: "隔离身份" },
      authorizeUrl: `${ORIGIN}/authorize`,
      tokenUrl: `${ORIGIN}/token`,
      body: "form",
      clientIdField: "clientId",
      clientSecretField: "clientSecret",
      publicFields: [],
      pkce: true,
      purpose: {
        en: "The platform exchanges the code and verifies the fixture ID token.",
        zh: "由平台换取授权码并验证测试身份令牌。",
      },
      verification: {
        kind: "oidc",
        issuers: [ORIGIN],
        jwksUrl: `${ORIGIN}/keys`,
        algorithms: ["RS256"],
        requiredClaims: [],
      },
      mapping: { subject: "sub", tenant: { kind: "claim", field: "tenant", fallback: "points" } },
    },
    network: [
      {
        value: "identity.isolation.test",
        purpose: {
          en: "Exchange sign-in codes and read signing keys at the fixture identity provider.",
          zh: "在测试身份提供方换取登录授权码并读取签名密钥。",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const source: IdentitySource = {
      label: { en: "Isolation identity", zh: "隔离身份" },
      authorizeUrl({ config, redirectUri, state, nonce, codeChallenge, codeChallengeMethod }) {
        const { clientId } = DeploymentConfig.pick({ clientId: true }).parse(config);
        const url = new URL(`${ORIGIN}/authorize`);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("client_id", clientId);
        url.searchParams.set("redirect_uri", redirectUri);
        url.searchParams.set("state", state);
        url.searchParams.set("nonce", nonce);
        if (codeChallenge !== undefined && codeChallengeMethod !== undefined) {
          url.searchParams.set("code_challenge", codeChallenge);
          url.searchParams.set("code_challenge_method", codeChallengeMethod);
        }
        return url.toString();
      },
      async callback({ exchange }) {
        const exchangeIdentity = ctx.net.exchangeIdentity;
        if (exchange === undefined || exchangeIdentity === undefined) {
          throw new Error("isolation-identity signs in through the kernel's exchange only");
        }
        const { evidence } = await exchangeIdentity.call(ctx.net, exchange);
        return { evidence };
      },
    };
    ctx.provide(IDENTITY_SOURCE_EXTENSION_POINT, source);
  },
});
