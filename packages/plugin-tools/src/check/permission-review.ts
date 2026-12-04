import {
  describeExecution,
  type ExtensionPackage,
  executionDecision,
  isolatedDeploymentSchema,
  type PermissionSet,
  permissionKeys,
  permissionSetOfPackage,
} from "@capybara-hq/kernel";
import { lintPermissionPurposes, permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import type { Finding } from "./source.js";

/**
 * The manifest lint on the shared permission catalog (extension permission model plan task 1.2e),
 * run by `capybara-plugin check` on each packed extension and by the bootstrap pin checks:
 * - `perm-review` (error): the kernel cannot build the revision's permission set at all;
 * - `perm-purpose` (error): a purpose that matches no declaration;
 * - `perm-catalog` (error): a declared key that no catalog row matches exactly once (an unknown or
 *   ambiguous scope);
 * - `perm-full-access` (error): a declaration of full-access risk without a purpose: full access
 *   is never reviewed without saying why;
 * - `perm-purpose-missing` (warning until the enforcing cutover, task 1.5a): a declaration without
 *   a bilingual purpose; the revision would wait as "Republish with purposes";
 * - `perm-execution` (warning, informational, always): where the revision would run on a host with
 *   isolation: isolated, or full access per realm with the declarations that force it.
 * Mismatched runtime registration is the `perm-*` rules of `plugin-permissions.ts`.
 */
export function permissionReviewFindings(file: string, pkg: ExtensionPackage): Finding[] {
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
  let configSchemaIsolatable = true;
  const schema = pkg.section.configSchemas?.deployment;
  if (schema !== undefined) {
    try {
      isolatedDeploymentSchema(schema);
    } catch {
      configSchemaIsolatable = false;
    }
  } else if (pkg.section.manifest.config.deployment.length > 0) {
    configSchemaIsolatable = false;
  }
  return reviewSetFindings(file, set, {
    client: pkg.section.client !== undefined,
    configSchemaIsolatable,
  });
}

/** The lint of a permission set (exported for tests that need sets no manifest can produce). */
export function reviewSetFindings(
  file: string,
  set: PermissionSet,
  opts: { client: boolean; configSchemaIsolatable: boolean },
): Finding[] {
  const purposes = new Map(Object.entries(set.purposes ?? {}));
  const { errors, warnings } = lintPermissionPurposes(set, purposes);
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
    keys,
    server: true,
    client: opts.client ? {} : undefined,
    host: "available",
    configSchemaIsolatable: opts.configSchemaIsolatable,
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
    out.push(finding("perm-purpose-missing", warning, "warning"));
  }
  out.push(finding("perm-execution", `Execution: ${describeExecution(decision)}`, "warning"));
  return out;
}
