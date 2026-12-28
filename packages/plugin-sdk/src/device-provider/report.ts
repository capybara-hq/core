import type { SandboxHandle } from "./handles.js";
import { exactKeys, isRecord } from "./parse-helpers.js";
import { validateSandboxPathShape } from "./paths.js";

/** Text in English with an optional Chinese translation (what a person reads). */
export interface DeviceText {
  en: string;
  zh?: string;
}

/** The device a provider answers about: the kernel's device id, its org and the instance, if any. */
export interface DeviceRef {
  deviceId: string;
  orgId: string;
  /** The current instance, or null when the device has none. */
  handle: SandboxHandle | null;
}

/**
 * One limit line of a {@link DeviceReport} (shown as is; the provider enforces it). `value` is
 * text too: words in it get a Chinese form; pure data (a path, a size) may carry `en` only.
 */
export interface DeviceReportLimit {
  label: DeviceText;
  value: DeviceText;
}

/**
 * What a provider tells about a device ({@link DeviceProvider.report}): shown to people, never
 * used for enforcement. `revision` must change whenever anything that affects what was approved
 * against the report changes (how commands are confined, what the device may reach): a new
 * revision invalidates the approvals, grants and pending admissions bound to the old one.
 * Display-only facts (for example the shared project roots shown as a limit line) may change
 * without a revision change: announce such a change with `ctx.devices.reportChanged`, and the
 * kernel stores the new text without invalidating anything. `home` is the owner's home directory
 * (absolute) or null; `reset` says whether the provider can reset the device's files.
 */
export interface DeviceReport {
  revision: string;
  description: DeviceText;
  home: string | null;
  limits: DeviceReportLimit[];
  reset: boolean;
}

/** Size limits {@link parseDeviceReport} enforces. */
export const DEVICE_REPORT_LIMITS = Object.freeze({
  revisionChars: 128,
  descriptionChars: 300,
  limits: 8,
  limitLabelChars: 60,
  limitValueChars: 60,
  homeChars: 4096,
});

function parseText(v: unknown, max: number, what: string): DeviceText {
  if (!isRecord(v)) throw new TypeError(`${what} must be an object`);
  exactKeys(v, ["en", "zh"], what);
  const { en, zh } = v;
  if (typeof en !== "string" || en === "" || en.length > max) {
    throw new TypeError(`${what}.en must be a non-empty string of at most ${max} characters`);
  }
  if (zh === undefined) return { en };
  if (typeof zh !== "string" || zh === "" || zh.length > max) {
    throw new TypeError(`${what}.zh must be a non-empty string of at most ${max} characters`);
  }
  return { en, zh };
}

/** Checks a provider's report; throws `TypeError` on any other shape, returns a clean copy. */
export function parseDeviceReport(value: unknown): DeviceReport {
  const L = DEVICE_REPORT_LIMITS;
  if (!isRecord(value)) throw new TypeError("device report must be an object");
  exactKeys(value, ["revision", "description", "home", "limits", "reset"], "device report");
  const { revision, home, limits, reset } = value;
  if (typeof revision !== "string" || revision === "" || revision.length > L.revisionChars) {
    throw new TypeError(
      `device report revision must be a non-empty string of at most ${L.revisionChars} characters`,
    );
  }
  const description = parseText(value.description, L.descriptionChars, "device report description");
  if (home !== null) {
    if (typeof home !== "string" || home.length > L.homeChars) {
      throw new TypeError("device report home must be an absolute path or null");
    }
    const errors = validateSandboxPathShape(home);
    if (errors.length > 0) throw new TypeError(`device report home: ${errors.join("; ")}`);
  }
  if (!Array.isArray(limits) || limits.length > L.limits) {
    throw new TypeError(`device report limits must be an array of at most ${L.limits} entries`);
  }
  const parsedLimits = limits.map((raw, i): DeviceReportLimit => {
    const what = `device report limits[${i}]`;
    if (!isRecord(raw)) throw new TypeError(`${what} must be an object`);
    exactKeys(raw, ["label", "value"], what);
    return {
      label: parseText(raw.label, L.limitLabelChars, `${what}.label`),
      value: parseText(raw.value, L.limitValueChars, `${what}.value`),
    };
  });
  if (typeof reset !== "boolean") throw new TypeError("device report reset must be a boolean");
  return { revision, description, home, limits: parsedLimits, reset };
}
