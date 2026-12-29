import { readFile } from "node:fs/promises";
import {
  type CatalogCli,
  type KernelLogger,
  openCatalogCli,
  type PluginReview,
} from "@capybara-hq/kernel";
import { readLine } from "./admin-create.js";
import { type ExtensionsIo, parseInstallTarget, withOpened } from "./extensions.js";

/** Input and output streams of the plugins commands (replaceable in tests). */
export type PluginsIo = ExtensionsIo;

const defaultIo = (): PluginsIo => ({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const withCatalog = <T>(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  fn: (cli: CatalogCli) => Promise<T>,
) => withOpened(log, env, (config) => openCatalogCli(config, log), fn);

/** `capybara plugins list`: the catalog's items with their latest version, components and scope
 * (with `builtin` / `disabled` markers). */
export async function runPluginsList(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: PluginsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCatalog(log, env, async (cli) => {
      const items = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const page = await cli.catalog.page({ offset });
        items.push(...page.items);
        offset = page.nextOffset;
      }
      if (items.length === 0) {
        io.stdout.write("No plugins in the catalog.\n");
        return 0;
      }
      const lines = [["NAME", "VERSION", "COMPONENTS", "SCOPE"].join("\t")];
      for (const item of items) {
        const { versions } = await cli.catalog.get(item.id);
        const m = versions.find((v) => v.version === item.latestVersion)?.manifest;
        const components = [
          ...(m?.extension ? ["extension"] : []),
          ...(m?.skills && m.skills.length > 0 ? [count(m.skills.length, "skill")] : []),
          ...(m?.connectorTemplates && m.connectorTemplates.length > 0
            ? [count(m.connectorTemplates.length, "connector template")]
            : []),
        ];
        const scope = [
          item.scope,
          ...(item.builtin ? ["builtin"] : []),
          ...(item.disabled ? ["disabled"] : []),
        ];
        lines.push(
          [item.name, item.latestVersion, components.join(", ") || "-", scope.join(" ")].join("\t"),
        );
      }
      io.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: plugins list failed: ${errMsg(e)}\n`);
    return 1;
  }
}

const GIT_TARGET_USAGE = "git:<url>[#<ref>][:<path>]";

/** The target of `plugins import`: a file, an npm package, or a git repository (folder). */
export type PluginsImportTarget =
  | ReturnType<typeof parseInstallTarget>
  | { kind: "git"; url: string; ref?: string; path?: string };

/**
 * Parses `<file.tgz>`, `npm:<name>[@<version>]` and `git:<url>[#<ref>][:<path>]`. The url is an
 * https URL or the GitHub shorthand `owner/repo`; `:<path>` starts at the first colon after the
 * ref, or (without a ref) the first colon in the URL's path, so a port in the URL is not a path.
 */
export function parsePluginsImportTarget(target: string): PluginsImportTarget {
  if (!target.startsWith("git:")) return parseInstallTarget(target);
  const spec = target.slice(4);
  const bad = () => new Error(`plugins import: "${target}" is not of the form ${GIT_TARGET_USAGE}`);
  let url: string;
  let ref: string | undefined;
  let path: string | undefined;
  const hash = spec.indexOf("#");
  if (hash >= 0) {
    url = spec.slice(0, hash);
    const rest = spec.slice(hash + 1);
    const colon = rest.indexOf(":");
    ref = colon >= 0 ? rest.slice(0, colon) : rest;
    if (colon >= 0) path = rest.slice(colon + 1);
  } else {
    const scheme = spec.indexOf("://");
    const pathStart = scheme >= 0 ? spec.indexOf("/", scheme + 3) : 0;
    const colon = pathStart >= 0 ? spec.indexOf(":", pathStart) : -1;
    url = colon >= 0 ? spec.slice(0, colon) : spec;
    if (colon >= 0) path = spec.slice(colon + 1);
  }
  if (url === "" || ref === "" || path === "") throw bad();
  return {
    kind: "git",
    url,
    ...(ref !== undefined && { ref }),
    ...(path !== undefined && { path }),
  };
}

const EXTENSION_ACTION_TEXT = {
  install: () => "not installed on this deployment",
  upgrade: (current: string | null) => `installed at ${current}, replaced when deployed`,
  keep: () => "this exact package is installed",
};

/**
 * Untrusted text made safe for the terminal: C0, DEL and C1 control characters (escape sequences)
 * and the bidirectional formatting characters become `?`.
 */
const printable = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced
  s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");

const RISK_ORDER = [
  "fullAccess",
  "custodian",
  "sensitive",
  "standard",
  "informational",
  null,
] as const;

function appendRevisionPermissions(
  out: string[],
  revision: NonNullable<NonNullable<PluginReview["extension"]>["revision"]>,
): void {
  const { display, blocked } = revision;
  for (const row of display.rows) {
    if (row.platformCredential) out.push(`  ! ${row.en}`, `  ! ${row.zh}`);
  }
  if (display.rows.length === 0) out.push("  permissions: none");
  for (const risk of RISK_ORDER) {
    const rows = display.rows.filter((row) => row.risk === risk);
    if (rows.length === 0) continue;
    const label = risk === "fullAccess" ? "full access" : (risk ?? "unknown risk");
    out.push(`  permissions (${label}):`);
    for (const row of rows) {
      out.push(`    ${row.key}${row.en ? ` — ${row.en}` : ""}`);
    }
  }
  for (const [realm, reasons] of Object.entries(display.execution.realms)) {
    out.push(`  ! Full access in the ${realm} realm: ${reasons.join(", ")}`);
    if (reasons.includes("host.no-isolation")) {
      out.push("    The host has no isolation supervisor. Check with: capybara doctor isolation");
    }
  }
  if (blocked !== undefined) out.push(`  ! Permission approval blocked: ${blocked}`);
}

function appendExtensionReviewLines(
  out: string[],
  e: NonNullable<PluginReview["extension"]>,
): void {
  out.push(
    `Extension ${e.name} ${e.version}: ${EXTENSION_ACTION_TEXT[e.action](e.currentVersion)}`,
  );
  if (e.revision !== undefined) {
    appendRevisionPermissions(out, e.revision);
  } else {
    for (const g of e.permissions) {
      out.push(`  permissions (${g.sensitive ? "sensitive" : "standard"}): ${g.items.join(", ")}`);
    }
    if (e.permissions.length === 0) out.push("  permissions: none");
  }
  for (const k of e.added) out.push(`  + ${k}`);
  for (const k of e.removed) out.push(`  - ${k}`);
  for (const w of e.warnings) {
    out.push(`  ! [${w.kind}] ${w.file}:${w.line}  ${w.statement}`);
  }
}

function appendTranslationLines(out: string[], t: NonNullable<PluginReview["translation"]>): void {
  const n = (g: string) => t.items.filter((i) => i.group === g).length;
  out.push(
    `Translated from a Claude Code plugin: imported ${n("imported")}, converted ${n("converted")}, needs input ${n("needsInput")}, ignored ${n("ignored")}, warnings ${n("warnings")}`,
  );
  for (const i of t.items) {
    if (i.group === "imported") continue;
    const detail = Object.entries(i.detail ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    out.push(
      `  ${i.group}: ${i.code} ${i.name}${i.path !== undefined ? ` (${i.path})` : ""}${detail !== "" ? ` ${detail}` : ""}`,
    );
  }
}

function appendReviewHeader(out: string[], r: PluginReview): void {
  if (r.pluginVersion !== undefined) {
    out.push(
      `  version: ${r.version} (plugin.json says ${r.pluginVersion}; that version is already imported with other content)`,
    );
  }
  const d = r.source.detail;
  if (d !== undefined && "commit" in d) {
    const pin = d.followsBranch ? `ref ${d.ref ?? "HEAD"}, follows the branch` : "pinned";
    out.push(
      `  git: ${d.host} ${d.repo}${d.path !== "." ? ` path ${d.path}` : ""}, commit ${d.commit} (${pin})`,
    );
  }
  if (r.repository !== undefined) {
    out.push(`  repository: ${r.repository} (from the plugin, not verified)`);
  }
  out.push(`  content digest: ${r.contentDigest}`);
  const p = r.provenance;
  out.push(
    p.checked
      ? `  provenance: built from ${p.repository}@${p.commit} by ${p.workflow}`
      : `  provenance not checked: ${p.reason}`,
  );
  if (r.provenanceWarning === "repository_mismatch") {
    out.push("  ! the marketplace's repository differs from the attested repository");
  }
}

function appendReviewComponents(out: string[], r: PluginReview): void {
  if (r.extension) appendExtensionReviewLines(out, r.extension);
  for (const s of r.skills) {
    out.push(`Skill ${s.name}: ${s.description} (${s.files} files)`);
  }
  for (const t of r.connectorTemplates) {
    out.push(`Connector template ${t.id}: ${t.plugin} / ${t.connector}`);
  }
  const agents = r.agentTemplates ?? [];
  for (const a of agents) {
    const tools = a.tools === undefined ? "the agent's tools" : a.tools.join(", ") || "no tools";
    out.push(
      `Agent template ${r.name}:${a.name}: ${a.description.split("\n")[0]} (model ${a.model}; tools: ${tools})`,
    );
  }
  for (const dep of r.dependencies) {
    out.push(
      `Dependency ${dep.name} ${dep.range}: ${dep.resolved !== null ? `resolves to ${dep.resolved}` : "not in the catalog yet (import it before installing this plugin in an organization)"}`,
    );
  }
  if (
    !r.extension &&
    r.skills.length === 0 &&
    r.connectorTemplates.length === 0 &&
    agents.length === 0
  ) {
    out.push("No components.");
  }
}

/**
 * The review as printed before the confirmation: every component the admin confirms. Every line
 * passes through {@link printable}: names, descriptions, paths and report details come from the
 * package.
 */
export function describeReview(r: PluginReview): string[] {
  const out = [
    `${r.name} ${r.version}${r.packageName !== null ? ` (${r.packageName})` : ""} by ${r.publisher}`,
    `  ${r.description}`,
    `  source: ${r.source.kind} ${r.source.ref}`,
  ];
  appendReviewHeader(out, r);
  appendReviewComponents(out, r);
  if (r.claudeManifestIgnored) {
    out.push("  ! .claude-plugin/plugin.json ignored: .capybara-plugin/plugin.json was read");
  }
  if (r.licenseText !== undefined) {
    out.push(`  license text: ${Buffer.byteLength(r.licenseText)} bytes (stored with the version)`);
  } else if (r.licenseTruncated) {
    out.push("  license text: too long or not UTF-8, not stored");
  }
  if (r.translation !== undefined) appendTranslationLines(out, r.translation);
  return out.map(printable);
}

async function prepareImportTarget(cli: CatalogCli, t: PluginsImportTarget) {
  const operator = { operator: true } as const;
  if (t.kind === "file") {
    return cli.imports.prepare(
      null,
      new Uint8Array(await readFile(t.path)),
      { kind: "file", ref: "upload" },
      operator,
    );
  }
  if (t.kind === "git") {
    return cli.catalog.importFromGit(
      null,
      {
        url: t.url,
        ...(t.ref !== undefined && { ref: t.ref }),
        ...(t.path !== undefined && { path: t.path }),
      },
      operator,
    );
  }
  return cli.imports.prepareNpm(
    null,
    { package: t.package, ...(t.version !== undefined && { version: t.version }) },
    operator,
  );
}

/**
 * `capybara plugins import <file.tgz | npm:<name>[@<ver>] | git:<url>[#<ref>][:<path>]>
 * [--yes]`: prepares the import (reads and checks the whole package or git
 * folder, stages it; git goes through the same network rules as the API, `marketplaces.*`), prints
 * the review (source, digest, provenance, extension permissions, skills, connector templates,
 * dependencies) and confirms it after an explicit full-access acknowledgement, or after
 * `--yes` or an interactive yes when no acknowledgement is required. This also installs and
 * enables the plugin's extension on the deployment (left disabled, and said why, while another
 * enabled extension provides one of its single-provider extension points). Acts as the
 * CLI operator (no account, like `capybara extensions install`). Exit code: 0 / 1 (failure, not
 * confirmed, or the extension deploy failed).
 */
export async function runPluginsImport(
  opts: { target: string; yes?: boolean },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: PluginsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCatalog(log, env, async (cli) => {
      const t = parsePluginsImportTarget(opts.target);
      const operator = { operator: true } as const;
      const prepared = await prepareImportTarget(cli, t);
      io.stdout.write(`${describeReview(prepared.review).join("\n")}\n`);
      const revision = prepared.review.extension?.revision;
      if (
        revision?.consent.kind === "review" &&
        revision.display.rows.some((row) => row.platformCredential)
      )
        throw new Error(
          "A super admin must confirm platform credentials separately in the web console.",
        );
      const fullAccessAcknowledgement =
        revision !== undefined && revision.acknowledge.length > 0
          ? { reviewHash: revision.hash, realms: revision.acknowledge }
          : undefined;
      let confirmed = opts.yes === true;
      if (fullAccessAcknowledgement !== undefined) {
        const phrase = `acknowledge ${fullAccessAcknowledgement.realms.join(" ")}`;
        io.stdout.write(`To acknowledge full access and import this plugin, type "${phrase}": `);
        confirmed = (await readLine(io.stdin))?.trim() === phrase;
      } else if (!confirmed) {
        const name = printable(`${prepared.review.name} ${prepared.review.version}`);
        io.stdout.write(`Import ${name}? [y/N] `);
        const answer = (await readLine(io.stdin))?.trim().toLowerCase();
        confirmed = answer === "y" || answer === "yes";
      }
      if (!confirmed) {
        io.stdout.write(
          "\nNot imported (the review is kept for 24 hours; nothing else changed).\n",
        );
        return 1;
      }
      const { item, deploy } = await cli.imports.confirm(
        null,
        prepared.stagingId,
        {
          reviewHash: prepared.review.reviewHash,
          ...(fullAccessAcknowledgement === undefined ? {} : { fullAccessAcknowledgement }),
        },
        operator,
      );
      io.stdout.write(`Imported ${item.name} ${item.latestVersion} into the catalog.\n`);
      // The orgs its scope turns it on in converge: the confirm's commit (or the extension's deploy)
      // owed the item's scope sync in the outbox, as the admin console's confirm does
      if (deploy === null) return 0;
      if (deploy.result === "enabled") {
        await cli.publishChanged(deploy.name);
        io.stdout.write(`Extension ${deploy.name} ${deploy.version} installed and enabled.\n`);
        return 0;
      }
      if (deploy.result === "installed" && deploy.singleProvider !== undefined) {
        // Another enabled extension provides the same single-provider extension point; a required
        // one cannot be disabled, so there is no switch to suggest
        await cli.publishChanged(deploy.name);
        const next =
          deploy.singleProvider.required === true
            ? ""
            : ` (capybara extensions disable ${deploy.singleProvider.enabled.name}, then capybara extensions enable ${deploy.name})`;
        io.stdout.write(
          `Extension ${deploy.name} ${deploy.version} installed but left disabled: ${deploy.message}${next}.\n`,
        );
        return 0;
      }
      const retryHint =
        deploy.code === "extension.admission_refused"
          ? ""
          : `; retry with: capybara extensions install ${opts.target}, then run: capybara extensions enable ${deploy.name} (a new install starts disabled)`;
      io.stderr.write(
        `capybara: plugins import: the plugin is in the catalog but its extension was not deployed (${deploy.code}: ${deploy.message})${retryHint}\n`,
      );
      return 1;
    });
  } catch (e) {
    io.stderr.write(`capybara: plugins import failed: ${errMsg(e)}\n`);
    return 1;
  }
}
