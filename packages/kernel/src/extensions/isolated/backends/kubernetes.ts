import { createHash, randomUUID } from "node:crypto";
import type { SandboxClusterConfig } from "../../../config/schema.js";
import { KubernetesClient } from "../../../kubernetes/client.js";
import { KubernetesError } from "../../../kubernetes/errors.js";
import { loadInClusterConnection } from "../../../kubernetes/in-cluster.js";
import type { OwnerReference, Pod, PodManifest } from "../../../kubernetes/types.js";
import type {
  ExtensionSandbox,
  SandboxBackend,
  SandboxProbe,
  SandboxStartOptions,
} from "../backend.js";
import { listenLink } from "../link/listener.js";
import type { LaneLink } from "../link/streams.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxError,
  ExtensionSandboxUnconfirmedCleanupError,
  reviewedArchive,
} from "../sandbox.js";
import { ReplicaLease, removePod, sweepSandboxes, terminal } from "./ownership.js";
import { assertSandboxPod, buildSandboxPod } from "./pod-builder.js";
import { SandboxQuota } from "./quota.js";

interface Options {
  config: SandboxClusterConfig;
  image: string;
  session: string;
  probe?: () => Promise<SandboxProbe>;
  connect?: () => Promise<KubernetesClient>;
  listen?: typeof listenLink;
  archive?: typeof reviewedArchive;
}
type Listener = Awaited<ReturnType<typeof listenLink>>;
interface Session {
  signal: AbortSignal;
  listener: Listener;
  lease: ReplicaLease;
  owner: OwnerReference;
}
const unavailable = () => new ExtensionSandboxError("Kubernetes sandbox unavailable");
const busy = () =>
  new ExtensionSandboxCapacityError("Kubernetes sandbox launch capacity exhausted", "launches");
function launchError(error: unknown) {
  if (error instanceof ExtensionSandboxError) return error;
  if (error instanceof KubernetesError && error.kind === "forbidden") {
    const message = error.details?.message ?? error.message;
    if (/exceeded quota:/i.test(message))
      return new ExtensionSandboxCapacityError(
        "Kubernetes sandbox quota exhausted",
        /\bpods\s*[=:]/.test(message) ? "sandboxes" : "budget",
      );
  }
  return unavailable();
}

