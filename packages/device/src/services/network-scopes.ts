import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseServiceNetworkAck,
  parseServiceNetworkSnapshot,
  SERVICE_NETWORK_MAX_LEASE_MS,
  type ServiceNetworkAck,
  type ServiceNetworkEnvelope,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import { writePrivate } from "../state.js";
import type { AccessIdentity } from "./network-access.js";
import type { NetworkProxy } from "./network-proxy.js";

export interface NetworkTiming {
  receivedAt: number;
  wallAt: number;
  transportBoundMs: number;
}
const MAX_IDLE_MS = 30 * 60_000;
// Per service and enrollment. Never evict a retired ID to make room.
const MAX_IDS = 16384;
interface Idle {
  issued: number;
  wall: number;
  until: number;
}
interface Fence extends ServiceNetworkAck {
  digest: string;
  // Only absolute cutoffs survive restart. A zero wall cutoff permanently retires an ID.
  history: Record<string, [number, number]>;
}
function remaining(d: Idle) {
  return Math.min(d.wall - Date.now(), d.until - performance.now());
}
function deadline(
  issued: number,
  timing: NetworkTiming,
  prior?: [number, number],
  old?: Idle,
): Idle {
  const { receivedAt, wallAt } = timing;
  const wall = Math.min(
    issued,
    wallAt + MAX_IDLE_MS,
    prior && issued <= prior[0] ? prior[1] : Infinity,
  );
  const until = Math.min(
    receivedAt + (wall - wallAt),
    old && issued <= old.issued ? old.until : Infinity,
  );
  return { issued, wall, until };
}
interface Scope {
  idle: Idle;
  id: string;
  publication?: { ack: ServiceNetworkAck; hosts: string[] };
  hosts: string;
  listener: NetworkProxy;
}
interface Lease {
  ack: ServiceNetworkAck;
  expiresAt: number;
  until: number;
  clockOffset: number;
}
function invalid(): never {
  throw Error("Stale or invalid service network authority");
}

/** A single sandbox process generation. The supervisor serializes sync calls, while
 * loss/exit can interrupt any await. Only a fence survives the process, never credentials. */
