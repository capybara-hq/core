import { createHash } from "node:crypto";
import type { GuardCapacity, SandboxClass } from "./engine-admission.js";

export const EXTENSION_ENGINE_REQUEST_TIMEOUT_MS = 10_000;
export const EXTENSION_ENGINE_CAPACITY_CODE = "extension_sandbox_capacity";
/**
 * Why the guard refused a launch for capacity (a 503 `extension_sandbox_capacity` reply with
 * `kind` and `limit`):
 * - `launches`: no concurrent launch slot freed within the guard's wait (5 s). Transient: slots
 *   free as launches finish, so the caller may queue the call again within its deadline.
 * - `sandboxes`: the node's live sandbox count (`maxSandboxes`, keeping other live owners'
 *   floors) is reached. Lasts until sandboxes end.
 * - `budget`: the node's sandbox memory budget (keeping other live owners' floors) has no room
 *   for this class. Lasts until sandboxes end.
 */
export type ExtensionEngineCapacityKind = "launches" | "sandboxes" | "budget";
export const EXTENSION_ENGINE_CAPACITY_KINDS: readonly ExtensionEngineCapacityKind[] = [
  "launches",
  "sandboxes",
  "budget",
];

/** `limit`: the count for `vaults` and `launches`, bytes for `budget`. */
export function extensionEngineCapacityMessage(kind: ExtensionEngineCapacityKind, limit: number) {
  if (kind === "sandboxes") return `Extension sandbox capacity reached (${limit})`;
  if (kind === "budget")
    return `Extension sandbox memory budget reached (${Math.floor(limit / (1024 * 1024))} MiB)`;
  return `Concurrent extension sandbox launch capacity reached (${limit})`;
}

export const EXTENSION_ENGINE_API = "/v1.44";
export const EXTENSION_ENGINE_OWNER_HEADER = "x-capybara-extension-owner";
export const ATTACH_QUERY = "stream=true&stdin=true&stdout=false&stderr=true";
export const SANDBOX_PACKAGE_ROOT = "/app/extension";
export const SANDBOX_RPC_SOCKET = "/run/extension-rpc.sock";
export const RPC_STAGE_NAME = /^\.rpc-[a-f0-9]{32}$/;

export function rpcStageName(owner: string, name: string): string {
  return `.rpc-${createHash("sha256").update(owner).update(name).digest("hex").slice(0, 32)}`;
}

export const SANDBOX_POSTGRES_DIR = "/run/extension-postgres";
export const SANDBOX_LABEL = "com.capybara.extension-sandbox";
export const OWNER_LABEL = "com.capybara.extension-sandbox.owner";
export const PROXY_OWNER_LABEL = "com.capybara.extension-sandbox.proxy-owner";
/** The sandbox class the guard sized the container for; rebuilds its reservation at startup. */
export const CLASS_LABEL = "com.capybara.extension-sandbox.class";
export const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const CONTAINER_ID = /^[a-f0-9]{64}$/;
export const SANDBOX_NAME = /^capybara-extension-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const SHA256 = /^sha256:[a-f0-9]{64}$/;
export const POSTGRES_SOCKET = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;

const PROCESS_LIMIT = 32;
const FD_LIMIT = 128;
const SANDBOX_USER = "10001:10001";

export function sandboxBind(source: string, target: string) {
  return {
    Type: "bind",
    Source: source,
    Target: target,
    ReadOnly: true,
    BindOptions: { NonRecursive: true, Propagation: "rprivate" },
  };
}

/** The CFS period of a sandbox's CPU limit, in microseconds (#1519). */
export const LANE_CPU_PERIOD_US = 10_000;

/** The smallest CFS quota Linux accepts, in microseconds. */
const MIN_CPU_QUOTA_US = 1_000;

/**
 * The CFS quota per {@link LANE_CPU_PERIOD_US} for `nanoCpus`, rounded down. Throws below the
 * kernel's 1 ms minimum: Docker would read a quota of 0 as no limit (#1519 review L4).
 */
export function laneCpuQuota(nanoCpus: number): number {
  const quota = Math.floor((nanoCpus * LANE_CPU_PERIOD_US) / 1e9);
  if (!Number.isSafeInteger(quota) || quota < MIN_CPU_QUOTA_US)
    throw new Error(`A sandbox CPU quota below ${MIN_CPU_QUOTA_US} µs per period: ${nanoCpus}`);
  return quota;
}