export class KubernetesBackend implements SandboxBackend {
  readonly kind = "kubernetes";
  private clientPromise: Promise<KubernetesClient> | undefined;
  private starting: Promise<Session> | undefined;
  private retiring: Promise<void> = Promise.resolve();
  private shutdown = new AbortController();
  private quota?: SandboxQuota;
  private launches = 0;
  private windowStart = 0;
  private count = 0;
  constructor(private options: Options) {}
  client() {
    this.clientPromise ??= (
      this.options.connect?.() ?? loadInClusterConnection().then((c) => new KubernetesClient(c))
    ).catch((error) => {
      this.clientPromise = undefined;
      throw error;
    });
    return this.clientPromise;
  }
  async probe(): Promise<SandboxProbe> {
    try {
      if (!this.shutdown.signal.aborted && this.options.probe) return await this.options.probe();
    } catch {
      /* Report a fixed message without API credentials. */
    }
    return {
      ok: false,
      check: "api_access",
      message: "Kubernetes isolation readiness unavailable",
    };
  }
  capacity() {
    this.quota ??= new SandboxQuota(this.options.config, () => this.client());
    return this.quota;
  }
  async sweep(signal?: AbortSignal) {
    if (!this.shutdown.signal.aborted)
      await sweepSandboxes(await this.client(), this.options.config.namespace, signal);
  }
  stop() {
    this.quota?.stop();
  }
  async endSession() {
    this.stop();
    this.shutdown.abort();
    try {
      const session = await this.starting;
      await this.retiring;
      if (session)
        try {
          await session.listener.close();
        } finally {
          await session.lease.close();
        }
    } finally {
      await (await this.clientPromise)?.close();
    }
  }
  private async begin(client: KubernetesClient) {
    const {
      config: { namespace, podIp: host, linkPort: port },
    } = this.options;
    await this.retiring;
    this.shutdown.signal.throwIfAborted();
    const authority = new AbortController();
    const listener = await (this.options.listen ?? listenLink)({ client, namespace, host, port });
    const lease = new ReplicaLease(client, namespace, randomUUID(), () => {
      authority.abort();
      this.retiring = listener.close();
      this.starting = undefined;
    });
    try {
      return { listener, lease, signal: authority.signal, owner: await lease.acquire() };
    } catch (error) {
      await listener.close();
      throw error;
    }
  }
  probeSession(client: KubernetesClient) {
    this.starting ??= this.begin(client).catch((error) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }
  async start(lane: SandboxStartOptions): Promise<ExtensionSandbox> {
    const { config, session } = this.options;
    if (session !== lane.session || this.shutdown.signal.aborted || lane.signal?.aborted)
      throw unavailable();
    // Bound both concurrent work (including staging) and bursts of quickly rejected creates.
    const now = performance.now();
    if (now - this.windowStart >= 1000) {
      this.count = 0;
      this.windowStart = now;
    }
    if (
      this.launches >= config.maxConcurrentLaunches ||
      this.count >= 2 * config.maxConcurrentLaunches
    )
      throw busy();
    this.count++;
    this.launches++;
    try {
      if (!(await this.probe()).ok || this.shutdown.signal.aborted || lane.signal?.aborted)
        throw unavailable();
      const client = await this.client();
      const runtime = await client.runtimeClasses.get(config.runtimeClass, { signal: lane.signal });
      if (this.shutdown.signal.aborted || lane.signal?.aborted || runtime.handler !== "runsc")
        throw unavailable();
      const { listener, owner, signal: authority } = await this.probeSession(client);
      const archive = await (this.options.archive ?? reviewedArchive)(
        lane.package.root,
        lane.package.files,
      );
      const digest = createHash("sha256").update(archive).digest("hex");
      const pod = buildSandboxPod(
        config,
        this.options.image,
        owner,
        lane,
        listener.fingerprint,
        digest,
      );
      // abort-any(rare): one composite admission signal per sandbox launch.
      const signal = AbortSignal.any([
        authority,
        this.shutdown.signal,
        ...(lane.signal ? [lane.signal] : []),
      ]);
      signal.throwIfAborted();
      return await this.launch(client, pod, listener, lane, archive, signal);
    } catch (error) {
      throw launchError(error);
    } finally {
      this.launches--;
    }
  }
  private async launch(
    client: KubernetesClient,
    manifest: PodManifest,
    listener: Listener,
    lane: SandboxStartOptions,
    archive: Buffer,
    signal: AbortSignal,
  ): Promise<ExtensionSandbox> {
    const { namespace, launchWaitMs } = this.options.config;
    const name = manifest.metadata.name;
    let pod: Pod;
    try {
      // Once sent, let the client's bounded POST finish even after cancellation.
      // A successful response supplies the exact UID to remove below.
      pod = await client.pods.create(namespace, manifest);
    } catch (error) {
      // A lost response may leave a pod under a live Lease. Recover only this exact owner and lane.
      if (error instanceof KubernetesError && error.status !== undefined && error.status < 500)
        throw error;
      // The existing removal queue retries with backoff. A 404 immediately after
      // a lost response can precede persistence, even under a live owner.
      const reconcileUntil = Date.now() + 60000;
      const owner = manifest.metadata.ownerReferences?.[0];
      const laneId = lane.sandboxId;
      const recover = async () => {
        let found: Pod;
        try {
          found = await client.pods.get(namespace, name);
        } catch (e) {
          if (
            e instanceof KubernetesError &&
            e.kind === "not_found" &&
            Date.now() >= reconcileUntil
          )
            return;
          throw e;
        }
        if (
          found.metadata.name === name &&
          owner &&
          found.metadata.ownerReferences?.some(
            (o) =>
              o.uid === owner.uid &&
              o.name === owner.name &&
              o.kind === owner.kind &&
              o.apiVersion === owner.apiVersion,
          ) &&
          found.metadata.labels?.["capybara.dev/lane"] === laneId
        )
          await removePod(client, namespace, name, found.metadata.uid);
      };
      try {
        await recover();
      } catch {
        throw new ExtensionSandboxUnconfirmedCleanupError(recover);
      }
      throw error;
    }
    const uid = pod.metadata.uid;
    const watch = new AbortController();
    let link: LaneLink | undefined;
    let removal: Promise<void> | undefined;
    const fence = () => {
      if (!watch.signal.aborted) {
        watch.abort();
        link?.destroy();
      }
    };
    const close = () => {
      fence();
      removal ??= removePod(client, namespace, name, uid).catch(() => {
        removal = undefined;
        throw new ExtensionSandboxUnconfirmedCleanupError(close);
      });
      return removal;
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      signal.throwIfAborted();
      assertSandboxPod(manifest, pod);
      link = listener.register({
        lane: lane.sandboxId,
        podName: name,
        podUid: uid,
        archive,
        postgres: lane.postgres,
      });
      const active = link;
      signal.addEventListener("abort", fence, { once: true });
      let running!: () => void;
      const scheduled = new Promise<void>((resolve) => {
        running = resolve;
      });
      let fail!: (error: Error) => void;
      const failed = new Promise<never>((_, reject) => {
        fail = reject;
      });
      timer = setTimeout(() => fail(busy()), launchWaitMs);
      const monitor = async () => {
        for await (const event of client.pods.watch(namespace, {
          signal: watch.signal,
          labelSelector: `capybara.dev/lane=${lane.sandboxId}`,
        })) {
          if (event.type === "BOOKMARK") continue;
          const current =
            event.type === "RESET" ? event.items.find((p) => p.metadata.uid === uid) : event.object;
          if (
            !current ||
            current.metadata.uid !== uid ||
            event.type === "DELETED" ||
            terminal(current)
          )
            break;
          assertSandboxPod(manifest, current);
          if (current.status?.phase === "Running" && current.spec.nodeName) running();
        }
      };
      watch.signal.addEventListener("abort", () => fail(unavailable()), { once: true });
      void active.exited.then(() => {
        watch.abort();
        fail(unavailable());
      });
      void monitor()
        .catch(() => {})
        .finally(() => {
          if (!watch.signal.aborted) fence();
        });
      await Promise.race([scheduled, failed]);
      clearTimeout(timer);
      timer = setTimeout(() => fail(unavailable()), 30000);
      const transport = await Promise.race([active.ready, failed]);
      if (!transport || signal.aborted || watch.signal.aborted) throw unavailable();
      return {
        input: transport.rpc,
        output: transport.rpc,
        stderr: transport.stderr,
        exited: active.exited,
        close,
      };
    } catch (error) {
      await close();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", fence);
    }
  }
}
