import { posix } from "node:path";
import {
  type DeviceProvider,
  parseOperationRules,
  rootsOf,
  type SandboxHandle,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import { isStorageError } from "../../runtime/permission-context-errors.js";
import { attachmentsDir } from "../attachments-path.js";
import { skillsPreparation } from "../docker-dispatch.js";
import type { PreparationPurpose, SandboxPreparation } from "../held-operations.js";
import { ManagedDeviceContextFailed } from "../managed-device-context.js";
import type { HeldDeviceContextEvidence } from "../permission-context-types.js";
import type { DeviceProviderEntry } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import { noticeKey, parseDeferred } from "./helpers.js";
import { verifyPublication } from "./policy-status.js";
import type { DeferredNotice, Entered, SandboxHost, SandboxUseInfo } from "./types.js";

/** Trusted staging only. The callback receives no exec, browsing or lifecycle methods. */
export async function prepareFor<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  h: SandboxHandle,
  provider: DeviceProvider,
  info: SandboxUseInfo,
  purpose: PreparationPurpose,
  roots: readonly string[],
  fn: (p: SandboxPreparation, signal: AbortSignal) => Promise<T>,
  sig: AbortSignal,
): Promise<T> {
  const operation = async (path: string, signal: AbortSignal) => {
    // Lease-fenced preparation reads the enrolled device and publication without dispatch.
    const authority = await runOutsideTransaction(() =>
      host.operationIntents.preparation(ctx, signal, verifyPublication(host, ctx, h, provider)),
    );
    // attachments: exactly the one directory FetchAttachment writes for the call's root
    // conversation, derived by the same helper, nothing else under the attachments root
    const base =
      purpose === "skills"
        ? info.roots.skills
        : attachmentsDir(info.roots, authority.rootConversationId);
    if (
      !posix.isAbsolute(path) ||
      posix.normalize(path) !== path ||
      !roots.some((root) => path === root || path.startsWith(`${root}/`)) ||
      roots.length === 0 ||
      roots.some(
        (root) => posix.normalize(root) !== root || (root !== base && !root.startsWith(`${base}/`)),
      )
    )
      throw new SandboxScopeDeniedError(
        "Preparation roots must stay inside the trusted purpose directory",
      );
    const { rules } = authority;
    return parseOperationRules({
      publicNetwork: rules.publicNetwork,
      privateHosts: [],
      writeRoots: rules.writeRoots === "instance" ? "instance" : [...roots],
    });
  };
  return fn(
    {
      readFile: async (path, opts) => {
        // abort-any(short): one file under a preparation lease
        const signal = AbortSignal.any([sig, opts.signal]);
        return provider.readFile(
          h,
          { path, maxBytes: opts.maxBytes, rules: await operation(path, signal) },
          signal,
        );
      },
      writeFile: async (path, bytes, request) => {
        // abort-any(short): one file under a preparation lease
        const signal = AbortSignal.any([sig, request]);
        const input = { path, bytes, rules: await operation(path, signal) };
        return provider.writeFile(
          h,
          purpose === "skills" ? skillsPreparation(input) : input,
          signal,
        );
      },
      stat: async (path, request) => {
        // abort-any(short): one file under a preparation lease
        const signal = AbortSignal.any([sig, request]);
        return provider.stat(h, { path, rules: await operation(path, signal) }, signal);
      },
    },
    sig,
  );
}

/**
 * A silent use of `holder`: the seen record is left alone, and a creation or rebuild this use
 * caused is kept in Redis for `seenBy` to tell.
 */
