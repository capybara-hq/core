import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Duplex, PassThrough } from "node:stream";
import type { PackageFileDigests } from "../../package-files.js";
import type { ExtensionSandbox } from "../backend.js";
import type { LaunchPriority, SandboxClass } from "../engine-admission.js";
import {
  CONTAINER_ID,
  EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
  OWNER_ID,
  SHA256,
} from "../engine-policy.js";
import { checkEngine, deadline, Engine, SANDBOX_OWNER, verifiedPath } from "./engine.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxError,
  ExtensionSandboxUnconfirmedCleanupError,
} from "./errors.js";
import { demultiplex, listenForLane } from "./lane-socket.js";
import { stagePackage } from "./staging.js";

export interface ExtensionSandboxOptions {
  /** The extension host incarnation shared by all its lanes. */
  session?: string;
  /** The private restricted HTTP Engine API proxy origin. */
  engineUrl: string;
  /** The operator-reviewed, preloaded immutable image digest or image ID. */
  image: string;
  /** The verified package tree at the same absolute path on the daemon host. */
  packageRoot: string;
  /**
   * The reviewed package's file digests, from its verified archive and held outside the cache:
   * the tree at `packageRoot` must match them exactly ({@link stagePackage}).
   */
  packageFiles: PackageFileDigests;
  stagingDir: string;
  sandboxId: string;
  /** Omit on metadata and read-only setup-check lanes. */
  postgresSocket?: string;
  /** The lane's class: the guard sizes the sandbox for it. */
  laneClass: SandboxClass;
  /** `demand` for a start work waits on, `prewarm` for a warm-up: the guard serves demand first. */
  priority: LaunchPriority;
  /** Cancels admission only. The supervisor owns the resulting sandbox lifetime. */
  signal?: AbortSignal;
}

function resolvePostgresPort(options: ExtensionSandboxOptions): string | undefined {
  if (!options.postgresSocket) return undefined;
  const port = /^\.pg-[a-f0-9-]{36}\.([1-9][0-9]{0,4})$/.exec(
    basename(options.postgresSocket),
  )?.[1];
  if (
    !port ||
    Number(port) > 65535 ||
    options.postgresSocket !== join(options.stagingDir, `.pg-${options.sandboxId}.${port}`)
  )
    throw new ExtensionSandboxError("Invalid isolated PostgreSQL staging socket");
  return port;
}

async function bootstrapSandboxTransport(
  engine: Engine,
  name: string,
  transport: Duplex,
  listener: Awaited<ReturnType<typeof listenForLane>>,
  signal: AbortSignal | undefined,
): Promise<ExtensionSandbox> {
  const stderr = new PassThrough();
  const stop = new AbortController();
  const startup = deadline(signal);
  const abortStartup = () => transport.destroy();
  const disconnect = () => {
    stop.abort();
    startup.removeEventListener("abort", abortStartup);
    listener.close();
    transport.destroy();
  };
  transport.on("close", () => stop.abort());
  const exited = demultiplex(transport, stderr, stop.signal)
    .catch(() => transport.destroy())
    .then(() => {
      stderr.end();
      disconnect();
    });
  startup.addEventListener("abort", abortStartup, { once: true });
  if (startup.aborted) abortStartup();
  else listener.bootstrap(transport);
  const socket = await listener.socket;
  startup.removeEventListener("abort", abortStartup);
  if (socket instanceof ExtensionSandboxError) throw socket;
  // Keep attach diagnostics available to the lane even if PID 1 exited before authentication.
  const rpc = socket ?? new PassThrough().destroy();
  if (socket && !transport.destroyed && !socket.destroyed) {
    socket.once("close", disconnect);
  } else {
    disconnect();
  }
  let removal: Promise<void> | undefined;
  return {
    input: rpc,
    output: rpc,
    stderr,
    exited,
    engineRequests: engine.requests,
    close: () => {
      disconnect();
      removal ??= engine.remove(name).catch((error: unknown) => {
        // A transport disconnection does not confirm removal. Keep the same identity for retry.
        removal = undefined;
        throw error;
      });
      return removal;
    },
  };
}

/** Starts the container and authenticates its RPC socket over the startup attachment. */
export async function startExtensionSandbox(
  options: ExtensionSandboxOptions,
): Promise<ExtensionSandbox> {
  if (!SHA256.test(options.image))
    throw new ExtensionSandboxError("The isolated runtime image must be pinned by SHA-256");
  if (options.signal?.aborted)
    throw new ExtensionSandboxError("Extension sandbox admission was cancelled");
  const engine = new Engine(options.engineUrl);
  if (!OWNER_ID.test(options.sandboxId))
    throw new ExtensionSandboxError("Invalid isolated sandbox identity");
  const name = `capybara-extension-${options.sandboxId}`;
  const staging = await verifiedPath(options.stagingDir, "directory");
  const path = join(staging, `${name}.tgz`);
  const port = resolvePostgresPort(options);
  const digest = await stagePackage(
    await verifiedPath(options.packageRoot, "directory"),
    path,
    options.packageFiles,
  );
  let launching = false;
  let channel: Duplex | undefined;
  let lane: Awaited<ReturnType<typeof listenForLane>> | undefined;
  try {
    await checkEngine(engine, options.image, options.signal);
    lane = await listenForLane(staging, name);
    launching = true;
    const created = await engine.json<{ Id?: string }>(
      "POST",
      `/containers/create?name=${name}`,
      [201],
      {
        digest,
        incarnation: options.session ?? SANDBOX_OWNER,
        class: options.laneClass,
        priority: options.priority,
        ...(port && { postgresPort: port }),
      },
      options.signal,
      // the guard may queue a launch for a slot (up to 5 s) before it creates and starts it
      EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
    );
    if (!created?.Id || !CONTAINER_ID.test(created.Id))
      throw new ExtensionSandboxError("The Docker daemon did not create a valid sandbox");
    channel = await engine.attach(created.Id, options.signal);
    return await bootstrapSandboxTransport(engine, name, channel, lane, options.signal);
  } catch (error) {
    lane?.close();
    channel?.destroy();
    if (!launching || error instanceof ExtensionSandboxCapacityError) throw error;
    try {
      await engine.remove(name);
    } catch {
      throw new ExtensionSandboxUnconfirmedCleanupError(() => engine.remove(name));
    }
    throw error;
  } finally {
    await lane?.forgetStage().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
  }
}
