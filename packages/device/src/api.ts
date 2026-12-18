import { readFileSync } from "node:fs";

export interface AuthorizeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  interval: number;
  expiresIn: number;
}

/** What a token answer carries besides the login itself: how to reach the deployment. */
interface Connection {
  connectUrl: string;
  reconnectGraceSeconds: number;
  /** The program uses 16 MiB when it is absent. */
  maxFrameBytes?: number;
  /**
   * Whether the platform and the organization allow running outside the sandbox (`allowed`) or not
   * (`off`): `login` prints the matching line. Absent counts as allowed.
   */
  outsideSandbox?: "allowed" | "off";
  /** The device's name at the deployment (null when it has none); stored only when a string. */
  deviceName?: string | null;
  /** The organization's name at the deployment; stored only when a string. */
  orgName?: string;
}

/** A machine issued at once for a new device: the program installs its credential. */
export interface IssuedToken extends Connection {
  kind: "issued";
  credential: string;
  orgId: string;
  deviceId: string;
}

/**
 * A proposed replacement of an existing device of this computer: no machine yet. The program
 * stages `candidate` and finishes on the original computer (`finish`).
 */
export interface ReplacementToken extends Connection {
  kind: "replacement";
  orgId: string;
  deviceId: string;
  candidate: string;
  /** The machine the proposal replaces (A): the one the original credential belongs to. */
  expectedMachineId: string;
}

export type TokenResponse = IssuedToken | ReplacementToken;

/** The deployment's decision on a proposed replacement (`POST /device/finish`). */
export interface ReplacementDecision {
  outcome: "committed" | "cancelled";
  deviceId: string;
  predecessorId: string;
  successorId: string | null;
  /** Whether the winner (A when cancelled) is the device's active machine now. */
  current: boolean;
}

/** An error response of the kernel: `{ error: { code, message } }`. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    /** For a network failure (`status` 0): the system error code behind it, when known. */
    readonly networkCode?: string,
  ) {
    super(message);
  }
}

/** The system error code of a failed fetch (`ECONNREFUSED`, …): node puts it in `cause`. */
function systemCode(e: unknown): string | undefined {
  for (let x: unknown = e, depth = 0; x !== undefined && x !== null && depth < 4; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string") return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}

export type FetchFn = typeof fetch;

/** The version in this package's package.json (src/ and dist/ are both one level below it). */
export function programVersion(): string {
  const file = new URL("../package.json", import.meta.url);
  return (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version;
}

async function post<T>(fetchFn: FetchFn, url: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-capybara-csrf": "1" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new ApiError("network", `cannot reach ${url}: ${(e as Error).message}`, 0, systemCode(e));
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    throw new ApiError(
      typeof err?.code === "string" ? err.code : `http_${res.status}`,
      typeof err?.message === "string" ? err.message : `${url} answered ${res.status}`,
      res.status,
    );
  }
  return json as T;
}

export function authorize(
  fetchFn: FetchFn,
  baseUrl: string,
  body: {
    name: string;
    os: "darwin" | "linux";
    arch: string;
    programVersion: string;
    /** The dial-in protocol this program speaks: the confirm page offers its providers only. */
    protocol: string;
  },
): Promise<AuthorizeResponse> {
  return post(fetchFn, `${baseUrl}/api/v1/device/authorize`, body);
}

/**
 * `authorize` for the matched program (`/device/authorize-local`): an existing device of this
 * computer is then replaced only through a finished proposal. An older deployment answers 404
 * before any code is shown.
 */
export function authorizeLocal(
  fetchFn: FetchFn,
  baseUrl: string,
  body: Parameters<typeof authorize>[2],
): Promise<AuthorizeResponse> {
  return post(fetchFn, `${baseUrl}/api/v1/device/authorize-local`, body);
}

/**
 * Finishes a proposed replacement: `commit` (with the original credential) replaces the machine,
 * `resolve` cancels a pending proposal or reads its winner. Both secrets travel only in the body.
 */
export async function finishReplacement(
  fetchFn: FetchFn,
  baseUrl: string,
  body:
    | { mode: "commit"; orgId: string; deviceId: string; candidate: string; original: string }
    | { mode: "resolve"; orgId: string; deviceId: string; candidate: string },
): Promise<ReplacementDecision> {
  const d = await post<unknown>(fetchFn, `${baseUrl}/api/v1/device/finish`, body);
  const r = d as Partial<ReplacementDecision> | undefined;
  if (
    typeof r !== "object" ||
    r === null ||
    (r.outcome !== "committed" && r.outcome !== "cancelled") ||
    typeof r.deviceId !== "string" ||
    r.deviceId === "" ||
    typeof r.predecessorId !== "string" ||
    r.predecessorId === "" ||
    (r.successorId !== null && (typeof r.successorId !== "string" || r.successorId === "")) ||
    typeof r.current !== "boolean"
  )
    throw new ApiError("invalid_decision", "The deployment answered finish with no decision", 200);
  return r as ReplacementDecision;
}

export function token(
  fetchFn: FetchFn,
  baseUrl: string,
  deviceCode: string,
): Promise<TokenResponse> {
  return post(fetchFn, `${baseUrl}/api/v1/device/token`, { deviceCode });
}

/**
 * `logout`: gives the machine credential up at the deployment, which revokes it and shows the
 * device as logged out (204, also for a credential already revoked).
 */
export async function logoutAtDeployment(
  fetchFn: FetchFn,
  baseUrl: string,
  credential: string,
): Promise<void> {
  await post<undefined>(fetchFn, `${baseUrl}/api/v1/device/logout`, { credential });
}

/**
 * Gives the credential up: `acknowledged` on a 2xx (also for one already revoked: the server's
 * no-op, never read as anything else), `offline` only when nothing was sent (the connection was
 * refused or the host not found), `failed` otherwise (an answer, or a delivery that is unknown).
 */
export async function giveUpAtDeployment(
  fetchFn: FetchFn,
  baseUrl: string,
  credential: string,
): Promise<{ result: "acknowledged" | "offline" | "failed"; message?: string }> {
  try {
    await logoutAtDeployment(fetchFn, baseUrl, credential);
    return { result: "acknowledged" };
  } catch (e) {
    const offline =
      e instanceof ApiError &&
      e.status === 0 &&
      (e.networkCode === "ECONNREFUSED" || e.networkCode === "ENOTFOUND");
    return { result: offline ? "offline" : "failed", message: (e as Error).message };
  }
}
