import {
  describeExecution,
  type ExtensionPackage,
  executionDecision,
  permissionKeys,
  permissionSetOfPackage,
} from "@capybara-hq/kernel";
import { lintPermissionPurposes, permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import type { Finding } from "./source.js";

/**
 * The manifest lint on the shared permission catalog (extension permission model plan task 1.2e),
 * run by `capybara-plugin check` on each packed extension and by the bootstrap pin check:
 * - `perm-purpose` (error): a purpose that matches no declaration;
 * - `perm-catalog` (error): a declared key that no catalog row matches exactly once (an unknown or
 *   ambiguous scope);
 * - `perm-full-access` (error): a declaration of full-access risk without a purpose: full access
 *   is never reviewed without saying why;
 * - `perm-purpose-missing` (warning until the enforcing cutover, task 1.5a): a declaration without
 *   a bilingual purpose; the revision would wait as "Republish with purposes";
 * - `perm-execution` (warning, informational): a revision that would not run fully isolated on a
 *   host with isolation: the realms that need full access and the declarations that force them
 *   (silence means it fits isolation).
 * Mismatched runtime registration is the `perm-*` rules of `plugin-permissions.ts`.
 */
export function permissionReviewFindings(file: string, pkg: ExtensionPackage): Finding[] {
  const set = permissionSetOfPackage(pkg);
  const { errors, warnings } = lintPermissionPurposes(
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
    keys,
    server: true,
    client: pkg.section.client === undefined ? undefined : {},
    host: "available",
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
  const purposes = new Map(Object.entries(set.purposes ?? {}));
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
    const [match] = permissionCatalogMatches(key);
    if (match?.risk === "fullAccess") continue;
    out.push(finding("perm-purpose-missing", warning, "warning"));
  }
  const isolated = [decision.server, decision.browser, decision.device].every(
    (placement) => placement.mode === "none" || placement.mode === "isolated",
  );
  if (!isolated) {
    out.push(finding("perm-execution", `Execution: ${describeExecution(decision)}`, "warning"));
  }
  return out;
}
