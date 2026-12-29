import {
  EXTENSION_POINT_CARDINALITY,
  EXTENSION_POINTS,
  type ExtensionManifest,
  type ExtensionPointRef,
  extensionPointRefs,
  OBJECT_STORE_EXTENSION_POINT,
  type PermissionDeclaration,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import semver from "semver";
import { LEGACY_DEVICE_PROVIDER_ERROR } from "../ctx/device-provider-check.js";

/**
 * Code of the {@link ExtensionResolveError} for a single-provider extension point that more than
 * one extension provides: nothing is missing, the extensions conflict (replica reason `conflict`).
 */
export const PROVIDER_CONFLICT = "extension.provider_conflict";

const CONFLICT_RE =
  /^extension point (\S+) is single-provider but provided by: (.+?)(; \S+ is not loaded, so \S+ has no running provider)?$/;

/**
 * The message (and replica `detail`) of a {@link PROVIDER_CONFLICT}; read back by
 * {@link parseProviderConflict}. `unloaded`: the provider the single-provider election picked
 * (named first) is not loaded on this replica, so nothing provides the point here.
 */
export function providerConflictMessage(
  extensionPoint: string,
  providers: string[],
  unloaded?: string,
): string {
  const base = `extension point ${extensionPoint} is single-provider but provided by: ${providers.join(", ")}`;
  return unloaded === undefined
    ? base
    : `${base}; ${unloaded} is not loaded, so ${extensionPoint} has no running provider`;
}

/**
 * The extension point and its providers from a {@link providerConflictMessage}; null for any other
 * text. `unprovided`: the message says the elected provider is not loaded (no running provider).
 */
export function parseProviderConflict(
  detail: string | null,
): { extensionPoint: string; providers: string[]; unprovided?: true } | null {
  const m = detail === null ? null : CONFLICT_RE.exec(detail);
  if (!m) return null;
  return {
    extensionPoint: m[1] as string,
    providers: (m[2] as string).split(", "),
    ...(m[3] !== undefined && { unprovided: true as const }),
  };
}

/**
 * The single-provider extension points among `provides`, sorted in lock order.
 */
export function singlePointsOf(provides: readonly string[]): string[] {
  return [
    ...new Set(
      provides.filter((ref) => {
        try {
          return EXTENSION_POINT_CARDINALITY[parseExtensionPoint(ref).name] === "single";
        } catch {
          return false;
        }
      }),
    ),
  ].sort();
}

/**
 * The single-provider election over enabled install records in `ExtensionInstalls.desired` order
 * (the earliest enabled first): for each single-provider extension point the first record
 * providing it wins (`owners`: point -> winner); every later one is a loser (`losers`: name -> the
 * point it lost and the winner). A required (bootstrap) record is elected before every other one,
 * so the pinned provider wins whenever it was enabled. A loser claims none of its points. The host
 * loads by it; the single-provider guard names its winners, so a refusal names the provider
 * actually running.
 */
export function electSingleProviders(
  desired: readonly {
    name: string;
    required?: boolean;
    section: { manifest: { provides: readonly PermissionDeclaration<string>[] } };
  }[],
): {
  owners: Map<string, string>;
  losers: Map<string, { extensionPoint: string; winner: string }>;
} {
  const owners = new Map<string, string>();
  const losers = new Map<string, { extensionPoint: string; winner: string }>();
  for (const d of [...desired.filter((d) => d.required), ...desired.filter((d) => !d.required)]) {
    const points = singlePointsOf(extensionPointRefs(d.section.manifest.provides));
    const lost = points.find((p) => owners.has(p));
    if (lost !== undefined) {
      losers.set(d.name, { extensionPoint: lost, winner: owners.get(lost) as string });
      continue;
    }
    for (const p of points) owners.set(p, d.name);
  }
  return { owners, losers };
}

/** 插件依赖解析失败（信息列出插件名与能力名）。 */
export class ExtensionResolveError extends Error {
  constructor(
    message: string,
    /** Error code of the failure, when it has one. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "ExtensionResolveError";
  }
}

/**
 * Validate SDK ranges, dependencies, single-provider cardinality and cycles, then preserve input
 * order within each dependency level. An absent required provider is an error. An optional provider
 * participates in ordering and cycle detection when present. Storage permission implies ordering
 * after the object-store provider. The approval gate marks missing storage providers pending.
 */
function validateManifestBasics(manifests: ExtensionManifest[], sdkVersion: string): void {
  const seen = new Set<string>();
  for (const m of manifests) {
    if (seen.has(m.name))
      throw new ExtensionResolveError(`plugin ${m.name}: loaded more than once`);
    seen.add(m.name);
    if (m.provides.includes("device-provider@1"))
      throw new ExtensionResolveError(
        LEGACY_DEVICE_PROVIDER_ERROR,
        "extension.unsupported_extension_point",
      );
    if (!semver.satisfies(sdkVersion, m.sdk)) {
      throw new ExtensionResolveError(
        `plugin ${m.name}: sdk range "${m.sdk}" is not satisfied by SDK_VERSION ${sdkVersion}`,
      );
    }
  }
}

function validateProvidedPoints(manifests: ExtensionManifest[]): void {
  for (const m of manifests) {
    for (const ref of m.provides) {
      const { name, major } = parseExtensionPoint(ref);
      const majors = Object.hasOwn(EXTENSION_POINTS, name)
        ? EXTENSION_POINTS[name]?.majors
        : undefined;
      if (!majors) {
        throw new ExtensionResolveError(
          `Plugin ${m.name} provides ${ref}, which this kernel does not know.`,
          "extension.unsupported_extension_point",
        );
      }
      if (!majors.includes(major)) {
        throw new ExtensionResolveError(
          `Plugin ${m.name} provides ${ref}, which this kernel no longer supports; upgrade it to a version that provides ${name}@${Math.max(...majors)}.`,
          "extension.unsupported_extension_point",
        );
      }
    }
  }
}

function buildProviderMap(
  manifests: ExtensionManifest[],
): Map<ExtensionPointRef, ExtensionManifest[]> {
  const providers = new Map<ExtensionPointRef, ExtensionManifest[]>();
  for (const m of manifests) {
    for (const cap of m.provides) providers.set(cap, [...(providers.get(cap) ?? []), m]);
  }
  for (const [cap, list] of providers) {
    if (
      EXTENSION_POINT_CARDINALITY[parseExtensionPoint(cap).name] === "single" &&
      list.length > 1
    ) {
      throw new ExtensionResolveError(
        providerConflictMessage(
          cap,
          list.map((p) => p.name),
        ),
        PROVIDER_CONFLICT,
      );
    }
  }
  for (const m of manifests) {
    for (const cap of m.requires ?? []) {
      if (!providers.has(cap)) {
        throw new ExtensionResolveError(
          `plugin ${m.name}: required extension point ${cap} has no provider`,
        );
      }
    }
  }
  return providers;
}

export function resolveExtensions(
  manifests: ExtensionManifest[],
  sdkVersion: string,
): ExtensionManifest[] {
  validateManifestBasics(manifests, sdkVersion);
  validateProvidedPoints(manifests);
  const providers = buildProviderMap(manifests);

  const done = new Set<string>();
  const visiting: string[] = [];
  const out: ExtensionManifest[] = [];
  const visit = (m: ExtensionManifest): void => {
    if (done.has(m.name)) return;
    if (visiting.includes(m.name)) {
      const cycle = [...visiting.slice(visiting.indexOf(m.name)), m.name].join(" -> ");
      throw new ExtensionResolveError(`dependency cycle: ${cycle}`);
    }
    visiting.push(m.name);
    for (const cap of [...(m.requires ?? []), ...(m.optional ?? [])]) {
      for (const p of providers.get(cap) ?? []) visit(p);
    }
    if (m.permissions?.storage) {
      for (const p of providers.get(OBJECT_STORE_EXTENSION_POINT) ?? []) if (p !== m) visit(p);
    }
    visiting.pop();
    done.add(m.name);
    out.push(m);
  };
  for (const m of manifests) visit(m);
  return out;
}
