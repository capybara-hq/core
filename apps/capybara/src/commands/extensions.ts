import { readFile } from "node:fs/promises";
import {
  type AdminExtensionView,
  checkGrantRealms,
  createDb,
  type ExtensionCli,
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
  type InitReconcileResult,
  initProvisionerUrlProblem,
  isSensitivePermissionKey,
  type KernelConfig,
  KernelConfigSchema,
  type KernelLogger,
  kernelDb,
  loadConfig,
  openExtensionCli,
  type PendingExtension,
  prepareKernelDatabase,
  secretValues,
} from "@capybara-hq/kernel";
import { type PasswordInput, readLine } from "./admin-create.js";

/** Input and output streams of the extensions commands (replaceable in tests). */
export interface ExtensionsIo {
  stdin: PasswordInput;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

const defaultIo = (): ExtensionsIo => ({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Shared preparation: load the config, check the kernel schema, `open` the CLI's management context (imports and checks the
 * configured extensions without calling `setup`; connects only to PG, and to Redis only when publishing
 * `kernel.plugins.changed`, a failed connection only warns), run `fn`, then close. Shared with
 * `capybara plugins`.
 */
export async function withOpened<C extends { close(): Promise<void> }, T>(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  open: (config: KernelConfig) => Promise<C>,
  fn: (cli: C) => Promise<T>,
): Promise<T> {
  const config = await loadConfig(env);
  log.addSecrets(secretValues(KernelConfigSchema, config));
  log.setLevel(config.log.level);
  await prepareKernelDatabase(config.db);
  const cli = await open(config);
  try {
    return await fn(cli);
  } finally {
    await cli.close();
  }
}

const withCli = <T>(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  fn: (cli: ExtensionCli) => Promise<T>,
): Promise<T> => withOpened(log, env, (config) => openExtensionCli(config, log), fn);

/** 权限键加敏感标记（与组织启用页的敏感分组同一套规则，spec §5.4）。 */
const mark = (k: string): string => (isSensitivePermissionKey(k) ? `${k}  (sensitive)` : k);

/**
 * 依赖阻塞的说明：提供方都待批准时点名它们；没有任何提供方时（如声明了 `permissions.storage` 却没装
 * `object-store@1` 提供方）说明要先安装。
 */
function blockedByText(p: PendingExtension): string {
  return (p.blockedBy ?? [])
    .map((b) =>
      b.providers.length > 0
        ? `${b.extensionPoint} (provided only by ${b.providers.join(", ")})`
        : `${b.extensionPoint} (no provider is installed; add a plugin that provides it)`,
    )
    .join("; ");
}

/** The lines of an extension that is not admitted (its grant, a dependency or a conflict). */
function describePending(p: PendingExtension): string[] {
  if (p.reason === "conflict") {
    const with_ = (p.conflicts ?? [])
      .map((c) => `${c.extensionPoint} (also provided by ${c.providers.join(", ")})`)
      .join("; ");
    return [
      `${p.plugin} ${p.version}: not loaded: provides a single-provider extension point another extension provides: ${with_}; disable that one first`,
    ];
  }
  if (p.reason === "dependency") {
    const waiting = (p.blockedBy ?? []).some((b) => b.providers.length > 0);
    return [
      `${p.plugin} ${p.version}: not loaded: requires ${blockedByText(p)}${waiting ? ", awaiting approval" : ""}`,
    ];
  }
  return [`${p.plugin} ${p.version}: awaiting approval (${p.status}): ${p.detail ?? ""}`.trimEnd()];
}

/** CLI 读不到对象存储里的包（F-Q：CLI 不加载 object-store 插件）。 */
const OBJECT_STORE_HINT =
  "the package is kept in object storage, which the CLI cannot read; use the admin console";

/** 包读不到的说明（对象存储里的包换成可操作的提示）。 */
const unreadable = (v: AdminExtensionView): string =>
  v.error?.includes("object storage is not available") ? OBJECT_STORE_HINT : (v.error ?? "");

/** A single read of the existing schema. Do not start the management context or run migrations. */
export async function runExtensionsCheckRealms(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo,
): Promise<number> {
  try {
    const config = await loadConfig(env);
    log.addSecrets(secretValues(KernelConfigSchema, config));
    const db = createDb(config.db.url, 1, undefined, {
      connectTimeoutMs: config.db.connectTimeoutMs,
    });
    try {
      const findings = await checkGrantRealms(kernelDb(db));
      io.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
      return findings.length ? 2 : 0;
    } finally {
      await db.destroy();
    }
  } catch {
    io.stderr.write(
      "capybara: cannot check grant realms. Check database access and apply the upgrade migrations first.\n",
    );
    return 1;
  }
}

/**
 * `capybara extensions review`: lists every extension whose revision is not admitted by its own
 * grant. A config-declared extension is admitted as a replica decides it at start (its grant comes
 * from `capybara bootstrap approve`); an install record's revision is printed with its permission
 * review and the exact `capybara extensions approve <name> --review-hash <hash>` command. Exit code
 * 0 on success, 1 on failure.
 */
export async function runExtensionsReview(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      const { decisions } = await cli.declaredAdmission();
      const pending = decisions.flatMap((d) => (d.action === "pending" ? [d.pending] : []));
      const out: string[] = [];
      for (const p of pending) out.push(...describePending(p));
      // install records: each revision without a serving grant, with its permission review as the
      // operator approves it (plan task 1.4a); bootstrap pins are reviewed by `capybara bootstrap
      // review` (its offline host profile), not here
      for (const entry of (await cli.permissions.inventory()).entries) {
        if (entry.source === "bootstrap") continue;
        if (entry.decision.wouldServe && entry.status !== "scope_exceeds_grant") continue;
        try {
          const review = await cli.permissions.review(entry.plugin, { operator: true });
          out.push(
            ...describeReview(review),
            `  Approve: ${approveCommand(entry.plugin, review)}`,
            "",
          );
        } catch (e) {
          out.push(`${entry.plugin} ${entry.revision.version}: cannot review: ${errMsg(e)}`);
        }
      }
      if (out.length === 0) out.push("No extensions await permission approval.");
      else if (pending.some((p) => p.reason === "grant"))
        out.push(
          "Approve a configured extension with: capybara bootstrap review, then capybara bootstrap approve --review-hash <hash>",
        );
      // 部署配置问题（C10）：不合法的插件内核不加载（待配置），配好后不重启即加载
      const configLines: string[] = [];
      for (const p of cli.inspected) {
        const issues = cli.configIssues.get(p.manifest.name);
        if (!issues) continue;
        configLines.push(
          `${p.manifest.name} ${p.manifest.version}: not loaded until its deployment config is fixed:`,
          ...issues.map((i) => `  ! ${i.path || "<root>"}: ${i.message}`),
        );
      }
      if (configLines.length > 0) {
        out.push(
          "",
          ...configLines,
          "Set it in the admin console (Plugins → config) or the startup config; running replicas load it without a restart.",
        );
      }
      if (cli.config.extensionPermissions.autoApprove) {
        out.push(
          "Note: extensionPermissions.autoApprove is on; the kernel grants extension revisions automatically.",
        );
      }
      io.stdout.write(`${out.join("\n")}\n`);
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: extensions review failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/**
 * `capybara extensions approve <name> --review-hash <hash> [--acknowledge-full-access <realms>]`:
 * prints the permission review of the install's current revision as the operator approves it and,
 * after a terminal confirmation (`--yes` skips it), records an `operator_cli` revision grant for
 * exactly that review (full access needs each realm acknowledged), audited without an actor, then
 * publishes `kernel.plugins.changed`: running replicas load it without a restart (if publishing
 * fails, the next periodic pass does it). `--review-hash` is required: the hash `extensions review`
 * and this command print. A config-declared extension is approved with `capybara bootstrap
 * approve`. Exit code: 0 success / 1 failure, not confirmed, a stale or blocked review.
 */
export async function runExtensionsApprove(
  opts: {
    name: string;
    yes: boolean;
    reviewHash?: string;
    acknowledgeFullAccess?: ("server" | "browser" | "device")[];
  },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  const fail = (msg: string) => {
    io.stderr.write(`capybara: extensions approve failed: ${msg}\n`);
    return 1;
  };
  try {
    return await withCli(log, env, async (cli) => {
      const target = cli.inspected.find((p) => p.manifest.name === opts.name);
      if (target) {
        return fail(
          `${target.manifest.name} is declared in the startup config: its revision grant comes from the bootstrap review (capybara bootstrap review, then capybara bootstrap approve --review-hash <hash>)`,
        );
      }
      const install = (await cli.installs.list()).find((r) => r.name === opts.name);
      if (!install) {
        const known = [
          ...cli.inspected.map((p) => p.manifest.name),
          ...(await cli.installs.list()).map((r) => r.name),
        ];
        return fail(
          `plugin "${opts.name}" is neither configured nor installed (${known.join(", ") || "none"})`,
        );
      }
      return approveInstall(cli, opts, install, io, log, fail);
    });
  } catch (e) {
    return fail(errMsg(e));
  }
}

/**
 * One `extensions list` line: name, version, source, desired state, deployment status. SOURCE:
 * config / install / bootstrap (an install record the bootstrap step created); DESIRED: enabled /
 * disabled, `required` for a required bootstrap plugin (always enabled, cannot be disabled or
 * uninstalled), `always` for a config-declared extension. An unreadable package shows `unknown` with the reason.
 */
function listLine(v: AdminExtensionView): string {
  const source = v.installSource === "bootstrap" ? "bootstrap" : v.source;
  const desired = v.required ? "required" : v.desired ? v.desired.state : "always";
  const status = v.error !== undefined ? `unknown (${unreadable(v)})` : v.status;
  return [v.name, v.version, source, desired, status].join("\t");
}

/** `capybara extensions list`: every extension of the deployment (config-declared, install records) and its status. Exit code 0 / 1. */
export async function runExtensionsList(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      const views = await cli.admin.list();
      io.stdout.write(
        `${["NAME", "VERSION", "SOURCE", "DESIRED", "STATUS"].join("\t")}\n${views.map(listLine).join("\n")}${views.length > 0 ? "\n" : ""}`,
      );
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: extensions list failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/** `install` 的目标：`npm:<包名>[@<版本>]` 或本地 tgz 文件。 */
export function parseInstallTarget(
  target: string,
): { kind: "npm"; package: string; version?: string } | { kind: "file"; path: string } {
  if (!target.startsWith("npm:")) return { kind: "file", path: target };
  const spec = target.slice(4);
  const at = spec.lastIndexOf("@");
  if (at > 0) return { kind: "npm", package: spec.slice(0, at), version: spec.slice(at + 1) };
  return { kind: "npm", package: spec };
}

/**
 * 写操作已生效后的视图说明：包读不到（如存在 CLI 读不到的对象存储里）时状态未知，给出可操作的提示。
 */
const statusText = (v: AdminExtensionView): string =>
  v.error !== undefined ? `status unknown: ${unreadable(v)}` : `status: ${v.status}`;

/**
 * `capybara extensions install <file.tgz | npm:<name>[@<ver>]> [--yes]`: validates and stores the package
 * (always in PG, F-Q), shows the review first (permission changes against the approved revision and
 * migration warnings), and after a terminal confirmation (`--yes` skips it) installs it or changes the
 * version (desired state unchanged: a new install is disabled), audits `extension.installed`, then
 * publishes `kernel.plugins.changed`. Without confirmation only the package is stored, not installed.
 * New permissions need `capybara extensions approve <name>`, a new install needs
 * `capybara extensions enable <name>`.
 * Exit code: 0 / 1 (failure or not confirmed).
 */
export async function runExtensionsInstall(
  opts: { target: string; yes?: boolean },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      const t = parseInstallTarget(opts.target);
      const bytes = t.kind === "file" ? new Uint8Array(await readFile(t.path)) : undefined;
      const review = bytes
        ? await cli.installs.ingestFile(null, bytes, { store: "pg" })
        : await cli.installs.ingestNpm(
            null,
            t.kind === "npm"
              ? { package: t.package, ...(t.version !== undefined && { version: t.version }) }
              : { package: "" },
            { store: "pg" },
          );
      if (bytes) cli.remember(review.sha256, bytes);
      const pre = [`${review.name} ${review.version} (package ${review.sha256.slice(0, 16)})`];
      if (review.added.length > 0 || review.removed.length > 0) {
        pre.push(
          "Permissions changed since the approved revision (all are new when nothing was approved):",
          ...review.added.map((k) => `  + ${mark(k)}`),
          ...review.removed.map((k) => `  - ${k}`),
        );
      } else {
        pre.push("No permission changes since the approved revision.");
      }
      if (review.warnings.length > 0) {
        pre.push(
          "Warning (sensitive): review these migration statements; plugin migrations should only expand, because old and new versions run side by side during an upgrade:",
          ...review.warnings.map((w) => `  ! [${w.kind}] ${w.file}:${w.line}  ${w.statement}`),
        );
      }
      io.stdout.write(`${pre.join("\n")}\n`);
      if (!opts.yes) {
        io.stdout.write(`Install ${review.name} ${review.version}? [y/N] `);
        const answer = (await readLine(io.stdin))?.trim().toLowerCase();
        if (answer !== "y" && answer !== "yes") {
          io.stdout.write("\nNot installed (the package is stored; nothing else changed).\n");
          return 1;
        }
      }
      const view = await cli.ops.install(review.name, review.sha256, null);
      const lines = [
        `Installed ${review.name} ${review.version} (package ${review.sha256.slice(0, 16)}; deployment state: ${view.desired?.state ?? "?"}; ${statusText(view)}).`,
      ];
      if (view.status === "pending_approval") {
        lines.push(`Approve with: capybara extensions approve ${review.name}`);
      }
      if (view.leftDisabled !== undefined) {
        // The new version newly provides a single-provider point another extension holds
        lines.push(`Left disabled: ${view.leftDisabled.message}.`);
      } else if (view.desired?.state === "disabled") {
        lines.push(`Enable with: capybara extensions enable ${review.name}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: extensions install failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/**
 * `capybara extensions enable | disable | uninstall <name>`：改期望状态（卸载须先停用，数据保留），审计，
 * 发布 `kernel.plugins.changed`。退出码：0 / 1。
 */
export async function runExtensionsState(
  opts: { name: string; action: "enable" | "disable" | "uninstall" },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      if (opts.action === "uninstall") {
        await cli.ops.uninstall(opts.name, null);
        io.stdout.write(
          `Uninstalled ${opts.name}. Its data (database schema, secrets, organization settings) is kept.\n`,
        );
        return 0;
      }
      const view =
        opts.action === "enable"
          ? await cli.ops.enable(opts.name, null)
          : await cli.ops.disable(opts.name, null);
      io.stdout.write(
        `${opts.action === "enable" ? "Enabled" : "Disabled"} ${opts.name} ${view.version} (${statusText(view)}).\n`,
      );
      if (opts.action === "enable" && view.status === "pending_approval") {
        io.stdout.write(`It loads after approval: capybara extensions approve ${opts.name}\n`);
      }
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: extensions ${opts.action} failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/**
 * `capybara extensions approve <name>` for an install record (plan task 1.4a): prints the
 * permission review of the installed revision as the operator approves it and, after the
 * confirmation (`--yes` skips it), records an `operator_cli` revision grant for exactly the review
 * `--review-hash` names (required), full access with each realm acknowledged
 * (`--acknowledge-full-access`). A review that cannot be read or is blocked records nothing.
 */
async function approveInstall(
  cli: ExtensionCli,
  opts: {
    name: string;
    yes: boolean;
    reviewHash?: string;
    acknowledgeFullAccess?: ("server" | "browser" | "device")[];
  },
  install: { name: string; version: string; sha256: string },
  io: ExtensionsIo,
  log: KernelLogger,
  fail: (msg: string) => number,
): Promise<number> {
  const { name, version } = install;
  let review: Awaited<ReturnType<ExtensionCli["permissions"]["review"]>>;
  try {
    review = await cli.permissions.review(name, { operator: true });
  } catch (e) {
    const why = errMsg(e).includes("object storage is not available")
      ? OBJECT_STORE_HINT
      : errMsg(e);
    return fail(`cannot review ${name} ${version}: ${why}`);
  }
  io.stdout.write(`${describeReview(review).join("\n")}\n`);
  if (opts.reviewHash === undefined) {
    return fail(
      review.review.consent.kind === "granted"
        ? `${name} ${version} is already granted; nothing to approve`
        : `--review-hash is required: approve exactly the review printed above with ${approveCommand(name, review)}`,
    );
  }
  if (review.review.blocked !== undefined) {
    return fail(`this review cannot be approved: ${review.review.blocked}`);
  }
  if (
    review.review.consent.kind === "review" &&
    review.review.display.rows.some((row) => row.platformCredential)
  )
    return fail(
      "A super admin must confirm platform credentials or private endpoints separately in the web console.",
    );
  const needed = review.review.acknowledge;
  const given = [...new Set(opts.acknowledgeFullAccess ?? [])].sort();
  if (needed.join() !== given.join()) {
    return fail(
      needed.length > 0
        ? `this review needs full access acknowledged for ${needed.join(", ")}: ${approveCommand(name, review)}`
        : "this review needs no full-access acknowledgement; drop --acknowledge-full-access",
    );
  }
  if (!opts.yes) {
    io.stdout.write(`Approve these permissions for ${name}? [y/N] `);
    const answer = (await readLine(io.stdin))?.trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.stdout.write("\nNot approved.\n");
      return 1;
    }
  }
  const grant = await cli.permissions.approveAsOperator(name, {
    revision: review.revision,
    reviewHash: opts.reviewHash,
    ...(needed.length > 0 && {
      fullAccessAcknowledgement: { reviewHash: opts.reviewHash, realms: needed },
    }),
  });
  if (grant.status === "skipped") return fail(`no revision grant recorded: ${grant.reason}`);
  log.info("plugin revision granted", { plugin: name, version, grant: grant.status });
  const sent = await cli.publishChanged(name);
  io.stdout.write(
    `Approved ${name} ${version} (revision grant: ${grant.status}). ${sent ? "Running replicas load it without a restart." : "Running replicas pick it up on their next periodic reconcile (could not notify them now)."}\n`,
  );
  return 0;
}

/** The lines of a revision review as the CLI prints it. */
function describeReview(
  review: Awaited<ReturnType<ExtensionCli["permissions"]["review"]>>,
): string[] {
  const { display, consent, acknowledge, hash } = review.review;
  const silent = display.rows.filter((row) => row.family === "permissions.tools.silent");
  const other = display.rows.filter((row) => row.family !== "permissions.tools.silent");
  const rows = other.map(
    (row) => `  ${CHANGE_MARK[row.change] ?? " "} ${row.key} [${row.risk ?? "unknown"}]: ${row.en}`,
  );
  if (silent.length > 0) {
    const afterTools = other.findLastIndex((row) => row.family === "permissions.tools") + 1;
    rows.splice(
      afterTools,
      0,
      "Runs without asking",
      ...silent.map((row) => {
        const name = row.key.slice(row.key.indexOf(":") + 1);
        return `  ${CHANGE_MARK[row.change] ?? " "} ${name} [${row.risk}]: ${row.en} ${row.reason ?? ""}`.trimEnd();
      }),
    );
  }
  const lines = [
    `${review.plugin} ${review.revision.version} (sha512 ${review.revision.sha512.slice(0, 16)}…), publisher evidence: ${display.publisher.evidence}`,
    consent.kind === "review"
      ? `Needs a review: ${consent.reason}`
      : consent.kind === "continuity"
        ? "Continues the approved grant (same verified publisher, nothing new)"
        : `Already granted (generation ${consent.generation})`,
    ...display.rows
      .filter((row) => row.platformCredential)
      .flatMap((row) => [`  ! ${row.en}`, `  ! ${row.zh}`]),
    ...rows,
    ...display.removed.map((key) => `  - ${key}`),
    ...display.missingPurposes.map((key) => `  ? ${key} (no purpose)`),
    ...review.privateEndpoints.declared.map(
      (e) =>
        `Private endpoint alias ${e.alias}: ${e.origin ?? `not configured for ${review.plugin} (net.privateEndpoints.${e.alias})`}`,
    ),
    ...review.privateEndpoints.undeclared.map(
      (e) =>
        `UNDECLARED private endpoint alias ${e.alias} (${e.origin}) lists ${review.plugin}, which does not declare it: it is refused from the enforcing release. Rename it to an alias the plugin declares.`,
    ),
  ];
  if (review.review.blocked !== undefined) {
    lines.push(
      `No revision grant can be recorded (${review.review.blocked}); this review cannot be approved.`,
    );
  }
  for (const realm of acknowledge) {
    lines.push(
      `FULL ACCESS (${realm}): ${(display.execution.realms[realm] ?? []).join(", ")}. Org scope cannot confine it.`,
    );
  }
  lines.push(`Review hash: ${hash}`);
  return lines;
}

const CHANGE_MARK: Record<string, string> = {
  added: "+",
  broadened: "+",
  regranted: "+",
  purpose_changed: "~",
  retained: " ",
};

/** The exact approve command for a review. */
function approveCommand(
  name: string,
  review: Awaited<ReturnType<ExtensionCli["permissions"]["review"]>>,
): string {
  const ack = review.review.acknowledge;
  return `capybara extensions approve ${name} --review-hash ${review.review.hash}${ack.length > 0 ? ` --acknowledge-full-access ${ack.join(",")}` : ""}`;
}

/**
 * `capybara extensions db-login rotate <name>` (split database mode): rotation step 1, sealing a new
 * password as the pending revision and owing the reconcile, which the worker runs (it applies the
 * pending verifier and promotes it). Never prints a password. Refused while a pending password
 * exists. Exit code 0 on success, 1 on failure.
 */
export async function runExtensionsDbLoginRotate(
  opts: { name: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      const { revision } = await cli.dbLogins.rotate(opts.name);
      io.stdout.write(
        `Sealed revision ${revision} of the database login of ${opts.name}; the worker applies and promotes it.\n`,
      );
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: extensions db-login rotate failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/** One line of init's reconcile pass (never a password). */
function reconcileLine(result: InitReconcileResult): string {
  const required = result.required ? " (required bootstrap extension)" : "";
  if (result.outcome === "failed") return `${result.name}: failed: ${result.code}${required}\n`;
  if (result.outcome === "error") {
    return `${result.name}: not reconciled after ${result.attempts} attempts (the worker retries)${required}: ${result.message}\n`;
  }
  return `${result.name}: ${result.outcome}\n`;
}

/** Why a result leaves its login not ready (`failed: <code>` or the transient error). */
const notReadyCause = (result: InitReconcileResult): string =>
  result.outcome === "failed"
    ? `failed: ${result.code}`
    : result.outcome === "error"
      ? `not reconciled: ${result.message}`
      : result.outcome;

/**
 * `capybara extensions db-login reconcile`, init's last database step in split mode: reconciles every
 * login desired `active` through `db.provisionerUrl` (required), one extension at a time, retrying
 * transient failures a few times; one extension's failure never stops the others. Prints a line per
 * extension. Exit code 1 only when a required bootstrap extension's login is not ready (the kernel
 * must not serve without it); any other login that is not ready is a warning naming the extension
 * and its cause, and the command exits 0: the start gate keeps that extension off and its admin page
 * shows the cause with a retry (ruling R31: one broken optional extension never blocks `up`).
 * Single mode: nothing to do, exit 0.
 */
export async function runExtensionsDbLoginReconcile(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: Pick<ExtensionsIo, "stdout" | "stderr"> = defaultIo(),
): Promise<number> {
  try {
    return await withOpened(
      log,
      env,
      (config) => {
        const problem = initProvisionerUrlProblem(config.db);
        if (problem !== undefined) throw new Error(problem);
        return openExtensionCli(config, log, {
          ...(config.db.mode === "split" && { modules: [ExtensionDbLoginReconcileModule] }),
        });
      },
      async (cli) => {
        if (cli.config.db.mode !== "split") {
          io.stdout.write("Single database mode: there are no extension logins to reconcile.\n");
          return 0;
        }
        const results = await cli.app
          .get(ExtensionDbLoginReconciler)
          .reconcileAllActive({ onResult: (result) => io.stdout.write(reconcileLine(result)) });
        const unready = results.filter(
          (r) => r.outcome === "failed" || r.outcome === "error" || r.outcome === "settling",
        );
        const required = unready.filter((r) => r.required);
        for (const r of unready.filter((r) => !r.required)) {
          io.stderr.write(
            `capybara: warning: the database login of extension ${r.name} is not ready (${notReadyCause(r)}); it stays off until its login is ready (retry on its admin extension page)\n`,
          );
        }
        if (required.length > 0) {
          io.stderr.write(
            `capybara: the database login of required bootstrap extension ${required.map((r) => `${r.name} (${notReadyCause(r)})`).join(", ")} is not ready; the kernel does not serve without it\n`,
          );
          return 1;
        }
        io.stdout.write(
          unready.length === 0
            ? `Every active extension login is ready (${results.length}).\n`
            : `${results.length - unready.length} of ${results.length} active extension logins are ready; the others stay off (warnings above).\n`,
        );
        return 0;
      },
    );
  } catch (e) {
    io.stderr.write(`capybara: extensions db-login reconcile failed: ${errMsg(e)}\n`);
    return 1;
  }
}
