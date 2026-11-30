import { apiFetch } from "./api";

/** 内核 `GET /api/v1/me` 的响应（只声明界面用到的字段）。 */
export interface Account {
  id: string;
  displayName: string;
  email: string | null;
  isSuperAdmin: boolean;
  /** The avatar route (`/api/v1/accounts/<id>/avatar?v=…`); null draws the initial. */
  avatarUrl: string | null;
  /** Where the shown avatar comes from: an upload, the SSO identity, or nothing. */
  avatarSource: { kind: "upload" } | { kind: "identity"; source: string } | null;
  /** Signed in with a generated initial password: must set its own before anything else. */
  mustChangePassword?: boolean;
}

export interface Membership {
  orgId: string;
  slug: string;
  name: string;
  role: string;
}

export interface Me {
  account: Account;
  via: "session" | "pat";
  currentOrgId: string | null;
  memberships: Membership[];
  /** Whether this account may create an organization (the deployment's `orgCreation` setting). */
  canCreateOrg: boolean;
}

export interface SetupInput {
  login: string;
  password: string;
  displayName: string;
  orgName?: string;
  setupToken?: string;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/** What signing in answers (kernel `Account`): the account row, without the avatar fields of `/me`. */
export type SignedInAccount = Omit<Account, "avatarUrl" | "avatarSource">;

/** 本地登录；成功后内核通过代理设置会话 Cookie。 */
export const login = (loginName: string, password: string) =>
  apiFetch<{ account: SignedInAccount }>(
    "/api/v1/auth/login",
    post({ login: loginName, password }),
  );

export const logout = () => apiFetch<void>("/api/v1/auth/logout", { method: "POST" });

export const getMe = () => apiFetch<Me>("/api/v1/me");

/** The path where an account with a generated initial password sets its own. */
export const CHANGE_PASSWORD_PATH = "/change-password";

/** Changes the signed-in account's password (the web session's other sessions are revoked). */
export const changePassword = (currentPassword: string, newPassword: string) =>
  apiFetch<void>("/api/v1/me/password", {
    method: "PUT",
    body: JSON.stringify({ currentPassword, newPassword }),
  });

/** Creates an organization owned by the current account. */
export const createOrg = (name: string) =>
  apiFetch<{ org: { id: string; slug: string; name: string } }>("/api/v1/orgs", post({ name }));

/** 切换当前组织（仅 Web 会话）。 */
export const setCurrentOrg = (orgId: string | null) =>
  apiFetch<void>("/api/v1/me/current-org", { method: "PUT", body: JSON.stringify({ orgId }) });

export const getSetupStatus = () =>
  apiFetch<{ needsSetup: boolean }>("/api/v1/setup", { cache: "no-store" });

/** 完成初始化向导；成功后内核直接登录（设会话 Cookie）。 */
export const completeSetup = (input: SetupInput) =>
  apiFetch<{ account: SignedInAccount }>("/api/v1/setup", post(input));
