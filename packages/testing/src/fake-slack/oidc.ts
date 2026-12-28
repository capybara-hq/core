import { createSign, type KeyObject, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { reply, str } from "./http.js";
import type { FakeSlackState, FakeSlackUser } from "./types.js";

/** OIDC user profile claims (shared by `userInfo` and ID tokens). */
export function profileClaims(u: FakeSlackUser): Record<string, unknown> {
  return {
    sub: u.id,
    "https://slack.com/user_id": u.id,
    "https://slack.com/team_id": u.teamId,
    name: u.realName ?? u.name,
    given_name: (u.realName ?? u.name).split(" ")[0],
    ...(u.email !== undefined && { email: u.email, email_verified: u.emailVerified ?? false }),
    ...(u.image72 !== undefined && { picture: u.image72 }),
    locale: "en-US",
  };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

function signJwt(claims: Record<string, unknown>, key: KeyObject, keyId: string): string {
  const input = `${b64({ alg: "RS256", typ: "JWT", kid: keyId })}.${b64(claims)}`;
  const sig = createSign("RSA-SHA256").update(input).sign(key).toString("base64url");
  return `${input}.${sig}`;
}

export function handleOidcToken(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  if (str(body.client_id) !== state.clientId) {
    reply(res, { ok: false, error: "invalid_client_id" });
    return;
  }
  if (str(body.client_secret) !== state.clientSecret) {
    reply(res, { ok: false, error: "bad_client_secret" });
    return;
  }
  const code = str(body.code) ?? "";
  const c = state.codes.get(code);
  if (!c) {
    reply(res, { ok: false, error: "invalid_code" });
    return;
  }
  state.codes.delete(code);
  if (str(body.redirect_uri) !== c.redirectUri) {
    reply(res, { ok: false, error: "bad_redirect_uri" });
    return;
  }
  const u = state.users.get(c.userId);
  if (!u) {
    reply(res, { ok: false, error: "invalid_code" });
    return;
  }
  const access = `xoxp-oidc-${randomUUID()}`;
  state.accessTokens.set(access, u.id);
  const now = Math.floor(Date.now() / 1000);
  const t = state.tamper;
  state.tamper = undefined;
  const claims = {
    iss: "https://slack.com",
    aud: state.clientId,
    exp: now + 300,
    iat: now,
    auth_time: now,
    nonce: c.nonce,
    ...profileClaims(u),
    ...t?.claims,
  };
  const idToken = signJwt(
    claims,
    t?.foreignKey ? state.foreign.privateKey : state.signing.privateKey,
    t?.kid ?? state.kid,
  );
  reply(res, { ok: true, access_token: access, token_type: "Bearer", id_token: idToken });
}

export function handleAuthorize(state: FakeSlackState, res: ServerResponse, u: URL): void {
  const q = u.searchParams;
  const redirectUri = q.get("redirect_uri");
  if (!redirectUri) {
    reply(res, { error: "missing redirect_uri" }, 400);
    return;
  }
  const back = new URL(redirectUri);
  const stateParam = q.get("state");
  if (stateParam !== null) back.searchParams.set("state", stateParam);
  const user = state.users.get(q.get("as") ?? "");
  if (q.get("client_id") !== state.clientId || q.get("response_type") !== "code" || !user) {
    back.searchParams.set("error", "access_denied");
  } else {
    const code = `code-${randomUUID()}`;
    state.codes.set(code, { userId: user.id, nonce: q.get("nonce") ?? "", redirectUri });
    back.searchParams.set("code", code);
  }
  res.writeHead(302, { location: back.toString() }).end();
}

export function handleJwks(state: FakeSlackState, res: ServerResponse): void {
  const jwk = state.signing.publicKey.export({ format: "jwk" });
  reply(res, { keys: [{ ...jwk, kid: state.kid, alg: "RS256", use: "sig" }] });
}
