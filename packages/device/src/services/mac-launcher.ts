import { randomUUID } from "node:crypto";
import {
  DEVICE_SERVICE_MACH_CHROMIUM,
  DEVICE_SERVICE_MACH_ENV,
  type DeviceServiceNetwork,
  type ExecResult,
  type OperationRules,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
} from "@capybara-hq/plugin-sdk";
import type { ConnectionNetns } from "../exec/linux-netns.js";
import type { MacWorkerHandle, MacWorkerRequest } from "../exec/operation-worker.js";
import { shellQuote } from "../exec/shared.js";
import type { FixedRules } from "../rules/fixed.js";
import type { ServiceLaunch, ServiceLauncher, ServiceProcess } from "./supervisor.js";

/**
 * The longest time limit a worker timer holds (Node's 32-bit timer): a service runs at most this
 * long (24.8 days) before the in-sandbox limit ends it, like any command's limit.
 */
export const SERVICE_TIME_LIMIT_MS = 2_147_483_647;

/** The service output kept for a failed start's error message. */
const OUTPUT_TAIL = 4096;

export interface MacServiceLauncherOptions {
  deviceId: string;
  /** This connection's state directory (where the worker stages its private source). */
  stateDir: string;
  /** The bound generation's attested runtime hash; undefined while unbound. */
  runtimeHash: () => string | undefined;
  /**
   * The machine's fixed rules a service runs under: the deny list without this device's own
   * service directories (the service writes its own state there, `service.writeRoots`).
   */
  fixed: () => FixedRules;
  /**
   * Linux: the connection's network namespace, which a service joins like every sandboxed command
   * (one loopback for the connection's commands and services). Absent on macOS.
   */
  netns?: ConnectionNetns;
  startWorker: (request: MacWorkerRequest, signal: AbortSignal) => Promise<MacWorkerHandle>;
}

/**
 * The service launcher of the sandboxed device services (browser use spec §5; macOS and
 * Linux): a service is one sandboxed exec of the operation worker, from the sealed runtime the binding attested, so it runs under exactly the
 * sandbox operations run under and gets the same proxy environment. Its rules are fixed here,
 * never by a kernel scope: writes only in its own directories (`service.writeRoots`: its state
 * directory and `<workspace>/downloads`), reads of the whole machine but the deny list, the unix
 * socket in its state directory, and the device's network (the provider's limits; no public
 * network when the provider sent none; no private host). Loopback is open, as for every sandboxed
 * command. It has no time limit of its own beyond {@link SERVICE_TIME_LIMIT_MS} and is stopped by
 * cancelling the worker, which also ends it when this program ends.
 */
export function macServiceLauncher(o: MacServiceLauncherOptions): ServiceLauncher {
  return {
    // the network a launch gets, as a comparable key: a changed device network restarts the
    // service at the next ensure
    async networkKey(network: DeviceServiceNetwork | undefined) {
      if (!network) return "none";
      if (network.kind === "open-public") return "open-public";
      return `allowlist:${[...new Set(network.hosts.map((h) => h.toLowerCase()))].sort().join(",")}`;
    },
    // the Mach allowances every launch sets below: the browser installs the full build under them
    installVariant: () => `${DEVICE_SERVICE_MACH_ENV}=${DEVICE_SERVICE_MACH_CHROMIUM}`,
    async launch(req: ServiceLaunch, signal: AbortSignal): Promise<ServiceProcess> {
      signal.throwIfAborted();
      const runtimeHash = o.runtimeHash();
      if (!runtimeHash)
        throw new SandboxPermissionUnsupportedError(
          "The instance is not bound yet; the deployment binds it before starting services",
        );
      const open = req.network?.kind === "open-public";
      const hosts = req.network?.kind === "allowlist" ? req.network.hosts : [];
      // the service's own roots are writable through `service.writeRoots` (trusted), so the rules
      // carry none; no private host is ever approved for a service
      const rules: OperationRules = {
        writeRoots: [],
        privateHosts: [],
        publicNetwork: open ? "open" : { allowlist: [...hosts] },
      };
      const operationId = `service-${req.name}-${randomUUID()}`;
      let linuxNetnsPid: number | undefined;
      if (o.netns) {
        await o.netns.start();
        linuxNetnsPid = o.netns.pid;
      }
      // a service belongs to no conversation: the worker reads only the device id of this scope
      // (its temporary directory parent is not used, the service has its own)
      const scope: SandboxOperationScope = {
        operationId,
        admitBeforeMs: Date.now() + 60_000,
        deviceId: o.deviceId,
        rootConversationId: "device-service",
        profileRevision: 0,
        ceilingRevision: "device-service",
        profile: "request-approval",
        actor: { accountId: "device-service", conversationId: "device-service" },
        tag: operationId,
        rules,
      };
      let tail = "";
      const request: MacWorkerRequest = {
        kind: "exec",
        scope,
        rules,
        fixed: o.fixed(),
        stateDir: o.stateDir,
        runtimeHash,
        service: { tmpDir: req.tmpDir, unixSockets: req.unixSockets, writeRoots: req.writeRoots },
        ...(linuxNetnsPid !== undefined && { linuxNetnsPid }),
        beforeLaunch: async () => signal.throwIfAborted(),
        onLaunch: async () => {},
        onOutput: (bytes) => {
          tail = (tail + bytes.toString("utf8")).slice(-OUTPUT_TAIL);
        },
        args: {
          command: req.argv.map(shellQuote).join(" "),
          cwd: req.cwd,
          // the service learns that this sandbox lets Chromium's full build start (core#843)
          env: { ...req.env, [DEVICE_SERVICE_MACH_ENV]: DEVICE_SERVICE_MACH_CHROMIUM },
          timeoutMs: SERVICE_TIME_LIMIT_MS,
          maxOutputBytes: 65536,
        },
      };
      // the start's signal bounds the launch only; the service outlives it
      const ctl = new AbortController();
      const onAbort = () => ctl.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const worker = await o.startWorker(request, ctl.signal);
        await worker.ready;
        const exited = worker.completion.then(
          (r) => ({ code: (r as ExecResult).exitCode }),
          () => ({ code: null }),
        );
        return {
          exited,
          async stop(graceMs) {
            await worker.cancel("Device service stopped", graceMs).catch(() => ctl.abort());
            await exited;
          },
          output: () => tail,
        };
      } catch (error) {
        ctl.abort();
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
