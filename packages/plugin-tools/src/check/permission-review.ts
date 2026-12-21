import {
  deploymentConfigIsolatable,
  describeExecution,
  type ExtensionPackage,
  executionDecision,
  type PermissionSet,
  permissionKeys,
  permissionSetOfPackage,
  secretMarkMismatches,
  unbrokeredSecretFields,
} from "@capybara-hq/kernel";
import { lintPermissionPurposes, permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import type { Finding } from "./source.js";

/** The prefixes of `@capybara-hq/testing`'s generated fixture purposes. */
const FIXTURE_PURPOSE = /^\s*Test fixture:/i;
const FIXTURE_PURPOSE_ZH = /^\s*测试夹具：/;

/**
 * The manifest lint on the shared permission catalog (extension permission model plan task 1.2e),
 * run by `capybara-plugin check` on each packed extension and by the bootstrap pin checks:
 * - `perm-review` (error): the kernel cannot build the revision's permission set at all;
 * - `perm-purpose` (error): a purpose that matches no declaration;
 * - `perm-catalog` (error): a declared key that no catalog row matches exactly once (an unknown or
 *   ambiguous scope);
 * - `perm-full-access` (error): a declaration of full-access risk without a purpose: full access
 *   is never reviewed without saying why;
 * - `perm-purpose-missing` (error): a declaration without a bilingual purpose. The
 *   revision waits as "Republish with purposes".
 * - `perm-purpose-fixture` (error, published packages only): a purpose generated for test fixtures
 *   (`@capybara-hq/testing`'s `withFixturePurposes`, "Test fixture: …" or its Chinese form) in a
 *   package that is not private: it would reach a real review;
 * - `perm-execution` (warning, informational, always): where the revision would run on a host with
 *   isolation: isolated, or full access per realm with the declarations that force it.
 * - `perm-secret-mark` (error): a deployment field marked secret in only one of the manifest and
 *   its compiled config schema (a package altered after packing); the kernel refuses to isolate it.
 * Mismatched runtime registration is the `perm-*` rules of `plugin-permissions.ts`.
 */
export function permissionReviewFindings(
  file: string,
  pkg: ExtensionPackage,
  opts: { published?: boolean } = {},
): Finding[] {
  let set: PermissionSet;
  try {
    set = permissionSetOfPackage(pkg);
  } catch (err) {
    return [
      {
        file,
        line: 1,
        rule: "perm-review",
        message: `The kernel cannot review this extension's permissions: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    ];
  }
  // the kernel acts on the config schema's secret marks, the review on the manifest's: they must
  // agree (#1880 review L1), or the kernel refuses to isolate the revision
  const marks: Finding[] = secretMarkMismatches(pkg.section).map((path) => ({
    file,
    line: 1,
    rule: "perm-secret-mark",
    message: `Config field ${path} is marked secret in only one of the manifest and its config schema; repack the plugin with capybara-plugin pack`,
  }));
  return [
    ...marks,
    ...reviewSetFindings(file, set, {
      plugin: pkg.section.manifest.name,
      client: pkg.section.client !== undefined,
      configSchemaIsolatable: deploymentConfigIsolatable(pkg.section),
      unbrokeredSecrets: unbrokeredSecretFields(pkg.section),
      published: opts.published ?? true,
    }),
  ];
}

/** The lint of a permission set (exported for tests that need sets no manifest can produce). */
export function reviewSetFindings(
  file: string,
  set: PermissionSet,
  opts: {
    plugin?: string;
    client: boolean;
    configSchemaIsolatable: boolean;
    /** The secret config fields no reviewed broker names (`unbrokeredSecretFields`). */
    unbrokeredSecrets?: readonly string[];
    published?: boolean;
  },
): Finding[] {
  // the lint adds the raw egress purpose, which the set keeps on its declaration
  const { errors, warnings, purposes } = lintPermissionPurposes(
    set,
    new Map(Object.entries(set.purposes ?? {})),
  );
  const finding = (rule: string, message: string, severity?: "warning"): Finding => ({
    file,
    line: 1,
    rule,
    message,
    ...(severity && { severity }),
  });
  const out: Finding[] = [];
  const keys = permissionKeys(set);
  const decision = executionDecision({
    plugin: opts.plugin,
    keys,
    server: true,
    client: opts.client ? {} : undefined,
    host: "available",
    configSchemaIsolatable: opts.configSchemaIsolatable,
    ...(opts.unbrokeredSecrets && { unbrokeredSecrets: opts.unbrokeredSecrets }),
  });
  const unknown = new Set(decision.unknownKeys);
  for (const error of errors) {
    if (error.startsWith("Expected one catalog risk row for ")) continue;
    out.push(finding("perm-purpose", error));
  }
  for (const key of unknown) {
    out.push(
      finding("perm-catalog", `No single permission catalog row matches ${key}: an unknown scope`),
    );
  }
  for (const key of keys) {
    const [match] = permissionCatalogMatches(key);
    if (match?.risk === "fullAccess" && !purposes.has(key) && !unknown.has(key)) {
      out.push(
        finding(
          "perm-full-access",
          `${key} asks for full access without a purpose: declare why it needs the realm's privileges`,
        ),
      );
    }
  }
  for (const warning of warnings) {
    const key = warning.replace(/^Missing permission purpose: /, "");
    if (permissionCatalogMatches(key)[0]?.risk === "fullAccess") continue;
    out.push(finding("perm-purpose-missing", warning));
  }
  if (opts.published !== false) {
    for (const [key, purpose] of purposes) {
      if (FIXTURE_PURPOSE.test(purpose.en) || FIXTURE_PURPOSE_ZH.test(purpose.zh)) {
        out.push(
          finding(
            "perm-purpose-fixture",
            `The purpose of ${key} is generated text for test fixtures ("${purpose.en}"): write what the permission does for this plugin`,
          ),
        );
      }
    }
  }
  out.push(finding("perm-execution", `Execution: ${describeExecution(decision)}`, "warning"));
  return out;
}
