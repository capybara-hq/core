import { z } from "zod";
import { codecValue } from "./index.js";

export const url = z.string().max(8192);
export const oauthId = z.string().min(1).max(512);
const publicConfig = z.record(z.string(), z.unknown());
export const reference = z.string().regex(/^[0-9a-f]{32}$/);
const authorize = z.strictObject({
  config: publicConfig,
  redirectUri: url,
  state: oauthId,
  nonce: oauthId,
  codeChallenge: oauthId.optional(),
  codeChallengeMethod: z.literal("S256").optional(),
});
const callback = z.strictObject({
  config: publicConfig,
  exchange: reference,
  redirectUri: url,
  nonce: oauthId,
});
/**
 * The isolated callback's reply: the evidence of the kernel's exchange, or the one closed refusal
 * a plugin may report (an `IdentitySourceRefused` in the child). No message text crosses.
 */
const proof = z.union([
  z.strictObject({ evidence: reference }),
  z.strictObject({ refused: z.literal("account_not_allowed") }),
]);
/** The closed refusal an isolated child sends for an `IdentitySourceRefused` (no message text). */
export const IDENTITY_REFUSED_REPLY = Object.freeze({ refused: "account_not_allowed" as const });

export const identityAuthorizeRequest = (value: unknown) => codecValue(authorize, value);
export const identityCallbackRequest = (value: unknown) => codecValue(callback, value);
export const identityCallbackReply = (value: unknown) => codecValue(proof, value);
