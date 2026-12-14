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
interface Scope {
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
  constructor(
    deviceDir: string,
    private readonly service: string,
    private readonly epoch: () => string,
    private readonly stop: () => void,
  ) {
    this.file = join(deviceDir, "network-fences", service);
  }
  reset(exited = false) {
    if (this.controller.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller.abort();
    const affected = this.pending || this.scopes.size > 0;
    for (const s of this.scopes.values()) s.listener.close();
    this.scopes.clear();
    if (affected && !exited) this.stop();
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
  allows(route: ServiceNetworkRoute) {
    const scope = this.scopes.get(route.conversationId);
    return !!scope?.publication && scope.id === route.scopeId && this.live();
  }
  private watch() {
    clearTimeout(this.timer);
    if (!this.lease || (!this.pending && !this.scopes.size) || !this.live()) return;
    this.timer = setTimeout(
      () => this.watch(),
      Math.max(
        1,
        Math.min(500, this.lease.until - performance.now(), this.lease.expiresAt - Date.now()),
      ),
    ).unref();
  }
  private floor(epoch: string) {
    try {
      const f = JSON.parse(readFileSync(this.file, "utf8"));
      if (
        !Number.isSafeInteger(f.revision) ||
        f.revision < 1 ||
        typeof f.epoch !== "string" ||
        typeof f.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(f.digest)
      )
        invalid();
      return f.epoch === epoch ? f : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return undefined;
    }
  }
  async sync(
    value: ServiceNetworkSnapshot,
    timing: NetworkTiming,
    open: (
      hosts: string[],
      live: () => boolean,
      identity: (authority: string) => AccessIdentity,
    ) => Promise<NetworkProxy>,
    publish: (frame: ServiceNetworkEnvelope, signal: AbortSignal) => Promise<ServiceNetworkAck>,
    dialLoopback?: (port: number) => import("node:net").Socket,
  ): Promise<ServiceNetworkAck> {
    const state = parseServiceNetworkSnapshot(value);
    const { epoch, service, revision, expiresAt, scopes } = state;
    if (
      this.controller.signal.aborted ||
      this.pending ||
      this.service !== service ||
      epoch !== this.epoch()
    )
      invalid();
    const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
    const floor = this.floor(epoch);
    // Stale or conflicting input cannot alter a confirmed lease or its original expiry.
    if (floor && revision <= floor.revision) {
      if (
        revision !== floor.revision ||
        floor.digest !== digest ||
        this.lease?.ack.revision !== revision ||
        !(this.scopes.size ? this.live() : this.valid(this.lease))
      )
        invalid();
      return this.lease.ack;
    }
    const ack = { epoch, service, revision };
    this.pending = true;
    try {
      writePrivate(this.file, JSON.stringify({ ...ack, digest }));
      const { receivedAt, wallAt, transportBoundMs } = timing;
      const budget = expiresAt - wallAt;
      if (
        !Number.isFinite(receivedAt) ||
        receivedAt < 0 ||
        receivedAt > performance.now() ||
        !Number.isSafeInteger(wallAt) ||
        transportBoundMs !== 5000 ||
        budget > SERVICE_NETWORK_MAX_LEASE_MS
      )
        invalid();
      const lease = {
        ack,
        expiresAt,
        until: receivedAt + budget - transportBoundMs,
        clockOffset: wallAt - receivedAt,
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
      for (const [conversationId, current] of this.scopes) {
        const replacement = next.get(conversationId);
        if (replacement?.scopeId === current.id) {
          if (current.hosts !== JSON.stringify([...replacement.hosts].sort())) invalid();
          current.listener.updatePorts(replacement.loopbackPorts ?? [], timing, false);
          continue;
        }
        if (scopes.some((s) => s.scopeId === current.id)) invalid();
        current.listener.close();
        this.scopes.delete(conversationId);
      }
      const frame: ServiceNetworkEnvelope = { ...ack, kind: "network", expiresAt, scopes: [] };
      for (const { conversationId, scopeId, hosts } of scopes) {
        let current = this.scopes.get(conversationId);
        if (!current) {
          const listener = await open(
            hosts,
            () => this.live(),
            (authority) => {
              const scope = this.scopes.get(conversationId);
              if (!scope?.publication || scope.id !== scopeId || !this.live()) invalid();
              const hostIndex = scope.publication.hosts.indexOf(authority);
              if (hostIndex < 0) invalid();
              return { ...scope.publication.ack, scopeId, hostIndex };
            },
          );
          if (!this.live()) {
            listener.close();
            invalid();
          }
          current = {
            listener,
            id: scopeId,
            hosts: JSON.stringify([...hosts].sort()),
          };
          this.scopes.set(conversationId, current);
        }
        frame.scopes.push({ conversationId, scopeId, proxy: current.listener.proxy });
      }
      if (!this.live()) invalid();
      if (dialLoopback && scopes.length) {
        const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5000)]);
        await Promise.all(
          [...this.scopes.values()].map((s) => s.listener.ready(dialLoopback, signal)),
        );
        if (!this.live()) invalid();
      }
      const receipt = parseServiceNetworkAck(await publish(frame, this.controller.signal), ack);
      if (!this.live() || !this.valid(lease)) invalid();
      this.lease = lease;
      for (const [conversation, scope] of this.scopes) {
        scope.listener.updatePorts(next.get(conversation)?.loopbackPorts ?? [], timing, true);
        scope.publication = { ack, hosts: next.get(conversation)?.hosts ?? [] };
      }
      this.pending = false;
      this.watch();
      return receipt;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
}
