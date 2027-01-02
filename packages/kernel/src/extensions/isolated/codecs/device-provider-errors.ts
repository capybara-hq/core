import * as sdk from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { STOP_UNCONFIRMED_TEXT } from "../../../device-access/scope-text.js";
import {
  SERVICE_REQUEST_BUDGET_TEXT,
  SERVICE_REQUEST_TIMEOUT_TEXT,
} from "../../../sandbox/service-request-budget.js";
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
  host_service_stop_unconfirmed: true,
  not_personal_device: true,
} satisfies Record<sdk.DeviceAccessErrorCode, true>;

// Content checks are independent of the field limit. The SDK permits longer merge
// diagnostics than the single-line messages accepted on error frames.
export const deviceDiagnostic = z
  .string()
  .min(1)
  .refine((text) => {
    // The provider connection guard also recognizes a dropped connection by message.
    if (
      text.trim() !== text ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
      /socket hang up|\bbearer\s+|authorization\s*:|-----BEGIN .*PRIVATE KEY-----/i.test(text)
    )
      return false;
    deviceJson(text, 6 * sdk.EXEC_MERGE_ERROR_MAX + 2);
    return Buffer.from(text).toString() === text;
  });
export const deviceErrorText = deviceDiagnostic.refine(
  (text) => sanitizeChildErrorDetail(text) === text,
);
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

/** Provider to kernel. Preserve explicitly public SDK messages after content validation. */
export function encodeDeviceError(error: unknown): DeviceFailure {
  return projectFailure(error, "provider");
}

/** Broker to child. Host diagnostics are private regardless of their content or length. */
export function encodeDeviceBrokerError(error: unknown): DeviceFailure {
  return projectFailure(error, "broker");
}

const publicMessages = {
  ordinary: "Device provider failed",
  notSent: "Device request was not sent",
  notSentGone: "Device instance disappeared before dispatch",
  gone: "Device instance is gone",
  fileSystemGone: "Device file system is gone",
  scope: "Device operation was refused",
  unsettled: "Previous device work has not settled",
  unknown: "Device operation outcome is unknown",
  replacement: "Device instance replacement is required",
};

function brokerAccessMessage(error: sdk.DeviceAccessError) {
  if (error.code === "host_service_stop_unconfirmed") return STOP_UNCONFIRMED_TEXT;
  if (error.code === "invalid_request") {
    if (error.message === SERVICE_REQUEST_TIMEOUT_TEXT) return SERVICE_REQUEST_TIMEOUT_TEXT;
    if (error.message === SERVICE_REQUEST_BUDGET_TEXT) return SERVICE_REQUEST_BUDGET_TEXT;
  }
  return "Device access was refused";
}

function classifyOrdinaryFailureKind(error: unknown): keyof typeof publicMessages {
  if (sdk.isDeviceRequestNotSent(error)) {
    return error instanceof Error && sdk.isSandboxGoneError(error.cause)
      ? "notSentGone"
      : "notSent";
  }
  if (sdk.isSandboxScopeDeniedError(error)) return "scope";
  if (sdk.isSandboxWorkUnsettledError(error)) return "unsettled";
  if (sdk.isSandboxOperationOutcomeUnknownError(error)) return "unknown";
  if (sdk.isSandboxGoneError(error)) return "gone";
  if (sdk.isFileSystemGoneError(error)) return "fileSystemGone";
  if (sdk.isDeviceReplacementRequired(error)) return "replacement";
  return "ordinary";
}

function projectFailure(error: unknown, source: "provider" | "broker"): DeviceFailure {
  const broker = source === "broker";
  if (error instanceof sdk.DeviceAccessError)
    return parseDeviceError({
      kind: "access",
      message: broker ? brokerAccessMessage(error) : error.message,
      code: error.code,
      ...(error.details !== undefined && { details: error.details }),
    });
  if (sdk.isProjectPathRefusedError(error))
    return parseDeviceError({
      kind: "project",
      reason: broker ? { en: "Project path was refused" } : error.reason,
    });
  if (sdk.isStaleFenceError(error))
    return parseDeviceError({
      kind: "stale",
      message: broker ? "Device fence is stale" : error.message,
      ...(error.current !== undefined && { current: error.current }),
    });
  if (error instanceof SandboxProviderUnreachableError)
    return parseDeviceError({ kind: error.failure });
  if (sdk.isDeviceOfflineError(error)) return { kind: "offline" };
  if (error instanceof sdk.DialInStreamElsewhereError) return { kind: "elsewhere" };
  if (sdk.isDialInAnswerTimeoutError(error)) return { kind: "answerTimeout" };

  const kind = classifyOrdinaryFailureKind(error);
  if (!broker && error instanceof Error) return parseDeviceError({ kind, message: error.message });
  const refusal = kind === "scope" ? sdk.outsideSandboxConsentOf(error) : undefined;
  const message = publicMessages[kind];
  return parseDeviceError({
    kind,
    message: refusal ? sdk.outsideSandboxConsentMessage(refusal, message) : message,
  });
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
