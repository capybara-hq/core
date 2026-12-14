import * as sdk from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { SandboxProviderUnreachableError } from "../../../sandbox/unreachable.js";
import { IsolatedRpcError, sanitizeChildErrorDetail } from "../rpc-frame.js";
import { deviceJson } from "./device-controls.js";
import type { DeviceCall, DeviceMethod } from "./device-provider.js";
import { codecValue } from "./index.js";

function invalid(): never {
  throw new IsolatedRpcError("invalid");
}

// Keep the allowlist exhaustive even when the SDK adds a code without details.
const codes = {
  no_device: true,
  provider_unavailable: true,
  capability_missing: true,
  not_owner: true,
  service_not_declared: true,
  not_running: true,
  loopback_not_declared: true,
  site_access_not_declared: true,
  loopback_unavailable: true,
  loopback_limit: true,
  invalid_request: true,
  host_not_declared: true,
  host_consent_missing: true,
  host_service_restarting: true,
  not_personal_device: true,
} satisfies Record<sdk.DeviceAccessErrorCode, true>;

export const deviceErrorText = z.string().refine((text) => {
  // The provider connection guard also recognizes a dropped connection by message.
  if (
    sanitizeChildErrorDetail(text) !== text ||
    /socket hang up|\bbearer\s+|authorization\s*:|-----BEGIN .*PRIVATE KEY-----/i.test(text)
  )
    return false;
  return Buffer.from(text).toString() === text;
});
const message = deviceErrorText;
const access = z
  .strictObject({
    kind: z.literal("access"),
    code: z.enum(Object.keys(codes) as sdk.DeviceAccessErrorCode[]),
    message,
    details: z.strictObject({ reason: z.enum(sdk.DEVICE_CONSENT_REFUSAL_REASONS) }).optional(),
  })
  .refine((e) => e.details === undefined || e.code === "host_consent_missing");
const failure = z.discriminatedUnion("kind", [
  access,
  z.strictObject({
    kind: z.literal("project"),
    reason: z.strictObject({ en: message, zh: message.optional() }),
  }),
  z.strictObject({ kind: z.literal("stale"), message, current: z.int().nonnegative().optional() }),
  z.strictObject({
    kind: z.enum([
      "gone",
      "fileSystemGone",
      "replacement",
      "unsettled",
      "scope",
      "notSent",
      "notSentGone",
      "unknown",
      "ordinary",
    ]),
    message,
  }),
  z.strictObject({ kind: z.enum(["offline", "elsewhere", "answerTimeout", "connect", "dropped"]) }),
]);
export type DeviceFailure = z.infer<typeof failure>;

/** Validate both directions before an error can be reconstructed or sent. */
export function parseDeviceError(value: unknown): DeviceFailure {
  try {
    deviceJson(value, 8192);
    const e = codecValue(failure, value);
    if (
      "message" in e &&
      e.message.startsWith("outside_sandbox_refused") &&
      (e.kind !== "scope" ||
        !sdk.outsideSandboxConsentOf(new sdk.SandboxScopeDeniedError(e.message)))
    )
      invalid();
    return e;
  } catch {
    return invalid();
  }
}

/** Only the finite classification crosses. In particular no status code, stack or cause chain. */
export function encodeDeviceError(error: unknown): DeviceFailure {
  if (error instanceof sdk.DeviceAccessError)
    return parseDeviceError({
      kind: "access",
      message: error.message,
      code: error.code,
      ...(error.details !== undefined && { details: error.details }),
    });
  if (sdk.isProjectPathRefusedError(error))
    return parseDeviceError({ kind: "project", reason: error.reason });
  if (sdk.isStaleFenceError(error))
    return parseDeviceError({
      kind: "stale",
      message: error.message,
      ...(error.current !== undefined && { current: error.current }),
    });
  if (error instanceof SandboxProviderUnreachableError)
    return parseDeviceError({ kind: error.failure });
  if (sdk.isDeviceOfflineError(error)) return { kind: "offline" };
  if (error instanceof sdk.DialInStreamElsewhereError) return { kind: "elsewhere" };
  if (sdk.isDialInAnswerTimeoutError(error)) return { kind: "answerTimeout" };
  const message = error instanceof Error ? error.message : "Device provider failed";
  let kind: DeviceFailure["kind"] = "ordinary";
  if (sdk.isDeviceRequestNotSent(error))
    kind =
      error instanceof Error && sdk.isSandboxGoneError(error.cause) ? "notSentGone" : "notSent";
  else if (sdk.isSandboxScopeDeniedError(error)) kind = "scope";
  else if (sdk.isSandboxWorkUnsettledError(error)) kind = "unsettled";
  else if (sdk.isSandboxOperationOutcomeUnknownError(error)) kind = "unknown";
  else if (sdk.isSandboxGoneError(error)) kind = "gone";
  else if (sdk.isFileSystemGoneError(error)) kind = "fileSystemGone";
  else if (sdk.isDeviceReplacementRequired(error)) kind = "replacement";
  return parseDeviceError({ kind, message });
}

