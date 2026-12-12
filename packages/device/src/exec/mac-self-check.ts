import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import type { FixedRules } from "../rules/fixed.js";
import type { RestrictedProof } from "./mac-operation-backend.js";
import {
  type MacWorkerHandle,
  type MacWorkerRequest,
  startMacOperationWorker,
} from "./operation-worker.js";
import { privateTempParentName } from "./runtime-config.js";
import { macUserTempDir, shellQuote } from "./shared.js";

/** Trusted input of the macOS sandbox self-check; nothing here comes from a request. */
export interface MacSelfCheckInput {
  /** The device's private state directory: the check's scratch directories live under it. */
  stateDir: string;
  /** The runtime hash the binding attested; the worker launches only that sealed runtime. */
  runtimeHash?: string;
  /** Test seams: the platform and the worker launcher. */
  platform?: NodeJS.Platform;
  startWorker?: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
}

/** What each self-check exit code means: the probe that did not hold. */
const PROBE_FAILURES: Record<number, string> = {
  3: "a write outside the write root went through",
  4: "a read of a denied path went through",
  5: "a direct connection to a non-loopback address was not refused by the sandbox",
  6: "the operation's proxy did not refuse a private address",
  7: "a read of a file in the write root failed, so the read probes prove nothing",
  8: "a read of an unrelated file failed, so the deny probe proves nothing",
};

/**
 * The worker self-check a macOS binding runs before it reports sandbox support: a real sandboxed
 * worker, launched from the sealed runtime the binding attested under `runtimeConfig`, must
 * write and remove a file inside its one write root, read a file there and an unrelated file
 * elsewhere (the positive controls: the machine is readable), and must be refused a write to a
 * sibling directory outside the root, a read of a file on the deny list, a direct connection to a
 * non-loopback address (Seatbelt's refusal, "Operation not permitted": a TEST-NET-1 address, so
 * nothing is sent if it fails open) and, through its proxy, a private address no rule approves.
 * Together with the verified manifest (the seal exists only after `verifyInstalledRuntime`
 * succeeded in this process) this is the proof that sandboxing holds here. Returns null when it
 * holds, else why not; never throws.
 */