export async function deferNotice(
  host: SandboxHost,
  deviceId: string,
  holder: string,
  e: Entered,
): Promise<Entered> {
  if (!e.info.fresh && !e.info.restarted && e.info.filesReset !== true) return e;
  try {
    const ttl = (host.config.get().sandbox.limits.destroyAfterInactiveDays + 1) * 86_400;
    const seen = `${e.createdAt}:${e.fsResets}`;
    const key = noticeKey(deviceId, holder);
    const mine: DeferredNotice = {
      seen,
      fresh: e.info.fresh,
      restarted: e.info.restarted,
      filesReset: e.info.filesReset === true,
    };
    // swapped in, then merged with an earlier silent use's notice for the same instance
    const prev = parseDeferred(await host.redis.set(key, JSON.stringify(mine), "EX", ttl, "GET"));
    if (prev !== null && prev.seen === seen) {
      const merged: DeferredNotice = {
        seen,
        fresh: mine.fresh || prev.fresh,
        restarted: mine.restarted || prev.restarted,
        filesReset: mine.filesReset || prev.filesReset,
      };
      await host.redis.set(key, JSON.stringify(merged), "EX", ttl);
    }
  } catch (err) {
    host.log.warn("cannot keep the sandbox notice of a silent use", { deviceId, holder, err });
  }
  return e;
}

/**
 * Records that `holder` uses the instance of `e` (`capk:sandbox-seen:<env>:<holder>`).
 */
export async function seenBy(
  host: SandboxHost,
  deviceId: string,
  holder: string,
  entered: Entered,
): Promise<Entered> {
  let e = entered;
  try {
    const ttl = (host.config.get().sandbox.limits.destroyAfterInactiveDays + 1) * 86_400;
    const seen = `${e.createdAt}:${e.fsResets}`;
    // what a silent use of this holder caused on this same instance is told now
    const deferred = parseDeferred(await host.redis.getdel(noticeKey(deviceId, holder)));
    if (deferred !== null && deferred.seen === seen) {
      e = {
        ...e,
        info:
          e.info.filesReset === true || deferred.filesReset
            ? { fresh: e.info.fresh || deferred.fresh, restarted: false, filesReset: true }
            : {
                fresh: e.info.fresh || deferred.fresh,
                restarted: e.info.restarted || deferred.restarted,
              },
      };
    }
    const prev = await host.redis.set(
      `capk:sandbox-seen:${deviceId}:${holder}`,
      seen,
      "EX",
      ttl,
      "GET",
    );
    if (prev !== null && prev !== seen) {
      // `<createdAt>:<fsResets>`: another reset count means the files were reset since; another
      // instance under the same count is a restart on kept files
      const sameFiles = prev.slice(prev.indexOf(":") + 1) === String(e.fsResets);
      if (!sameFiles) {
        return { ...e, info: { fresh: e.info.fresh, restarted: false, filesReset: true } };
      }
      if (!e.info.restarted) return { ...e, info: { fresh: e.info.fresh, restarted: true } };
    }
  } catch (err) {
    host.log.warn("cannot record the sandbox instance a holder uses", {
      deviceId,
      holder,
      err,
    });
  }
  return e;
}

export async function heldContextEvidence(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  e: Entered,
): Promise<HeldDeviceContextEvidence | undefined> {
  try {
    return await readHeldContextEvidence(host, ctx, p, e);
  } catch (error) {
    // a storage failure reading the evidence fails the managed call as unrecorded, before any
    // callback, never as a provider error
    if (isStorageError(error)) throw new ManagedDeviceContextFailed("unavailable");
    throw error;
  }
}

async function readHeldContextEvidence(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  e: Entered,
): Promise<HeldDeviceContextEvidence | undefined> {
  const instanceGeneration = String(e.createdAt);
  const applied = await host.facts.readHeldEnvironment({
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
  });
  if (
    applied === null ||
    applied.provider !== p.plugin ||
    applied.instanceGeneration !== instanceGeneration
  )
    return undefined;
  let workingRoot: string;
  try {
    workingRoot = await host.authority.workingRootFor({
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      conversationId: ctx.holderConversationId,
    });
  } catch (error) {
    if (error instanceof ApiError) return undefined;
    throw error;
  }
  const roots = rootsOf(e.handle);
  return {
    deviceId: ctx.deviceId,
    provider: p.plugin,
    instanceId: e.handle.id,
    instanceGeneration,
    revision: applied.revision,
    roots: { workspace: roots.workspace, skills: roots.skills, tmp: roots.tmp },
    workingRoot,
  };
}
