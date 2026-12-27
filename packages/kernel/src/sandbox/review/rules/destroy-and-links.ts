import type { SimpleCommand } from "../types.js";
import { globBase, isIgnoredDevice, isRemoteSpec, operands, targetDirectory } from "./cli-args.js";
import type { Invocation, RuleContext } from "./constants.js";
import { eachInvocation, invocationsOf } from "./invocations.js";
import { isDevicePath, isHomeLevelSensitive } from "./path-classification.js";
import { cwdOf, expandPath, homeForms, inside, isAncestor, tmpRootOf } from "./paths.js";
import { readProgramOutput, tarMembers } from "./write-targets.js";

function findDestroyTargets(args: string[]): string[] {
  if (!args.includes("-delete")) return [];
  const starts: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    // the symlink and optimisation options come before the start paths
    if (["-H", "-L", "-P"].includes(a) || /^-O[0-9]$/.test(a)) continue;
    if (a === "-D") {
      i += 1;
      continue;
    }
    if (a.startsWith("-") || a === "(" || a === "!") break;
    starts.push(a);
  }
  return starts.length > 0 ? starts : ["."];
}

function rsyncDestroyTargets(args: string[]): string[] {
  const allOps = operands(args);
  const localOps = allOps.filter((op) => !isRemoteSpec(op));
  const out: string[] = [];
  if (args.includes("--remove-source-files")) out.push(...localOps.slice(0, -1));
  if (args.some((a) => a.startsWith("--delete"))) {
    const last = allOps.at(-1);
    if (last !== undefined && !isRemoteSpec(last)) out.push(last);
  }
  return out;
}

/**
 * The paths an invocation destroys rather than writes into (hardening spec R2): what `rm`, `rmdir`,
 * `unlink`, `shred` and `truncate` name, the sources `mv` moves away, the targets of a recursive
 * `chmod` / `chown` / `chgrp`, where `find … -delete` starts, and the destination `rsync --delete`
 * prunes. A directory that `cp` or `ln` writes into is not destroyed.
 */
export function destroyTargetsOf(inv: Invocation): string[] {
  const { program, args } = inv;
  switch (program) {
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
    case "truncate":
      return operands(args);
    case "mv": {
      const ops = operands(args);
      return targetDirectory(args) !== null ? ops : ops.slice(0, -1);
    }
    case "chmod":
    case "chown":
    case "chgrp":
      return args.some((a) => a === "--recursive" || /^-[A-Za-z]*R/.test(a))
        ? operands(args).slice(1)
        : [];
    case "find":
      return findDestroyTargets(args);
    case "rsync":
      return rsyncDestroyTargets(args);
    case "tar":
      return args.includes("--remove-files") ? tarMembers(args) : [];
    case "git":
      // `git clean <path>`: what it names; without a path it cleans untracked files, not the tree
      return args[0] === "clean" ? operands(args.slice(1)) : [];
    default:
      return [];
  }
}

export function isDangerousDelete(resolved: string, ctx: RuleContext): boolean {
  const base = globBase(resolved);
  if (base === "/" || homeForms(base, ctx.facts).some((t) => t === "~" || t === "~/")) return true;
  // the workspace root itself and every directory above it (hardening spec R2)
  return base === ctx.facts.workspace || isAncestor(base, ctx.facts.workspace);
}

const DEVICE_MODIFY_PROGRAMS: ReadonlySet<string> = new Set([
  "rm",
  "mv",
  "cp",
  "chmod",
  "chown",
  "truncate",
  "tee",
  "sed",
  "dd",
  "ln",
  "touch",
  "install",
  "shred",
  "unlink",
  "vi",
  "vim",
  "nano",
  "emacs",
  "code",
  "ed",
]);

export function modifiesDevice(command: SimpleCommand, ctx: RuleContext): boolean {
  // Only a write redirect that really lands on a device path counts (`2>/dev/null`, a listing to
  // /tmp and a read of the device files are not edits).
  const cwd = cwdOf(command, ctx.facts);
  const redirectsDevice = command.redirects.some((redirect) => {
    if (redirect.op === "<" || isIgnoredDevice(redirect.target)) return false;
    const resolved = expandPath(redirect.target, ctx.facts, cwd, command.vars);
    return resolved !== null && isDevicePath(resolved, ctx.facts);
  });
  if (redirectsDevice) return true;
  if (
    invocationsOf(command).some((inv) => {
      const output = readProgramOutput(inv);
      if (output === null) return false;
      const target = expandPath(output, ctx.facts, cwd, command.vars);
      return target !== null && isDevicePath(target, ctx.facts);
    })
  ) {
    return true;
  }
  return eachInvocation([command], (inv) => DEVICE_MODIFY_PROGRAMS.has(inv.program)).length > 0;
}

/** The paths an `ln` links to (its sources), resolved against the command's directory. */
export function linkSources(inv: Invocation, command: SimpleCommand, ctx: RuleContext): string[] {
  const cpLink =
    inv.program === "cp" &&
    inv.args.some((a) => ["--symbolic-link", "--link"].includes(a) || /^-[A-Za-z]*[sl]/.test(a));
  if (inv.program !== "ln" && !cpLink) return [];
  const ops = operands(inv.args);
  const directory = targetDirectory(inv.args);
  const sources = directory !== null || ops.length < 2 ? ops : ops.slice(0, -1);
  const symbolic = cpLink || inv.args.some((a) => a === "--symbolic" || /^-[A-Za-z]*s/.test(a));
  const cwd = cwdOf(command, ctx.facts);
  // a relative symbolic link points from the link's own directory, not from where ln ran
  const linkDir =
    directory ?? (ops.length >= 2 ? (ops.at(-1) as string).replace(/\/[^/]*$/, "") || "." : ".");
  const base = symbolic ? (expandPath(linkDir, ctx.facts, cwd, command.vars) ?? cwd) : cwd;
  const out: string[] = [];
  for (const source of sources) {
    const resolved = expandPath(
      source,
      ctx.facts,
      source.startsWith("/") ? cwd : base,
      command.vars,
    );
    if (resolved !== null) out.push(resolved);
  }
  return out;
}

/**
 * What a link would expose (hardening spec R3): a credential, SSH, persistence or device path, and
 * the home directory or `/` itself (a link to them reaches every secret under them), is
 * `sensitive` wherever it lies, inside the workspace too (a project at the owner's home makes the
 * home the workspace: project root spec §4.3); a parent of the workspace is `sensitive` outside
 * it; anything else outside the workspace and temporary files is `outside`.
 */
export function linkClass(path: string, ctx: RuleContext): "sensitive" | "outside" | null {
  if (isHomeLevelSensitive(path, ctx.facts) || isDevicePath(path, ctx.facts)) return "sensitive";
  // the home directory and `/` themselves reach every secret under them, whatever the workspace
  const base = globBase(path);
  if (base === "/" || homeForms(base, ctx.facts).some((t) => t === "~")) return "sensitive";
  if (inside(path, ctx.facts.workspace) || tmpRootOf(path)) return null;
  if (isDangerousDelete(path, ctx)) return "sensitive";
  return "outside";
}