export async function macRestrictedSelfCheck(
  input: MacSelfCheckInput,
  signal: AbortSignal,
): Promise<string | null> {
  if ((input.platform ?? process.platform) !== "darwin")
    return "Sandboxed execution with this backend needs macOS";
  const runtimeHash = input.runtimeHash;
  if (!runtimeHash)
    return "Sandboxed macOS execution needs an instance binding with an attested runtime";
  const scratch = join(input.stateDir, `restricted-check-${randomUUID()}`);
  // a device id of this check alone: the temporary directory the worker creates is removed after
  const deviceId = `self-check-${randomUUID()}`;
  let elsewhere: string | undefined;
  try {
    await mkdir(scratch, { mode: 0o700 });
    const base = await realpath(scratch);
    const allowed = join(base, "allowed");
    const outside = join(base, "outside");
    const hidden = join(base, "hidden");
    for (const dir of [allowed, outside, hidden]) await mkdir(dir, { mode: 0o700 });
    await writeFile(join(hidden, "secret"), "sandbox self-check", { mode: 0o600 });
    const control = join(allowed, "control");
    await writeFile(control, "sandbox self-check", { mode: 0o600 });
    elsewhere = await realpath(await mkdtemp(join(tmpdir(), "capybara-restricted-check-")));
    const unrelated = join(elsewhere, "plain");
    await writeFile(unrelated, "sandbox self-check", { mode: 0o600 });
    const probe = (dir: string) => shellQuote(join(dir, "probe"));
    const operationId = `self-check-${randomUUID()}`;
    const rules: OperationRules = {
      writeRoots: [allowed],
      privateHosts: [],
      publicNetwork: "open",
    };
    const fixed: FixedRules = {
      denyRead: [hidden],
      protectedWrite: [hidden],
      home: homedir(),
      stateDir: input.stateDir,
    };
    const request: MacWorkerRequest = {
      kind: "exec",
      scope: {
        operationId,
        admitBeforeMs: Date.now() + 60_000,
        deviceId,
        rootConversationId: "self-check",
        profileRevision: 0,
        ceilingRevision: "self-check",
        profile: "request-approval",
        actor: { accountId: "self-check", conversationId: "self-check" },
        tag: operationId,
        rules,
      },
      rules,
      fixed,
      stateDir: input.stateDir,
      runtimeHash,
      beforeLaunch: async () => signal.throwIfAborted(),
      onLaunch: async () => {},
      // no spare worker: the check answers only once nothing of it still writes in the state
      // directory (a spare's start stages its source there after the command ended), as the
      // Linux probe does
      spareWorker: () => false,
      args: {
        command:
          // exit 3, 4, 5, 6: a refused action went through; 7, 8: a positive control failed (a
          // `cat` failing for any reason would otherwise pass the read probes); any other failure:
          // the allowed write failed
          `: > ${probe(allowed)} && rm ${probe(allowed)} && ` +
          `if ! cat ${shellQuote(control)} >/dev/null 2>&1; then exit 7; fi; ` +
          `if ! cat ${shellQuote(unrelated)} >/dev/null 2>&1; then exit 8; fi; ` +
          `if (: > ${probe(outside)}) 2>/dev/null; then exit 3; fi; ` +
          `if cat ${shellQuote(join(hidden, "secret"))} >/dev/null 2>&1; then exit 4; fi; ` +
          `out=$( (exec 3<>/dev/tcp/192.0.2.1/9) 2>&1 ); case "$out" in *"not permitted"*) ;; *) exit 5;; esac; ` +
          `code=$(/usr/bin/curl --silent --output /dev/null --max-time 10 --noproxy '' --write-out '%{http_code}' http://10.255.255.1/); ` +
          `if [ "$code" != 403 ]; then exit 6; fi`,
        timeoutMs: 20_000,
        maxOutputBytes: 4096,
      },
    };
    const worker = await (input.startWorker ?? startMacOperationWorker)(request, signal);
    const abort = () => void worker.cancel("Self-check deadline", 0).catch(() => {});
    signal.addEventListener("abort", abort, { once: true });
    let result: ExecResult;
    try {
      await worker.ready;
      result = await Promise.race([
        worker.completion,
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(new Error("the self-check ran out of time"));
          signal.addEventListener(
            "abort",
            () => reject(new Error("the self-check ran out of time")),
            { once: true },
          );
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (result.exitCode === 0 && !result.timedOut) return null;
    const what =
      PROBE_FAILURES[result.exitCode ?? -1] ??
      `the allowed write failed (exit ${result.exitCode}${result.timedOut ? ", timed out" : ""})`;
    return `Sandboxed macOS execution does not hold here (${what})`;
  } catch (error) {
    return `The macOS sandbox self-check failed: ${(error as Error).message}`;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    if (elsewhere) await rm(elsewhere, { recursive: true, force: true }).catch(() => {});
    for (const base of new Set([macUserTempDir(), await realpath(tmpdir()).catch(() => undefined)]))
      if (base)
        await rm(join(base, privateTempParentName(deviceId)), {
          recursive: true,
          force: true,
        }).catch(() => {});
  }
}

/**
 * A generation's restricted proof (M-4): the self-check result, retried after a failure when a
 * report asks (`refresh`) at most once per `retryMs`, so a transient failure (a slow first
 * launch, a busy machine) does not disable restricted execution for the whole generation. Each
 * attempt is bounded by `timeoutMs`.
 */
export function createRestrictedProof(
  check: (signal: AbortSignal) => Promise<string | null>,
  opts: { timeoutMs: number; retryMs: number; now?: () => number },
): RestrictedProof & { attempt(): Promise<void> } {
  const now = opts.now ?? Date.now;
  let failure: string | null = "Restricted macOS execution has not been checked yet";
  let last = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | undefined;
  const attempt = (): Promise<void> => {
    running ??= (async () => {
      last = now();
      failure = await check(AbortSignal.timeout(opts.timeoutMs)).catch(
        (error: unknown) => `The restricted macOS self-check failed: ${String(error)}`,
      );
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  return {
    failure: () => failure,
    attempt,
    refresh: async () => {
      if (failure === null) return;
      if (running) return running;
      if (now() - last < opts.retryMs) return;
      return attempt();
    },
  };
}
