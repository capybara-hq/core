import { randomUUID } from "node:crypto";
import { parseOperationRules } from "@capybara-hq/plugin-sdk";
import { canonicalRoot } from "../../devices/working-root.js";
import { ApiError } from "../../errors.js";
import {
  type KernelReadMethod,
  type KernelReadTarget,
  KernelReadUnsupported,
  kernelReadCovering,
} from "../kernel-read.js";
import { authorityVectorFor } from "../permission-authority-epochs.js";
import type { PermissionReviewSnapshot } from "../permission-call-types.js";
import { permissionScopeHash } from "../permission-facts.js";
import { withinDirectory } from "../review/permission-candidate.js";
import type { SandboxUseContext } from "../use-context.js";
import { buildOperationScope, plainAbsolute } from "./rules.js";
import type { BrowseContext, OperationAuthorityHost } from "./types.js";

function kernelReadRefusalMessage(purpose: KernelReadTarget["purpose"]): string {
  if (purpose === "project_root")
    return "A kernel read reaches only the project's root, its AGENTS.md and its .agents/skills";
  if (purpose === "git_root")
    return "A git root read reaches only <directory>/.git of its directory and ancestors, by stat";
  return "A write base read reaches only its one file, by stat or readFile";
}

async function verifyKernelReadPurpose(
  host: OperationAuthorityHost,
  ctx: SandboxUseContext,
  read: KernelReadTarget,
  covering: string,
  f: PermissionReviewSnapshot,
): Promise<void> {
  if (read.purpose === "project_root") {
    const bound = await host.profiles.readOwnedRoot(
      ctx.orgId,
      ctx.holderConversationId,
      ctx.actor.accountId,
    );
    if (
      bound.project_path === null ||
      canonicalRoot(bound.project_path) !== canonicalRoot(read.root) ||
      canonicalRoot(f.workingRoot) !== canonicalRoot(read.root)
    )
      throw new ApiError(
        "forbidden",
        "The kernel read's root is not the conversation's usable project root",
      );
    return;
  }
  if (read.purpose === "git_root") {
    // A device with an owner reads the whole machine (its deny list aside, the machine's rule):
    // only there is a directory outside the working root looked up.
    if (!f.owner)
      throw new ApiError("forbidden", "A git root read is for a device with an owner only");
    return;
  }
  // Exactly one file inside the working root, never the root directory itself.
  if (
    canonicalRoot(covering) === canonicalRoot(f.workingRoot) ||
    !withinDirectory(covering, f.workingRoot)
  )
    throw new ApiError(
      "forbidden",
      "The write base read is outside the conversation's working root",
    );
}

export async function resolveBrowseScope(
  host: OperationAuthorityHost,
  ctx: BrowseContext,
  signal: AbortSignal,
  narrow?: { readRoots: readonly string[] },
) {
  signal.throwIfAborted();
  await host.locks.acquire({ orgId: ctx.orgId, deviceId: ctx.deviceId }, { kind: "admit" });
  await host.publication.assertCurrent();
  if (!(await host.isActiveMember(ctx.orgId, ctx.accountId)))
    throw new ApiError("device.not_found", "Device not found");
  await host.facts.preview(ctx.orgId, ctx.accountId, ctx.deviceId);
  const scope = await host.facts.projectScope(ctx.orgId, ctx.accountId, ctx.deviceId);
  if (!scope.supported)
    throw new ApiError(
      "device.projects_unsupported",
      "Current owner and organization ceilings do not permit browsing",
    );
  // The base the picker starts from: the provider's reported home, else the workspace.
  const readRoots =
    narrow === undefined ? [scope.home ?? scope.workspace] : [...new Set(narrow.readRoots)];
  if (readRoots.length === 0 || readRoots.some((root) => !plainAbsolute(root)))
    throw new ApiError("forbidden", "Browse roots are absolute, normalized paths");
  const operationId = randomUUID();
  const vector = authorityVectorFor(
    await host.epochs.readLocked({ orgId: ctx.orgId, deviceId: ctx.deviceId }),
    scope.owner === true,
  );
  return {
    readRoots,
    operationId,
    ceilingRevision: permissionScopeHash(vector),
    owner: scope.owner === true,
    rules: parseOperationRules({
      writeRoots: scope.owner ? [] : "instance",
      privateHosts: [],
      publicNetwork: scope.owner ? "open" : { allowlist: [] },
    }),
  };
}

export async function resolveKernelReadScope(
  host: OperationAuthorityHost,
  ctx: SandboxUseContext,
  read: KernelReadTarget,
  method: KernelReadMethod,
  path: string,
  signal: AbortSignal,
) {
  if (
    read.purpose !== "project_root" &&
    read.purpose !== "write_base" &&
    read.purpose !== "git_root"
  )
    throw new ApiError("forbidden", "Unknown kernel read purpose");
  const covering = kernelReadCovering(read, method, path);
  if (covering === null) throw new ApiError("forbidden", kernelReadRefusalMessage(read.purpose));
  const f = await host.snapshot(
    ctx,
    { runId: ctx.actor.runId ?? "", callId: "" },
    signal,
    undefined,
    read.purpose === "project_root" ? { projectUsable: true } : {},
  );
  await verifyKernelReadPurpose(host, ctx, read, covering, f);
  if (f.availability.state !== "supported") throw new KernelReadUnsupported();
  const { rules } = buildOperationScope(ctx, method, f);
  if (read.purpose !== "git_root" && !withinDirectory(covering, f.workingRoot))
    throw new ApiError("forbidden", "The kernel read is outside the conversation's profile");
  return {
    rules: parseOperationRules({
      ...rules,
      writeRoots: f.owner ? [] : "instance",
      privateHosts: [],
    }),
  };
}
