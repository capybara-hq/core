import { readFile } from "node:fs/promises";
import {
  type AdminExtensionView,
  blockingKeys,
  diffPermissions,
  type ExtensionCli,
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
  type InitReconcileResult,
  initProvisionerUrlProblem,
  isSensitivePermissionKey,
  type KernelConfig,
  KernelConfigSchema,
  type KernelLogger,
  loadConfig,
  openExtensionCli,
  type PendingExtension,
  type PermissionSet,
  permissionKeys,
  permissionPurposes,
  planApprovals,
  prepareKernelDatabase,
  RAW_EGRESS_PERMISSION_KEY,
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

/** The approved snapshots the config-declared extensions are checked against. */
async function declaredSnapshots(cli: ExtensionCli) {
  return cli.approvals.all();
}

/** 权限键加敏感标记（与组织启用页的敏感分组同一套规则，spec §5.4）。 */
const mark = (k: string): string => (isSensitivePermissionKey(k) ? `${k}  (sensitive)` : k);

/** {@link mark} plus the declared purpose (English) of raw egress, a full-access declaration. */
const markIn = (set: PermissionSet | undefined) => {
  const purpose = set ? permissionPurposes(set).get(RAW_EGRESS_PERMISSION_KEY) : undefined;
  return (k: string): string =>
    k === RAW_EGRESS_PERMISSION_KEY && purpose ? `${mark(k)}: ${purpose.en}` : mark(k);
};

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

/** 一个待批准插件的说明行（含新增 / 减少的权限项）。 */
function describePending(p: PendingExtension, set?: PermissionSet): string[] {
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
  const head =
    p.reason === "new"
      ? `${p.plugin} ${p.version}: awaiting approval (new extension)`
      : `${p.plugin} ${p.version}: awaiting approval (permissions added since the approved snapshot)`;
  const marked = markIn(set);
  return [head, ...p.added.map((k) => `  + ${marked(k)}`), ...p.removed.map((k) => `  - ${k}`)];
}

/** 安装记录（包读不到的除外）是否待批准：没有快照，或比快照多出需要批准的项（F-N：与期望状态无关）。 */
const installPending = (v: AdminExtensionView): boolean =>
  v.error === undefined && (v.snapshot === null || blockingKeys(v.added).length > 0);

/** CLI 读不到对象存储里的包（F-Q：CLI 不加载 object-store 插件）。 */
const OBJECT_STORE_HINT =
  "the package is kept in object storage, which the CLI cannot read; use the admin console";

/** 包读不到的说明（对象存储里的包换成可操作的提示）。 */
const unreadable = (v: AdminExtensionView): string =>
  v.error?.includes("object storage is not available") ? OBJECT_STORE_HINT : (v.error ?? "");

/**
 * `capybara extensions review`：列出待批准的插件（配置声明的按内核启动时的判断，安装记录按包的权限与快照）
 * 及其新增 / 减少的权限项。退出码：0 成功 / 1 失败。
 */
export async function runExtensionsReview(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ExtensionsIo = defaultIo(),
): Promise<number> {
  try {
    return await withCli(log, env, async (cli) => {
      const snapshots = await declaredSnapshots(cli);
      const sets = new Map(cli.inspected.map((p) => [p.manifest.name, p.permissions]));
      const pending = planApprovals(
        cli.inspected.map((p) => p.manifest),
        sets,
        snapshots,
      ).flatMap((d) => (d.action === "pending" ? [d.pending] : []));
      const out: string[] = [];
      for (const p of pending) out.push(...describePending(p, sets.get(p.plugin)));
      // install records: each revision without a serving grant (or still pending the legacy
      // approval) with its permission review as the operator approves it (plan task 1.4a)
      const legacyPending = new Set(
        (await cli.admin.list())
          .filter((v) => v.source === "install" && v.error === undefined && installPending(v))
          .map((v) => v.name),
      );
      // a scope wider than the grant needs a new review too; bootstrap pins are reviewed by
      // `capybara bootstrap review` (its offline host profile), not here
      const serving = new Set(["granted", "partially_revoked"]);
      for (const entry of (await cli.permissions.inventory()).entries) {
        if (entry.source === "bootstrap") continue;
        if (serving.has(entry.status) && !legacyPending.has(entry.plugin)) continue;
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
      else if (pending.length > 0)
        out.push("Approve a configured extension with: capybara extensions approve <name>");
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
          "Note: extensionPermissions.autoApprove is on; the kernel approves extension permissions automatically.",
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
 * `capybara extensions approve <name>`: shows the extension's full current permissions (additions marked
 * `+`, removals `-`); after a terminal confirmation (`--yes` skips it) writes the snapshot (source cli),
 * audits `extension.permissions_approved` (no actor), then publishes `kernel.plugins.changed`: running
 * replicas load it without a restart (if publishing fails, the next periodic pass does it).
 * Covers config-declared extensions and install records.
 * Exit code: 0 success or nothing to approve / 1 failure, not confirmed, or approved itself but
 * blocked by a dependency pending approval (prints the blocking providers).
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
      const snapshots = await declaredSnapshots(cli);
      const target = cli.inspected.find((p) => p.manifest.name === opts.name);
      let name: string;
      let version: string;
      let permissions: Parameters<typeof permissionKeys>[0];
      const sha256: string | null = null;
      if (target) {
        if (opts.reviewHash !== undefined || opts.acknowledgeFullAccess !== undefined) {
          return fail(
            `${target.manifest.name} is declared in the startup config: its revision grant comes from capybara bootstrap approve, so --review-hash and --acknowledge-full-access do not apply`,
          );
        }
        ({ name, version } = target.manifest);
        permissions = target.permissions;
      } else {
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
        return approveInstall(cli, opts, install, snapshots, io, log, fail);
      }
      const snap = snapshots.get(name);
      const { added, removed } = diffPermissions(snap?.permissions, permissions);
      // 只多出视图（ui.view:*）不需要批准：内核加载时自动补进快照
      if (snap && blockingKeys(added).length === 0) {
        if (target) {
          // 自身已批准但被依赖阻塞：点名阻塞它的提供方，退出码 1（批准它本身无济于事）
          const decision = planApprovals(
            cli.inspected.map((p) => p.manifest),
            new Map(cli.inspected.map((p) => [p.manifest.name, p.permissions])),
            snapshots,
          ).find((d) => d.plugin === name);
          if (decision?.action === "pending" && decision.pending.reason === "dependency") {
            return fail(
              `${name} ${version} is already approved but is not loaded because it requires ${blockedByText(decision.pending)}; approve or install those providers instead`,
            );
          }
        }
        io.stdout.write(
          `${name} ${version} has no new permissions to approve (the kernel loads it and updates the snapshot when permissions shrink or only ui views are added).\n`,
        );
        return 0;
      }
      const isNew = new Set(added);
      const keys = permissionKeys(permissions);
      const marked = markIn(permissions);
      const lines = [
        `${name} ${version} ${snap ? `(approved: ${snap.version})` : "(not approved yet)"} requests:`,
        ...keys.map((k) => `  ${isNew.has(k) ? "+" : " "} ${marked(k)}`),
        ...removed.map((k) => `  - ${k}`),
      ];
      if (keys.length === 0) lines.push("  (no permissions)");
      io.stdout.write(`${lines.join("\n")}\n`);
      if (!opts.yes) {
        io.stdout.write(`Approve these permissions for ${name}? [y/N] `);
        const answer = (await readLine(io.stdin))?.trim().toLowerCase();
        if (answer !== "y" && answer !== "yes") {
          io.stdout.write("\nNot approved.\n");
          return 1;
        }
      }
      await cli.approvals.approve(name, version, permissions, {
        source: "cli",
        audit: { added, removed, ...(sha256 !== null && { sha256 }) },
      });
      log.info("plugin permissions approved", { plugin: name, version, added, removed });
      const sent = await cli.publishChanged(name);
      io.stdout.write(
        `Approved ${name} ${version}. ${sent ? "Running replicas load it without a restart." : "Running replicas pick it up on their next periodic reconcile (could not notify them now)."}\n`,
      );
      return 0;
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
 * (always in PG, F-Q), shows the review first (permission changes against the approved snapshot and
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
          "Permissions changed since the approved snapshot (all are new when nothing was approved):",
          ...review.added.map((k) => `  + ${mark(k)}`),
          ...review.removed.map((k) => `  - ${k}`),
        );
      } else {
        pre.push("No permission changes since the approved snapshot.");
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
 * `capybara extensions approve <name>` for an install record (plan task 1.4a). It prints the
 * permission review of the installed revision as the operator approves it and, after the
 * confirmation (`--yes` skips it), writes the legacy snapshot, which governs admission until the
 * enforcing cutover (1.5a), as before. With `--review-hash` (the hash printed here and by
 * `extensions review`) it also records an `operator_cli` revision grant for exactly that review,
 * full access with each realm acknowledged (`--acknowledge-full-access`). A review that cannot be
 * read (digest not recorded yet, package unreadable) still allows the legacy approval.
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
  snapshots: Awaited<ReturnType<typeof declaredSnapshots>>,
  io: ExtensionsIo,
  log: KernelLogger,
  fail: (msg: string) => number,
): Promise<number> {
  const { name, version, sha256 } = install;
  let permissions: Parameters<typeof permissionKeys>[0];
  try {
    permissions = await cli.packageSet(sha256);
  } catch (e) {
    return fail(
      `cannot read the package of ${name} ${version}: ${errMsg(e).includes("object storage is not available") ? OBJECT_STORE_HINT : errMsg(e)}`,
    );
  }
  let review: Awaited<ReturnType<ExtensionCli["permissions"]["review"]>> | undefined;
  let unavailable: string | undefined;
  try {
    review = await cli.permissions.review(name, { operator: true });
  } catch (e) {
    unavailable = errMsg(e);
  }
  const snap = snapshots.get(name);
  const { added, removed } = diffPermissions(snap?.permissions, permissions);
  const legacyPending = !snap || blockingKeys(added).length > 0;
  if (review) io.stdout.write(`${describeReview(review).join("\n")}\n`);
  else {
    const isNew = new Set(added);
    const marked = markIn(permissions);
    io.stdout.write(
      `${[
        `${name} ${version} ${snap ? `(approved: ${snap.version})` : "(not approved yet)"} requests:`,
        ...permissionKeys(permissions).map((k) => `  ${isNew.has(k) ? "+" : " "} ${marked(k)}`),
        ...removed.map((k) => `  - ${k}`),
        `The permission review is not available (${unavailable}); approving writes the legacy approval only.`,
      ].join("\n")}\n`,
    );
  }
  // a revision grant only for exactly the review the operator names
  let needed: ("server" | "browser" | "device")[] = [];
  if (opts.reviewHash !== undefined) {
    if (!review) return fail(`cannot record a revision grant: ${unavailable}`);
    needed = review.review.acknowledge;
    const given = [...new Set(opts.acknowledgeFullAccess ?? [])].sort();
    if (needed.join() !== given.join()) {
      return fail(
        needed.length > 0
          ? `this review needs full access acknowledged for ${needed.join(", ")}: ${approveCommand(name, review)}`
          : "this review needs no full-access acknowledgement; drop --acknowledge-full-access",
      );
    }
  } else if (opts.acknowledgeFullAccess !== undefined) {
    return fail("--acknowledge-full-access needs --review-hash");
  }
  if (opts.reviewHash === undefined && !legacyPending) {
    io.stdout.write(
      `${name} ${version} has no new permissions to approve.${review ? ` To record its revision grant: ${approveCommand(name, review)}` : ""}\n`,
    );
    return 0;
  }
  if (!opts.yes) {
    io.stdout.write(`Approve these permissions for ${name}? [y/N] `);
    const answer = (await readLine(io.stdin))?.trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.stdout.write("\nNot approved.\n");
      return 1;
    }
  }
  const writeLegacy = () =>
    cli.approvals.approve(name, version, permissions, {
      source: "cli",
      audit: { added, removed, sha256 },
    });
  let grantNote: string;
  if (opts.reviewHash !== undefined && review) {
    // the operator grant and the legacy snapshot in one transaction
    const grant = await cli.permissions.approveAsOperator(
      name,
      {
        revision: review.revision,
        reviewHash: opts.reviewHash,
        ...(needed.length > 0 && {
          fullAccessAcknowledgement: { reviewHash: opts.reviewHash, realms: needed },
        }),
      },
      legacyPending ? writeLegacy : undefined,
    );
    grantNote = `revision grant: ${grant.status === "skipped" ? `not recorded, ${grant.reason}` : grant.status}`;
  } else {
    if (legacyPending) await writeLegacy();
    grantNote = review
      ? `no revision grant recorded; to record one: ${approveCommand(name, review)}`
      : "no revision grant recorded";
  }
  log.info("plugin permissions approved", { plugin: name, version, added, removed });
  const sent = await cli.publishChanged(name);
  io.stdout.write(
    `Approved ${name} ${version} (${grantNote}). ${sent ? "Running replicas load it without a restart." : "Running replicas pick it up on their next periodic reconcile (could not notify them now)."}\n`,
  );
  return 0;
}

/** The lines of a revision review as the CLI prints it. */
function describeReview(
  review: Awaited<ReturnType<ExtensionCli["permissions"]["review"]>>,
): string[] {
  const { display, consent, acknowledge, hash } = review.review;
  const lines = [
    `${review.plugin} ${review.revision.version} (sha512 ${review.revision.sha512.slice(0, 16)}…), publisher evidence: ${display.publisher.evidence}`,
    consent.kind === "review"
      ? `Needs a review: ${consent.reason}`
      : consent.kind === "continuity"
        ? "Continues the approved grant (same verified publisher, nothing new)"
        : `Already granted (generation ${consent.generation})`,
    ...display.rows.map(
      (row) =>
        `  ${CHANGE_MARK[row.change] ?? " "} ${row.key} [${row.risk ?? "unknown"}]: ${row.en}`,
    ),
    ...display.removed.map((key) => `  - ${key}`),
    ...display.missingPurposes.map((key) => `  ? ${key} (no purpose)`),
    ...review.privateEndpoints.declared.map(
      (e) =>
        `Private endpoint alias ${e.alias}: ${e.origin ?? `not configured for ${review.plugin} (net.privateEndpoints.${e.alias})`}`,
    ),
    ...review.privateEndpoints.undeclared.map(
      (e) =>
        `UNDECLARED private endpoint alias ${e.alias} (${e.origin}) lists ${review.plugin}, which does not declare it: admitted in shadow mode only, refused from the enforcing release. Rename it to an alias the plugin declares.`,
    ),
  ];
  if (review.review.blocked !== undefined) {
    lines.push(
      `No revision grant can be recorded (${review.review.blocked}); approving writes the legacy approval only.`,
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