const work: ReadonlySet<DeviceMethod> = new Set([
  "exec",
  "startBackground",
  "backgroundStatus",
  "backgroundTail",
  "readFile",
  "writeFile",
  "stat",
  "kill",
]);
export function checkDeviceFailure(call: DeviceCall, error: DeviceFailure): void {
  const { method } = call;
  switch (error.kind) {
    case "access":
      if (
        error.code === "host_consent_missing" &&
        (method !== "ensureService" || !call.args.spec.host)
      )
        invalid();
      break;
    case "gone":
    case "notSentGone":
      if (!work.has(method)) invalid();
      break;
    case "fileSystemGone":
      if (method !== "create") invalid();
      break;
    case "project":
      if (method !== "list" && method !== "scan") invalid();
      break;
    case "replacement":
      if (method !== "destroy" && method !== "destroyByName" && method !== "kill") invalid();
      break;
    case "elsewhere":
      if (method !== "openStream") invalid();
      break;
    case "scope":
      if (
        error.message.startsWith("outside_sandbox_refused") &&
        ((method !== "exec" && method !== "startBackground") || !call.args.req.rules.outsideSandbox)
      )
        invalid();
      break;
    case "stale":
      if (
        ![
          "create",
          "destroy",
          "destroyByName",
          "resume",
          "exec",
          "startBackground",
          "readFile",
          "writeFile",
          "stat",
          "ensureService",
        ].includes(method)
      )
        invalid();
      break;
  }
}

/** For a trusted broker reply or an already verified provider outcome. Identity comes from the caller. */
export function decodeDeviceError(
  value: unknown,
  context: { deviceId: string; timeoutMs: number },
): Error {
  const e = parseDeviceError(value);
  switch (e.kind) {
    case "access":
      return new sdk.DeviceAccessError(
        e.code,
        e.message,
        e.details ? { details: e.details } : undefined,
      );
    case "project":
      return new sdk.ProjectPathRefusedError(
        e.reason.zh === undefined ? { en: e.reason.en } : { en: e.reason.en, zh: e.reason.zh },
      );
    case "stale":
      return new sdk.StaleFenceError(
        e.message,
        e.current === undefined ? undefined : { current: e.current },
      );
    case "scope":
      return new sdk.SandboxScopeDeniedError(e.message);
    case "notSent":
      return new sdk.DeviceRequestNotSentError(e.message);
    case "notSentGone":
      return new sdk.DeviceRequestNotSentError(e.message, {
        cause: new sdk.SandboxGoneError("Device instance is gone"),
      });
    case "gone":
      return new sdk.SandboxGoneError(e.message);
    case "fileSystemGone":
      return new sdk.FileSystemGoneError(e.message);
    case "replacement":
      return new sdk.DeviceReplacementRequiredError(e.message);
    case "unsettled":
      return new sdk.SandboxWorkUnsettledError(e.message);
    case "unknown":
      return new sdk.SandboxOperationOutcomeUnknownError(e.message);
    case "offline":
      return new sdk.DeviceOfflineError(context.deviceId);
    case "elsewhere":
      return new sdk.DialInStreamElsewhereError(context.deviceId);
    case "answerTimeout":
      return new sdk.DialInAnswerTimeoutError(context.timeoutMs);
    case "connect":
    case "dropped":
      return new SandboxProviderUnreachableError(e.kind, "Device transport failed");
    case "ordinary":
      return new Error(e.message);
  }
}
