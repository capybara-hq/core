import { parseArgs } from "node:util";

/** 进程可运行的角色。 */
export const ROLES = ["api", "worker", "gateway"] as const;
export type Role = (typeof ROLES)[number];

/** 解析后的命令行。 */
export type Command =
  | { command: "start"; roles?: Role[]; activatePermissionConfig?: string }
  | { command: "migrate" }
  | { command: "bootstrap"; dir?: string; manifest?: string; extraManifest?: string }
  | {
      command: "bootstrap-review";
      dir?: string;
      manifest?: string;
      extraManifest?: string;
      /** Print only the batch hash and the `bootstrap.approvedReviews` entry. */
      printReview: boolean;
    }
  | {
      command: "bootstrap-approve";
      dir?: string;
      manifest?: string;
      extraManifest?: string;
      /** The reviewed batch hash; absent: the `bootstrap.approvedReviews` preseed. */
      reviewHash?: string;
      /** Also restore the revoked keys of these entries' grants (needs --review-hash). */
      restore?: string[];
    }
  | {
      command: "admin-create";
      login: string;
      displayName: string;
      email?: string;
      /** Skip (exit 0) when an active super admin already exists. */
      ifNone: boolean;
      /** Read the password from this file instead of stdin. */
      passwordFile?: string;
    }
  | { command: "admin-grant"; login: string; grant: boolean }
  | { command: "extensions-check-realms" }
  | { command: "extensions-review" }
  | {
      command: "extensions-approve";
      name: string;
      yes: boolean;
      /** The review hash `extensions review` printed (an install's revision review). */
      reviewHash?: string;
      /** The realms whose full access the review needs, acknowledged one by one. */
      acknowledgeFullAccess?: ("server" | "browser" | "device")[];
    }
  | { command: "extensions-list" }
  | { command: "extensions-install"; target: string; yes: boolean }
  | { command: "extensions-state"; name: string; action: "enable" | "disable" | "uninstall" }
  | { command: "extensions-db-login-rotate"; name: string }
  | { command: "extensions-db-login-reconcile" }
  | { command: "plugins-list" }
  | { command: "plugins-import"; target: string; yes: boolean }
  | { command: "secrets-rewrap" }
  | { command: "relogin-residual"; apply: boolean; reason?: string }
  | { command: "config-check" }
  | { command: "e2b-cleanup-legacy"; confirm: string | undefined }
  | { command: "device-kubernetes-enroll"; clusterLost: boolean }
  | { command: "device-engine-enroll"; yes: boolean }
  | {
      command: "doctor-isolation";
      /** Options forwarded verbatim to `docker/isolation-host/setup.sh precheck`. */
      precheckArgs: string[];
    }
  | { command: "help" };

