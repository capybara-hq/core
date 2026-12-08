import { createHash } from "node:crypto";

export const EXTENSION_ENGINE_REQUEST_TIMEOUT_MS = 10_000;
export const EXTENSION_ENGINE_CAPACITY_CODE = "extension_sandbox_capacity";
export type ExtensionEngineCapacityKind = "launches" | "vaults";

export function extensionEngineCapacityMessage(kind: ExtensionEngineCapacityKind, limit: number) {
  return kind === "vaults"
    ? `Extension sandbox capacity reached (${limit})`
    : `Concurrent extension sandbox launch capacity reached (${limit})`;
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
export const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const CONTAINER_ID = /^[a-f0-9]{64}$/;
export const SANDBOX_NAME = /^capybara-extension-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const SHA256 = /^sha256:[a-f0-9]{64}$/;
export const POSTGRES_SOCKET = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;

const MEMORY_BYTES = 192 * 1024 * 1024;
const NANO_CPUS = 500_000_000;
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

export function extensionContainerOptions(
  image: string,
  mounts: ReturnType<typeof sandboxBind>[],
  owner: string,
) {
  return {
    Image: image,
    User: SANDBOX_USER,
    Hostname: "extension",
    WorkingDir: SANDBOX_PACKAGE_ROOT,
    Entrypoint: ["/usr/local/bin/node", "/app/sandbox-entry.mjs"],
    Labels: { [SANDBOX_LABEL]: "1", [OWNER_LABEL]: owner },
    Cmd: [],
    Env: [],
    Healthcheck: { Test: ["NONE"] },
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: false,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      AutoRemove: true,
      NetworkMode: "none",
      IpcMode: "none",
      CgroupnsMode: "private",
      ReadonlyRootfs: true,
      Privileged: false,
      Init: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges=true", "seccomp=builtin"],
      Memory: MEMORY_BYTES,
      // Docker counts RAM plus swap. runc 1.1.x with systemd drops the explicit zero
      // difference from the scope (opencontainers/cgroups#74). One byte makes systemd
      // retain MemorySwapMax, while Linux cgroup v2 rounds it down to zero swap pages.
      MemorySwap: MEMORY_BYTES + 1,
      NanoCpus: NANO_CPUS,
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