export class NetworkScopes {
  private readonly file: string;
  private readonly scopes = new Map<string, Scope>();
  private readonly controller = new AbortController();
  private lease?: Lease;
  private timer: NodeJS.Timeout | undefined;
  private pending = false;
  private confirmedRevision = 0;
  constructor(
    deviceDir: string,
    private readonly service: string,
    private readonly epoch: () => string,
    private readonly stop: () => void,
  ) {
    this.file = join(deviceDir, "network-fences", service);
  }
  reset(exited = false) {
    this.abortGeneration(!exited && (this.pending || this.scopes.size > 0));
  }
  private abortGeneration(stop: boolean) {
    if (this.controller.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller.abort();
    for (const s of this.scopes.values()) s.listener.close();
    this.scopes.clear();
    if (stop) this.stop();
  }
  private valid(l: Lease) {
    try {
      return (
        !this.controller.signal.aborted &&
        Math.abs(Date.now() - performance.now() - l.clockOffset) <= 50 &&
        Date.now() < l.expiresAt &&
        performance.now() < l.until &&
        this.epoch() === l.ack.epoch
      );
    } catch {
      return false;
    }
  }
  private live() {
    if (this.lease && this.valid(this.lease)) return true;
    this.reset();
    return false;
  }
  private pruneIdle(expired: string[] = []) {
    for (const [conversation, scope] of this.scopes) {
      if (remaining(scope.idle) > 0) continue;
      scope.listener.close();
      this.scopes.delete(conversation);
      expired.push(scope.id);
    }
    if (!expired.length) return;
    try {
      const fence = this.floor(this.epoch());
      if (!fence || fence.revision !== this.lease?.ack.revision) invalid();
      for (const id of expired) fence.history[id] = [0, 0];
      writePrivate(this.file, JSON.stringify(fence));
    } catch {
      // The removed listener counts even if it was the last one in the map.
      this.abortGeneration(true);
    }
  }
  private refuseBeforePublication(): never {
    // Nothing has reached the daemon. Keep withdrawals and narrowed deadlines
    // in force, but discard every listener without a confirmed binding.
    if (!this.live()) invalid();
    for (const [conversation, scope] of this.scopes) {
      if (scope.publication) continue;
      scope.listener.close();
      this.scopes.delete(conversation);
    }
    this.pending = false;
    this.watch();
    invalid();
  }
  private active(conversation: string, id: string) {
    this.pruneIdle();
    return this.scopes.get(conversation)?.id === id && this.live();
  }
  allows(route: ServiceNetworkRoute) {
    const scope = this.scopes.get(route.conversationId);
    return !!scope?.publication && this.active(route.conversationId, route.scopeId);
  }
  private watch() {
    clearTimeout(this.timer);
    this.pruneIdle();
    if (!this.lease || (!this.pending && !this.scopes.size) || !this.live()) return;
    this.timer = setTimeout(
      () => this.watch(),
      Math.max(
        1,
        Math.min(
          500,
          ...[...this.scopes.values()].map((s) => remaining(s.idle)),
          this.lease.until - performance.now(),
          this.lease.expiresAt - Date.now(),
        ),
      ),
    ).unref();
  }
  private floor(epoch: string): Fence | undefined {
    try {
      const f = JSON.parse(readFileSync(this.file, "utf8")) as Fence;
      if (
        !Number.isSafeInteger(f.revision) ||
        f.revision < 1 ||
        typeof f.epoch !== "string" ||
        typeof f.digest !== "string" ||
        f.service !== this.service ||
        !f.history ||
        typeof f.history !== "object" ||
        Array.isArray(f.history) ||
        Object.keys(f.history).length > MAX_IDS ||
        Object.entries(f.history).some(
          ([id, d]) =>
            !/^[0-9a-f-]{36}$/.test(id) ||
            !Array.isArray(d) ||
            d.length !== 2 ||
            !d.every((v) => Number.isSafeInteger(v) && v >= 0),
        ) ||
        !/^[a-f0-9]{64}$/.test(f.digest)
      )
        invalid();
      return f.epoch === epoch ? f : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return undefined;
    }
  }
  private assertTiming(timing: NetworkTiming, expiresAt: number): number {
    const { receivedAt, wallAt, transportBoundMs } = timing;
    const budget = expiresAt - wallAt;
    if (
      !Number.isFinite(receivedAt) ||
      receivedAt < 0 ||
      receivedAt > performance.now() ||
      !Number.isSafeInteger(wallAt) ||
      wallAt <= 0 ||
      transportBoundMs !== 5000 ||
      budget > SERVICE_NETWORK_MAX_LEASE_MS
    ) {
      invalid();
    }
    return budget;
  }

  private computeScopeDeadlines(
    scopes: ServiceNetworkSnapshot["scopes"],
    timing: NetworkTiming,
    history: Record<string, [number, number]>,
  ) {
    const currentIds = new Set(scopes.map((s) => s.scopeId));
    for (const id of Object.keys(history)) if (!currentIds.has(id)) history[id] = [0, 0];
    const deadlines = new Map<string, Idle>();
    const continuing = new Set<string>();
    let refused = false;
    for (const { conversationId, scopeId, idleExpiresAt } of scopes) {
      const prior = history[scopeId];
      const current = this.scopes.get(conversationId);
      const old = current?.id === scopeId ? current.idle : undefined;
      const d = deadline(idleExpiresAt, timing, prior, old);
      if (old) continuing.add(scopeId);
      if ((prior && prior[1] <= Date.now()) || remaining(d) <= 0) {
        // Apply withdrawals even when another binding prevents publication.
        history[scopeId] = [0, 0];
        refused = true;
        continue;
      }
      deadlines.set(scopeId, d);
      // Do not persist an extension before exact daemon confirmation.
      history[scopeId] = prior && prior[1] < d.wall ? prior : [d.issued, d.wall];
    }
    return { deadlines, continuing, refused };
  }

  private reconcileExistingScopes(
    scopes: ServiceNetworkSnapshot["scopes"],
    next: Map<string, ServiceNetworkSnapshot["scopes"][number]>,
    deadlines: Map<string, Idle>,
    timing: NetworkTiming,
  ): void {
    for (const [conversationId, current] of this.scopes) {
      const replacement = next.get(conversationId);
      if (replacement?.scopeId === current.id) {
        if (current.hosts !== JSON.stringify([...replacement.hosts].sort())) invalid();
        const d = deadlines.get(current.id);
        if (!d) {
          current.listener.close();
          this.scopes.delete(conversationId);
          continue;
        }
        current.idle = {
          issued: current.idle.issued,
          wall: Math.min(d.wall, current.idle.wall),
          until: Math.min(d.until, current.idle.until),
        };
        current.listener.updatePorts(replacement.loopbackPorts ?? [], timing, false);
        continue;
      }
      if (scopes.some((s) => s.scopeId === current.id)) invalid();
      current.listener.close();
      this.scopes.delete(conversationId);
    }
  }

  private async openScopeListener(
    conversationId: string,
    scopeId: string,
    hosts: string[],
    idle: Idle,
    continuing: ReadonlySet<string>,
    open: (
      hosts: string[],
      live: () => boolean,
      identity: (authority: string) => AccessIdentity,
    ) => Promise<NetworkProxy>,
  ): Promise<Scope> {
    // A timer or an earlier await may have retired this very binding.
    if (continuing.has(scopeId)) this.refuseBeforePublication();
    // Only an observed idle rejection can excuse an open failure. A
    // failed runtime or guard must still fence the entire generation.
    let idleRejected = false;
    let current: Scope | undefined;
    const live = () => {
      if (current) return this.active(conversationId, scopeId);
      if (!this.live()) return false;
      if (remaining(idle) <= 0) idleRejected = true;
      return !idleRejected;
    };
    const refuseOpening = (): never => {
      if (!this.live()) invalid();
      // No listener was registered for this ID, so explicitly retire it.
      this.pruneIdle([scopeId]);
      this.refuseBeforePublication();
    };
    let listener: NetworkProxy;
    try {
      listener = await open(hosts, live, (authority) => {
        const scope = this.scopes.get(conversationId);
        if (!scope?.publication || !this.active(conversationId, scopeId)) invalid();
        const hostIndex = scope.publication.hosts.indexOf(authority);
        if (hostIndex < 0) invalid();
        return { ...scope.publication.ack, scopeId, hostIndex };
      });
    } catch (error) {
      if (idleRejected) refuseOpening();
      throw error;
    }
    if (!live()) {
      listener.close();
      refuseOpening();
    }
    current = {
      listener,
      idle,
      id: scopeId,
      hosts: JSON.stringify([...hosts].sort()),
    };
    this.scopes.set(conversationId, current);
    return current;
  }

  private async probeScopesReady(
    dialLoopback: (port: number) => import("node:net").Socket,
  ): Promise<void> {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5000)]);
    const probing = [...this.scopes.entries()];
    // An expired listener can reject its own challenge. Settle all probes
    // before reusing the survivors and require each live listener to pass.
    const results = await Promise.allSettled(
      probing.map(([, s]) => s.listener.ready(dialLoopback, signal)),
    );
    this.pruneIdle();
    if (!this.live()) invalid();
    for (const [i, [conversation, scope]] of probing.entries()) {
      if (results[i]?.status !== "fulfilled" && this.scopes.get(conversation) === scope) invalid();
    }
  }

  private commitPublishedScopes(
    lease: Lease,
    ack: ServiceNetworkAck,
    deadlines: Map<string, Idle>,
    history: Record<string, [number, number]>,
    fence: Fence,
    next: Map<string, ServiceNetworkSnapshot["scopes"][number]>,
    timing: NetworkTiming,
    expectedCount: number,
  ): void {
    this.pruneIdle();
    if (!this.live() || !this.valid(lease) || this.scopes.size !== expectedCount) invalid();
    let extended = false;
    for (const [id, d] of deadlines) {
      if (history[id]?.[0] !== d.issued || history[id]?.[1] !== d.wall) {
        history[id] = [d.issued, d.wall];
        extended = true;
      }
    }
    if (extended) writePrivate(this.file, JSON.stringify(fence));
    this.pruneIdle();
    if (!this.live() || this.scopes.size !== expectedCount) invalid();
    this.lease = lease;
    for (const [conversation, scope] of this.scopes) {
      const idle = deadlines.get(scope.id);
      if (!idle || remaining(idle) <= 0) invalid();
      scope.idle = idle;
      scope.listener.updatePorts(next.get(conversation)?.loopbackPorts ?? [], timing, true);
      scope.publication = { ack, hosts: next.get(conversation)?.hosts ?? [] };
    }
    this.pending = false;
    this.watch();
    if (!this.live() || this.scopes.size !== expectedCount) invalid();
  }

  private checkFloorReplay(
    floor: Fence | undefined,
    revision: number,
    digest: string,
    scopesLength: number,
  ): ServiceNetworkAck | undefined {
    // Stale or conflicting input cannot alter a confirmed lease or its original expiry.
    if (!floor || revision > floor.revision) return undefined;
    if (
      revision !== floor.revision ||
      floor.digest !== digest ||
      revision !== this.confirmedRevision ||
      scopesLength !== this.scopes.size ||
      this.lease?.ack.revision !== revision ||
      !(this.scopes.size ? this.live() : this.valid(this.lease))
    ) {
      invalid();
    }
    return this.lease.ack;
  }

  private async buildNetworkFrame(
    scopes: ServiceNetworkSnapshot["scopes"],
    ack: ServiceNetworkAck,
    expiresAt: number,
    history: Record<string, [number, number]>,
    timing: NetworkTiming,
    continuing: ReadonlySet<string>,
    open: (
      hosts: string[],
      live: () => boolean,
      identity: (authority: string) => AccessIdentity,
    ) => Promise<NetworkProxy>,
  ): Promise<ServiceNetworkEnvelope> {
    const frame: ServiceNetworkEnvelope = { ...ack, kind: "network", expiresAt, scopes: [] };
    for (const { conversationId, scopeId, hosts, idleExpiresAt } of scopes) {
      // A new daemon may be confirming an extension of an existing ID.
      // Its persisted earlier cutoff still applies throughout this handshake.
      const prior = history[scopeId];
      if (!prior) invalid();
      const idle = deadline(prior[0], timing, prior);
      const current =
        this.scopes.get(conversationId) ??
        (await this.openScopeListener(conversationId, scopeId, hosts, idle, continuing, open));
      frame.scopes.push({
        conversationId,
        scopeId,
        idleExpiresAt,
        proxy: current.listener.proxy,
      });
    }
    return frame;
  }

  async sync(
    value: ServiceNetworkSnapshot,
    timing: NetworkTiming,
    open: (
      hosts: string[],
      live: () => boolean,
      identity: (authority: string) => AccessIdentity,
    ) => Promise<NetworkProxy>,
    publish: (
      frame: ServiceNetworkEnvelope,
      signal: AbortSignal,
      beforeSend: () => void,
    ) => Promise<ServiceNetworkAck>,
    dialLoopback?: (port: number) => import("node:net").Socket,
  ): Promise<ServiceNetworkAck> {
    const state = parseServiceNetworkSnapshot(value);
    const { epoch, service, revision, expiresAt, scopes } = state;
    if (
      this.controller.signal.aborted ||
      this.pending ||
      this.service !== service ||
      epoch !== this.epoch()
    ) {
      invalid();
    }
    this.pruneIdle();
    if (this.controller.signal.aborted) invalid();
    const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
    const floor = this.floor(epoch);
    const replayAck = this.checkFloorReplay(floor, revision, digest, scopes.length);
    if (replayAck) return replayAck;
    const budget = this.assertTiming(timing, expiresAt);
    const ack = { epoch, service, revision };
    const history = floor?.history ?? {};
    const { deadlines, continuing, refused } = this.computeScopeDeadlines(scopes, timing, history);
    if (Object.keys(history).length > MAX_IDS) {
      this.reset();
      invalid();
    }
    const fence: Fence = { ...ack, digest, history };
    this.pending = true;
    try {
      writePrivate(this.file, JSON.stringify(fence));
      const lease: Lease = {
        ack,
        expiresAt,
        until: timing.receivedAt + budget - timing.transportBoundMs,
        clockOffset: timing.wallAt - timing.receivedAt,
      };
      if (!this.valid(lease) || (this.scopes.size && !this.live())) invalid();
      // Keep the earlier deadline in force until the daemon confirms renewal.
      const old = this.scopes.size ? this.lease : undefined;
      this.lease = old
        ? {
            ack,
            expiresAt: Math.min(old.expiresAt, expiresAt),
            until: Math.min(old.until, lease.until),
            clockOffset: old.clockOffset,
          }
        : lease;
      this.watch();
      const next = new Map(scopes.map((s) => [s.conversationId, s]));
      this.reconcileExistingScopes(scopes, next, deadlines, timing);
      if (refused) this.refuseBeforePublication();
      const frame = await this.buildNetworkFrame(
        scopes,
        ack,
        expiresAt,
        history,
        timing,
        continuing,
        open,
      );
      this.watch();
      if (!this.live()) invalid();
      if (this.scopes.size !== scopes.length) this.refuseBeforePublication();
      if (dialLoopback && scopes.length) await this.probeScopesReady(dialLoopback);
      const beforeSend = () => {
        this.pruneIdle();
        if (!this.live()) invalid();
        if (this.scopes.size !== scopes.length) this.refuseBeforePublication();
      };
      beforeSend();
      const receipt = parseServiceNetworkAck(
        await publish(frame, this.controller.signal, beforeSend),
        ack,
      );
      this.commitPublishedScopes(
        lease,
        ack,
        deadlines,
        history,
        fence,
        next,
        timing,
        scopes.length,
      );
      this.confirmedRevision = revision;
      return receipt;
    } catch (error) {
      if (this.pending) this.reset();
      throw error;
    }
  }
}