export const USAGE = `Usage:
  capybara start [--role api,worker,gateway]   Start the kernel (roles override config "roles");
                                               runs the bootstrap step first unless it is done
                         [--activate-permission-config <expected-active-hash>]
                                               Intentionally activate resolved permission config
  capybara migrate                             Run kernel and plugin migrations, then exit
  capybara bootstrap [--dir <path>] [--manifest <path>] [--extra-manifest <path>]
                                               Install the plugins bootstrap.json pins: a .tgz in
                                               --dir (default config bootstrap.dir, ./bootstrap)
                                               with the pinned sha512, else downloaded from
                                               packages.npmRegistry; --manifest replaces the
                                               bootstrap.json shipped with the kernel (its pins
                                               are then trusted by every kernel until the next
                                               run: use only a released manifest);
                                               --extra-manifest (default config
                                               bootstrap.extraManifest) is merged into it. Done
                                               once per manifest: a re-run does nothing
  capybara bootstrap review [--print-review] [--dir <path>] [--manifest <path>]
                         [--extra-manifest <path>]
                                               Show the permission review of the bootstrap pins
                                               and config-declared extensions (purposes, full
                                               access and its forcing keys, grant status) and
                                               its batch hash; --print-review prints only the
                                               hash and the bootstrap.approvedReviews entry an
                                               operator can preseed
  capybara bootstrap approve [--review-hash <hash>] [--restore <plugin>[,…]] [--dir <path>]
                         [--manifest <path>] [--extra-manifest <path>]
                                               Grant the reviewed batch in one transaction (a
                                               stale hash is refused); without --review-hash,
                                               the hash preseeded in bootstrap.approvedReviews;
                                               --restore (with --review-hash) also restores
                                               the revoked keys the review lists for the
                                               named plugins
  capybara admin create --login <login> --display-name <name> [--email <email>]
                         [--if-none] [--password-file <path>]
                                               Create a super admin; reads the password
                                               (one line) from stdin, e.g.
                                               echo "$PW" | capybara admin create ...
                                               --password-file reads it from a file instead
                                               (a trailing newline is stripped); --if-none
                                               exits 0 without changes when an active
                                               super admin already exists
  capybara admin grant <login>                 Make a local account a super admin
  capybara admin revoke <login>                Revoke super admin from a local account
                                               (the last active one cannot be revoked)
  capybara extensions list                     List the deployment's extensions and their status
  capybara extensions install <file.tgz | npm:<name>[@<version>]> [--yes]
                                               Store an extension package (in PostgreSQL), show its
                                               permission review and install it or switch to
                                               that version (asks for confirmation unless
                                               --yes); a new install starts disabled
  capybara extensions enable <name>            Enable an installed extension on the deployment
  capybara extensions disable <name>           Disable an installed extension on the deployment
  capybara extensions uninstall <name>         Remove a disabled extension's install record (its
                                               data is kept)
  capybara extensions check-realms             List live grants missing required full access (read only)
  capybara extensions review                   List extensions awaiting permission approval and
                                               the permissions they add (runs kernel
                                               migrations first)
  capybara extensions approve <name>           Approve an installed revision's permission review
            --review-hash <hash> [--yes]       (asks for confirmation unless --yes): records an
            [--acknowledge-full-access <realms>]  operator grant for exactly the review hash it and
                                               extensions review print (required; without it the
                                               review and the command are printed); a review that
                                               needs full access needs each realm acknowledged
                                               (server, browser, device, comma separated). A
                                               config-declared extension is approved with
                                               bootstrap approve
  capybara extensions db-login rotate <name>   Seal a new password for the extension's
                                               login; the worker's reconcile applies and promotes
                                               it (refused while one is pending)
  capybara extensions db-login reconcile       Init: reconcile every login desired active
                                               through db.provisionerUrl, one at a time; exits 1
                                               only when a required bootstrap extension's login is
                                               not ready (others: warning)
                                               Extension changes write PostgreSQL, then
                                               notify running replicas over Redis (they apply
                                               the change without a restart)
  capybara plugins list                        List the plugins in the catalog (latest version,
                                               components, scope)
  capybara plugins import <file.tgz | npm:<name>[@<version>] | git:<url>[#<ref>][:<path>]>
                    [--yes]
                                               Import a plugin into the catalog: shows the review
                                               (source, content digest, provenance, extension
                                               permissions, skills, connector templates,
                                               dependencies) and asks for confirmation unless
                                               --yes. Full access always needs an explicit
                                               acknowledgement. Confirming also installs and
                                               enables the plugin's extension on the deployment.
                                               git: reads a folder of an https repository (or
                                               owner/repo on GitHub) at a branch, tag or commit,
                                               under the marketplaces.* network rules
  capybara secrets rewrap                      After a master key rotation, rewrap every org data
                                               key and pending initial password sealed with a
                                               key in masterKeyPrevious with masterKey (in
                                               batches; a re-run does nothing); prints counts,
                                               never a key. See docs/deploy/README.md
  capybara relogin residual [--apply --reason <text>]
                                               List terminal device replacement decisions nobody
                                               can be given (their personal device is gone); they
                                               block every account erasure. Dry run unless --apply,
                                               which erases only rows still unattributable under
                                               their locks, with an audit event carrying --reason.
                                               See docs/deploy/README.md
  capybara config check                        Load the config as start does (file or Nacos, plus
                                               the environment), without the database or Redis;
                                               exit 1 if it is invalid or a value fell back to
                                               its preset or default (each path is listed)
  capybara devices e2b cleanup-legacy [--confirm <digest>]
                                               List unmarked legacy sandboxes across the E2B
                                               team. Confirm the digest to delete owned VMs.
  capybara device-kubernetes enroll [--cluster-lost]   Confirm a new device cluster inside a kernel pod
  capybara device-engine enroll [--yes]        Measure the device Engine through sandbox-proxy and
                                               the guard (run inside a kernel container), show
                                               its facts and the impact, and after confirmation
                                               (re-)enroll it: only the pairing record's Engine
                                               tag, mode and generation change, audited
  capybara doctor isolation [--compose-dir <dir>] [--pg-socket <path>] [--pg-container <name>]
                         [--bundled-postgres] [--any-os] [...]
                                               Run the read-only host isolation precheck
                                               (docker/isolation-host/setup.sh precheck) on a
                                               host checkout, forwarding setup.sh precheck
                                               options. Inside a container it prints the
                                               standalone host command instead of guessing
  capybara help                                Show this help

Every command first loads .env from the working directory when it exists (variables already set
in the environment win); --env-file <path> loads that file instead, --no-env-file loads none.`;

