import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { failJson, hex, replyJson, str } from "./frame.js";
import type { FakeLarkState } from "./types.js";

/** OAuth error response: HTTP 400 + `{code, error, error_description}` (matching Lark v2 token API). */
function oauthFail(res: ServerResponse, code: number, error: string, description: string): void {
  replyJson(res, { code, error, error_description: description }, 400);
}

export function handleOAuthToken(
  state: FakeLarkState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  if (body.grant_type !== "authorization_code") {
    oauthFail(res, 20036, "unsupported_grant_type", "grant_type");
    return;
  }
  if (str(body.client_id) !== state.appId || str(body.client_secret) !== state.appSecret) {
    oauthFail(res, 20002, "invalid_client", "The client secret is invalid.");
    return;
  }
  const rec = state.codes.get(str(body.code) ?? "");
  if (!rec) {
    oauthFail(res, 20003, "invalid_grant", "The authorization code is not found.");
    return;
  }
  if (rec.used) {
    oauthFail(res, 20065, "invalid_grant", "The authorization code has been used.");
    return;
  }
  rec.used = true;
  if (str(body.redirect_uri) !== rec.redirectUri) {
    oauthFail(res, 20071, "invalid_grant", "The provided redirect URI does not match.");
    return;
  }
  if (rec.challenge !== undefined) {
    const verifier = str(body.code_verifier) ?? "";
    const expected =
      rec.method === "S256" ? createHash("sha256").update(verifier).digest("base64url") : verifier;
    if (verifier === "" || expected !== rec.challenge) {
      oauthFail(res, 20049, "invalid_grant", "PKCE code challenge failed.");
      return;
    }
  }
  const t = `u-fake-${++state.userIssued}-${hex(6)}`;
  state.userTokens.set(t, rec.openId);
  replyJson(res, {
    code: 0,
    access_token: t,
    expires_in: 7200,
    token_type: "Bearer",
    scope: "",
  });
}

export function handleUserInfo(state: FakeLarkState, res: ServerResponse, token: string): void {
  const openId = state.userTokens.get(token);
  const usr = openId !== undefined ? state.users.get(openId) : undefined;
  if (!usr) {
    failJson(res, 20005, "The user access token passed is invalid", 401);
    return;
  }
  replyJson(res, {
    code: 0,
    msg: "success",
    data: {
      name: usr.name,
      ...(usr.enName !== undefined && { en_name: usr.enName }),
      ...(usr.avatar72 !== undefined && {
        avatar_url: usr.avatar72,
        avatar_thumb: usr.avatar72,
      }),
      open_id: usr.openId,
      union_id: `on_${usr.openId}`,
      ...(usr.email !== undefined && { email: usr.email }),
      ...(usr.enterpriseEmail !== undefined && { enterprise_email: usr.enterpriseEmail }),
      tenant_key: usr.tenantKey ?? state.tenantKey,
    },
  });
}

/** Authorization page: `&as=<open_id>` simulates that user consenting to authorization. */
export function handleAuthorize(state: FakeLarkState, res: ServerResponse, u: URL): void {
  const redirect = u.searchParams.get("redirect_uri");
  if (!redirect) {
    failJson(res, 20001, "redirect_uri is required");
    return;
  }
  const back = new URL(redirect);
  const stateParam = u.searchParams.get("state");
  if (stateParam !== null) back.searchParams.set("state", stateParam);
  const as = u.searchParams.get("as") ?? "";
  if (u.searchParams.get("client_id") !== state.appId || !state.users.has(as)) {
    back.searchParams.set("error", "access_denied");
  } else {
    const code = hex(24);
    const challenge = u.searchParams.get("code_challenge");
    state.codes.set(code, {
      openId: as,
      redirectUri: redirect,
      ...(challenge !== null && { challenge }),
      method: u.searchParams.get("code_challenge_method") ?? "plain",
      used: false,
    });
    back.searchParams.set("code", code);
  }
  res.writeHead(302, { location: back.toString() });
  res.end();
}