/** The create request of one sandbox of class `cls`, sized by the guard (`resources`). */
export function extensionContainerOptions(
  image: string,
  mounts: ReturnType<typeof sandboxBind>[],
  owner: string,
  cls: SandboxClass,
  capacity: GuardCapacity,
  runtime: EngineRuntime = "userns",
) {
  if (runtime !== "runsc" && runtime !== "userns") throw new Error("Invalid extension runtime");
  const resources = capacity.classes[cls];
  return {
    Image: image,
    User: SANDBOX_USER,
    Hostname: "extension",
    WorkingDir: SANDBOX_PACKAGE_ROOT,
    Entrypoint: ["/usr/local/bin/node", "/app/sandbox-entry.mjs"],
    Labels: { [SANDBOX_LABEL]: "1", [OWNER_LABEL]: owner, [CLASS_LABEL]: cls },
    // Only the guard builds PID 1's arguments. The worker starts with a separate argv and env.
    Cmd: [resources.memoryBytes, resources.nanoCpus, capacity.budgetBytes, capacity.nodeCpus]
      .map(String)
      .concat(runtime === "runsc" ? ["engine-runsc"] : []),
    Env: [],
    Healthcheck: { Test: ["NONE"] },
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: false,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      ...(runtime === "runsc" && { Runtime: "runsc" }),
      AutoRemove: true,
      NetworkMode: "none",
      IpcMode: "none",
      CgroupnsMode: "private",
      ReadonlyRootfs: true,
      Privileged: false,
      Init: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges=true", "seccomp=builtin"],
      Memory: resources.memoryBytes,
      // Docker counts RAM plus swap. runc 1.1.x with systemd drops the explicit zero
      // difference from the scope (opencontainers/cgroups#74). One byte makes systemd
      // retain MemorySwapMax, while Linux cgroup v2 rounds it down to zero swap pages.
      MemorySwap: resources.memoryBytes + 1,
      // The class's CPUs as a CFS quota over a 10 ms period rather than Docker's default 100 ms
      // (`NanoCpus`): a lane that spends its quota early stops for at most the rest of 10 ms,
      // not 100 ms. On the 4.3 reference host 4 of 22 warm tail calls ran in a throttled lane
      // (#1519). The same CPUs; the quota rounds down, never above the class.
      CpuPeriod: LANE_CPU_PERIOD_US,
      CpuQuota: laneCpuQuota(resources.nanoCpus),
      PidsLimit: PROCESS_LIMIT,
      Ulimits: [
        { Name: "nofile", Soft: FD_LIMIT, Hard: FD_LIMIT },
        { Name: "core", Soft: 0, Hard: 0 },
      ],
      LogConfig: { Type: "none" },
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=16777216,mode=1777" },
      Mounts: mounts,
    },
  };
}

export type EngineRuntime = "userns" | "runsc";

export interface EngineInfo {
  ExtensionRuntime?: EngineRuntime;
  Runtimes?: {
    runsc?: { path?: string; runtimeArgs?: string[]; runtimeType?: unknown; options?: unknown };
  };
  OSType?: string;
  CgroupDriver?: string;
  CgroupVersion?: string;
  SecurityOptions?: string[];
  CpuCfsQuota?: boolean;
  CpuCfsPeriod?: boolean;
  MemoryLimit?: boolean;
  SwapLimit?: boolean;
  PidsLimit?: boolean;
}

/** Both profiles require the same resource controllers and Docker's built-in seccomp. */
export function supportsEngineRuntime(
  info: EngineInfo | undefined,
  runtime: EngineRuntime,
): boolean {
  const security = info?.SecurityOptions;
  if (
    info?.OSType !== "linux" ||
    info.CgroupVersion !== "2" ||
    info.CpuCfsQuota !== true ||
    info.CpuCfsPeriod !== true ||
    info.MemoryLimit !== true ||
    info.SwapLimit !== true ||
    info.PidsLimit !== true ||
    !Array.isArray(security) ||
    !security.every((option) => typeof option === "string") ||
    !security.includes("name=seccomp,profile=builtin")
  )
    return false;
  if (runtime === "userns")
    return (
      security.includes("name=userns") ||
      (security.includes("name=rootless") && info.CgroupDriver === "systemd")
    );
  const runsc = info.Runtimes?.runsc;
  return (
    runtime === "runsc" &&
    !security.some((option) => option.split(",").includes("name=selinux")) &&
    typeof runsc?.path === "string" &&
    runsc.path.trim().length > 0 &&
    runsc.runtimeType === undefined &&
    runsc.options === undefined &&
    Array.isArray(runsc.runtimeArgs) &&
    runsc.runtimeArgs.length === 1 &&
    runsc.runtimeArgs[0] === "--oci-seccomp"
  );
}