/** Options only `admin create` accepts. */
const ADMIN_CREATE_OPTIONS = [
  "login",
  "display-name",
  "email",
  "if-none",
  "password-file",
] as const;

/** String options `doctor isolation` forwards to `docker/isolation-host/setup.sh precheck`. */
const DOCTOR_ISOLATION_STRING_OPTIONS = [
  "compose-dir",
  "pg-socket",
  "pg-container",
  "version",
  "image-prefix",
  "release-dir",
  "data-root",
  "state-image",
  "state-size",
  "state-mount",
  "bridge-address",
  "slice-memory",
  "slice-cpu",
  "slice-tasks",
] as const;

/** Boolean options `doctor isolation` forwards to `docker/isolation-host/setup.sh precheck`. */
const DOCTOR_ISOLATION_BOOLEAN_OPTIONS = ["bundled-postgres", "any-os"] as const;

const DOCTOR_ISOLATION_OPTIONS = [
  ...DOCTOR_ISOLATION_STRING_OPTIONS,
  ...DOCTOR_ISOLATION_BOOLEAN_OPTIONS,
] as const;

const DOCTOR_ISOLATION_OPTION_SET = new Set<string>(DOCTOR_ISOLATION_OPTIONS);

/** 命令行参数错误。 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * Parses `capybara <command> [options]`; an unknown command or option, a missing required option
 * or an invalid role throws UsageError.
 */
export function parseCli(argv: string[]): Command {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const [command, ...rest] = parsed.positionals;
  const v = parsed.values;
  if (command === "device-kubernetes") {
    if (v.help) return { command: "help" };
    const options = parsed.tokens.filter((t) => t.kind === "option");
    if (
      rest.length !== 1 ||
      rest[0] !== "enroll" ||
      options.length > 1 ||
      options.some((t) => t.name !== "cluster-lost")
    )
      throw new UsageError("expected device-kubernetes enroll [--cluster-lost]");
    return { command: "device-kubernetes-enroll", clusterLost: v["cluster-lost"] === true };
  }
  if (v["cluster-lost"]) throw new UsageError("--cluster-lost requires device-kubernetes enroll");
  if (command === "devices") {
    if (rest.length !== 2 || rest[0] !== "e2b" || rest[1] !== "cleanup-legacy")
      throw new UsageError("expected devices e2b cleanup-legacy [--confirm <digest>]");
    if (v.help) return { command: "help" };
    const options = parsed.tokens.filter((t) => t.kind === "option");
    if (options.length > 1 || options.some((t) => t.name !== "confirm"))
      throw new UsageError("cleanup-legacy accepts only one optional --confirm");
    if (v.confirm !== undefined && !/^[a-f0-9]{64}$/.test(v.confirm))
      throw new UsageError("Pass the SHA-256 digest printed by the dry run to --confirm");
    return { command: "e2b-cleanup-legacy", confirm: v.confirm };
  }
  if (v.confirm !== undefined)
    throw new UsageError("--confirm is only valid for devices e2b cleanup-legacy");
  const activatePermissionConfig = v["activate-permission-config"];
  if (activatePermissionConfig !== undefined) {
    if (command !== "start")
      throw new UsageError("--activate-permission-config is only valid for start");
    if (
      parsed.tokens.filter(
        (token) => token.kind === "option" && token.name === "activate-permission-config",
      ).length !== 1
    )
      throw new UsageError("--activate-permission-config may not be repeated");
    if (!/^[a-f0-9]{64}$/.test(activatePermissionConfig))
      throw new UsageError("--activate-permission-config requires a lowercase 64-hex active hash");
  }
  const activation = activatePermissionConfig === undefined ? {} : { activatePermissionConfig };
  if (command === undefined || command === "help" || v.help) {
    return { command: "help" };
  }
  if (
    command !== "extensions" &&
    command !== "plugins" &&
    command !== "device-engine" &&
    v.yes !== undefined
  ) {
    throw new UsageError(
      "--yes is only valid for extensions approve, extensions install, plugins import and device-engine enroll",
    );
  }
  if (command !== "relogin") {
    for (const opt of ["apply", "reason"] as const) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for relogin residual`);
    }
  }
  if (command !== "bootstrap") {
    for (const opt of ["dir", "manifest", "extra-manifest"] as const) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for bootstrap`);
    }
  }
  const [bootstrapSub] = command === "bootstrap" ? rest : [];
  if (v["print-review"] !== undefined && bootstrapSub !== "review") {
    throw new UsageError("--print-review is only valid for bootstrap review");
  }
  const extensionsApprove = command === "extensions" && rest[0] === "approve";
  if (v["review-hash"] !== undefined && bootstrapSub !== "approve" && !extensionsApprove) {
    throw new UsageError(
      "--review-hash is only valid for bootstrap approve and extensions approve",
    );
  }
  if (v["acknowledge-full-access"] !== undefined && !extensionsApprove) {
    throw new UsageError("--acknowledge-full-access is only valid for extensions approve");
  }
  const doctorIsolation = command === "doctor" && rest[0] === "isolation";
  if (!doctorIsolation) {
    for (const opt of DOCTOR_ISOLATION_OPTIONS) {
      if (v[opt] !== undefined) {
        throw new UsageError(`--${opt} is only valid for doctor isolation`);
      }
    }
  }
  if (command === "doctor") {
    const [sub, ...extra] = rest;
    if (sub === undefined) throw new UsageError("missing doctor command (expected isolation)");
    if (sub !== "isolation") throw new UsageError(`unknown doctor command "${sub}"`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    if (v.restore !== undefined)
      throw new UsageError("--restore is only valid for bootstrap approve");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    const precheckArgs: string[] = [];
    for (const token of parsed.tokens) {
      if (token.kind !== "option" || !DOCTOR_ISOLATION_OPTION_SET.has(token.name)) continue;
      if (token.value !== undefined) {
        if (token.name !== "image-prefix" && token.value.trim() === "") {
          throw new UsageError(`--${token.name} needs a value`);
        }
        precheckArgs.push(`--${token.name}`, token.value);
      } else {
        precheckArgs.push(`--${token.name}`);
      }
    }
    return { command: "doctor-isolation", precheckArgs };
  }
  if (command === "plugins") {
    const [sub, ...args] = rest;
    const subs = ["list", "import"];
    if (sub === undefined) {
      throw new UsageError(`missing plugins command (expected one of ${subs.join(", ")})`);
    }
    if (!subs.includes(sub)) throw new UsageError(`unknown plugins command "${sub}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    if (sub === "list") {
      if (args.length > 0) throw new UsageError(`unexpected argument "${args[0]}"`);
      if (v.yes !== undefined) throw new UsageError("--yes is only valid for plugins import");
      return { command: "plugins-list" };
    }
    const [target, ...extra] = args;
    if (target === undefined || target.trim() === "") {
      throw new UsageError(
        "plugins import needs a package (<file.tgz>, npm:<name>[@<version>] or git:<url>[#<ref>][:<path>])",
      );
    }
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    return { command: "plugins-import", target, yes: v.yes === true };
  }
  if (command === "extensions") {
    const [sub, ...args] = rest;
    const subs = [
      "list",
      "install",
      "enable",
      "disable",
      "uninstall",
      "check-realms",
      "review",
      "approve",
      "db-login",
    ];
    if (sub === undefined) {
      throw new UsageError(`missing extensions command (expected one of ${subs.join(", ")})`);
    }
    if (!subs.includes(sub)) {
      throw new UsageError(`unknown extensions command "${sub}"`);
    }
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    if (sub !== "approve" && sub !== "install" && v.yes !== undefined) {
      throw new UsageError("--yes is only valid for extensions approve and extensions install");
    }
    if (sub === "review" || sub === "list" || sub === "check-realms") {
      if (args.length > 0) throw new UsageError(`unexpected argument "${args[0]}"`);
      if (sub === "check-realms") return { command: "extensions-check-realms" };
      return { command: sub === "review" ? "extensions-review" : "extensions-list" };
    }
    if (sub === "db-login") {
      const [action, login, ...more] = args;
      if (action === "reconcile") {
        if (login !== undefined) throw new UsageError(`unexpected argument "${login}"`);
        return { command: "extensions-db-login-reconcile" };
      }
      if (action !== "rotate") {
        throw new UsageError("extensions db-login needs an action (expected rotate or reconcile)");
      }
      if (login === undefined || login.trim() === "") {
        throw new UsageError("extensions db-login rotate needs an extension name");
      }
      if (more.length > 0) throw new UsageError(`unexpected argument "${more[0]}"`);
      return { command: "extensions-db-login-rotate", name: login };
    }
    const [name, ...extra] = args;
    if (name === undefined || name.trim() === "") {
      throw new UsageError(
        sub === "install"
          ? "extensions install needs a package (<file.tgz> or npm:<name>[@<version>])"
          : `extensions ${sub} needs an extension name`,
      );
    }
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (sub === "install")
      return { command: "extensions-install", target: name, yes: v.yes === true };
    if (sub === "approve") {
      const realms = v["acknowledge-full-access"]
        ?.split(",")
        .map((r) => r.trim())
        .filter((r) => r !== "");
      const unknown = realms?.find((r) => r !== "server" && r !== "browser" && r !== "device");
      if (unknown !== undefined) {
        throw new UsageError(
          `--acknowledge-full-access takes server, browser and device, not "${unknown}"`,
        );
      }
      return {
        command: "extensions-approve",
        name,
        yes: v.yes === true,
        ...(v["review-hash"] !== undefined && { reviewHash: v["review-hash"] }),
        ...(realms !== undefined && {
          acknowledgeFullAccess: realms as ("server" | "browser" | "device")[],
        }),
      };
    }
    return { command: "extensions-state", name, action: sub as "enable" | "disable" | "uninstall" };
  }
  if (command === "secrets") {
    const [sub, ...extra] = rest;
    if (sub === undefined) throw new UsageError("missing secrets command (expected rewrap)");
    if (sub !== "rewrap") throw new UsageError(`unknown secrets command "${sub}"`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    return { command: "secrets-rewrap" };
  }
  if (command === "relogin") {
    const [sub, ...extra] = rest;
    if (sub === undefined) throw new UsageError("missing relogin command (expected residual)");
    if (sub !== "residual") throw new UsageError(`unknown relogin command "${sub}"`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    const reason = v.reason?.trim();
    if (v.reason !== undefined && !v.apply) throw new UsageError("--reason needs --apply");
    if (v.apply && !reason) throw new UsageError("--apply needs --reason <text>");
    return {
      command: "relogin-residual",
      apply: v.apply === true,
      ...(reason !== undefined && { reason }),
    };
  }
  if (command === "device-engine") {
    const [sub, ...extra] = rest;
    if (sub === undefined) throw new UsageError("missing device-engine command (expected enroll)");
    if (sub !== "enroll") throw new UsageError(`unknown device-engine command "${sub}"`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    return { command: "device-engine-enroll", yes: v.yes === true };
  }
  if (command === "config") {
    const [sub, ...extra] = rest;
    if (sub === undefined) throw new UsageError("missing config command (expected check)");
    if (sub !== "check") throw new UsageError(`unknown config command "${sub}"`);
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    return { command: "config-check" };
  }
  if (command === "admin") {
    const [sub, ...extra] = rest;
    if (sub === undefined) {
      throw new UsageError("missing admin command (expected one of create, grant, revoke)");
    }
    if (sub !== "create" && sub !== "grant" && sub !== "revoke") {
      throw new UsageError(`unknown admin command "${sub}"`);
    }
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    if (sub === "grant" || sub === "revoke") {
      for (const opt of ADMIN_CREATE_OPTIONS) {
        if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
      }
      const [login, ...more] = extra;
      if (login === undefined || login.trim() === "") {
        throw new UsageError(`admin ${sub} needs a login`);
      }
      if (more.length > 0) throw new UsageError(`unexpected argument "${more[0]}"`);
      return { command: "admin-grant", login, grant: sub === "grant" };
    }
    if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`);
    if (v.login === undefined || v.login.trim() === "") throw new UsageError("--login is required");
    if (v["display-name"] === undefined || v["display-name"].trim() === "") {
      throw new UsageError("--display-name is required");
    }
    const passwordFile = v["password-file"];
    if (passwordFile !== undefined && passwordFile.trim() === "") {
      throw new UsageError("--password-file needs a path");
    }
    return {
      command: "admin-create",
      login: v.login,
      displayName: v["display-name"],
      ...(v.email !== undefined && { email: v.email }),
      ifNone: v["if-none"] === true,
      ...(passwordFile !== undefined && { passwordFile }),
    };
  }
  if (command === "bootstrap" && (bootstrapSub === "review" || bootstrapSub === "approve")) {
    if (rest.length > 1) throw new UsageError(`unexpected argument "${rest[1]}"`);
    if (v.role !== undefined) throw new UsageError("--role is only valid for start");
    for (const opt of ADMIN_CREATE_OPTIONS) {
      if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
    }
    const paths = bootstrapPaths(v);
    if (bootstrapSub === "review") {
      return { command: "bootstrap-review", ...paths, printReview: v["print-review"] === true };
    }
    const reviewHash = v["review-hash"];
    if (reviewHash !== undefined && !/^bootstrap:v1:[0-9a-f]{64}$/.test(reviewHash)) {
      throw new UsageError(
        "--review-hash needs the hash capybara bootstrap review prints (bootstrap:v1:<64 hex>)",
      );
    }
    const restore = v.restore
      ?.split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");
    if (v.restore !== undefined && (restore === undefined || restore.length === 0)) {
      throw new UsageError(
        "--restore needs the plugins to restore: --restore <plugin>[,<plugin>…]",
      );
    }
    if (restore !== undefined && reviewHash === undefined) {
      throw new UsageError(
        "--restore needs --review-hash: restoring revoked keys is a review of its own",
      );
    }
    return {
      command: "bootstrap-approve",
      ...paths,
      ...(reviewHash !== undefined && { reviewHash }),
      ...(restore !== undefined && { restore }),
    };
  }
  if (rest.length > 0) throw new UsageError(`unexpected argument "${rest[0]}"`);
  for (const opt of ADMIN_CREATE_OPTIONS) {
    if (v[opt] !== undefined) throw new UsageError(`--${opt} is only valid for admin create`);
  }
  if (command === "migrate" || command === "bootstrap") {
    if (parsed.values.role !== undefined) throw new UsageError("--role is only valid for start");
    if (command === "migrate") return { command: "migrate" };
    return { command: "bootstrap", ...bootstrapPaths(v) };
  }
  if (command === "start") {
    const raw = parsed.values.role;
    if (raw === undefined) return { command: "start", ...activation };
    const roles = raw
      .split(",")
      .map((r) => r.trim())
      .filter((r) => r !== "");
    if (roles.length === 0) throw new UsageError("--role must list at least one role");
    for (const r of roles) {
      if (!(ROLES as readonly string[]).includes(r)) {
        throw new UsageError(`unknown role "${r}" (expected ${ROLES.join(", ")})`);
      }
    }
    return { command: "start", roles: [...new Set(roles)] as Role[], ...activation };
  }
  throw new UsageError(`unknown command "${command}"`);
}

/** The bootstrap commands' `--dir`, `--manifest` and `--extra-manifest`; an empty one is refused. */
function bootstrapPaths(v: ReturnType<typeof parse>["values"]): {
  dir?: string;
  manifest?: string;
  extraManifest?: string;
} {
  for (const opt of ["dir", "manifest", "extra-manifest"] as const) {
    if (v[opt] !== undefined && v[opt].trim() === "") {
      throw new UsageError(`--${opt} needs a path`);
    }
  }
  return {
    ...(v.dir !== undefined && { dir: v.dir }),
    ...(v.manifest !== undefined && { manifest: v.manifest }),
    ...(v["extra-manifest"] !== undefined && { extraManifest: v["extra-manifest"] }),
  };
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    tokens: true,
    // Deliberately no --password: the password comes from stdin or --password-file, never argv
    // (it would land in shell history and the process list).
    options: {
      role: { type: "string" },
      "activate-permission-config": { type: "string" },
      login: { type: "string" },
      "display-name": { type: "string" },
      email: { type: "string" },
      "if-none": { type: "boolean" },
      "password-file": { type: "string" },
      confirm: { type: "string" },
      "cluster-lost": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      apply: { type: "boolean" },
      reason: { type: "string" },
      dir: { type: "string" },
      manifest: { type: "string" },
      "extra-manifest": { type: "string" },
      "print-review": { type: "boolean" },
      "review-hash": { type: "string" },
      restore: { type: "string" },
      "acknowledge-full-access": { type: "string" },
      "compose-dir": { type: "string" },
      "pg-socket": { type: "string" },
      "pg-container": { type: "string" },
      "bundled-postgres": { type: "boolean" },
      version: { type: "string" },
      "image-prefix": { type: "string" },
      "release-dir": { type: "string" },
      "data-root": { type: "string" },
      "state-image": { type: "string" },
      "state-size": { type: "string" },
      "state-mount": { type: "string" },
      "bridge-address": { type: "string" },
      "slice-memory": { type: "string" },
      "slice-cpu": { type: "string" },
      "slice-tasks": { type: "string" },
      "any-os": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}
