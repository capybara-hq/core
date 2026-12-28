import { isDeepStrictEqual } from "node:util";
import {
  type DeviceServiceStatus,
  parseServiceNetworkSnapshot,
  type SandboxHandle,
  type ServiceNetworkRoute,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { networkDeliveryAuthority, WORKER_AUTHORITY } from "./device-call-authority.js";
import { type DeviceServiceMethods, SandboxService } from "./sandbox.service.js";
import { type BrowserCall, ServiceNetworkAuthority } from "./service-network-authority.js";
import { NetworkLedger, type Owner } from "./service-network-ledger.js";
import {
  boundedInputs,
  buildReplacement,
  type Decisions,
  exactRoute,
  NETWORK_IDLE_MS,
  type NetworkRow,
  type Replacement,
  unavailable,
  wireScope,
} from "./service-network-snapshot.js";
import {
  NETWORK_DISPATCH_MIN_MS,
  NETWORK_JOB_MS,
  NETWORK_PREPARE_MS,
  NETWORK_SYNC_MS,
} from "./service-network-timing.js";
import { BROWSER_SERVICE, type ServiceNetworkJob } from "./service-networks.js";

function stored(row: NetworkRow): Replacement {
  const { epoch, service, scopes } = row;
  return {
    machineId: row.machine_id,
    epoch,
    provenance: row.provenance,
    scopes,
    snapshot: parseServiceNetworkSnapshot({
      epoch,
      service,
      revision: Number(row.revision),
      expiresAt: row.expires_at.getTime(),
      scopes: scopes.map(wireScope),
    }),
  };
}

function identity(grant: string | undefined, status: DeviceServiceStatus | undefined) {
  return grant &&
    status?.name === BROWSER_SERVICE &&
    status.state === "running" &&
    status.filesDigest
    ? JSON.stringify([grant, status.filesDigest, status.startedAt])
    : "";
}

function hasOutstandingPreviousEnrollment(
  row: NetworkRow | undefined,
  who: { machineId: string; epoch: string },
): boolean {
  if (!row) return false;
  if (row.machine_id === who.machineId && row.epoch === who.epoch) return false;
  return Boolean(row.pending || row.scopes.length) && row.expires_at.getTime() > Date.now();
}

function pruneExpiredPriorScopes(row: NetworkRow, prior: Replacement, now: number): void {
  prior.scopes = prior.scopes.filter((s) => {
    const confirmed = row.confirmed.find((c) => c.scopeId === s.scopeId);
    return s.idleExpiresAt > now && (!confirmed || confirmed.idleExpiresAt > now);
  });
}

function collectActiveConversationIds(
  prior: Replacement | undefined,
  same: boolean,
  provenance: string,
  requested: Decisions | undefined,
  now: number,
): Set<string> {
  const activeIds =
    prior && same && provenance && prior.snapshot.expiresAt > now
      ? prior.scopes
          .filter((s) => s.lastUsedAt > now - NETWORK_IDLE_MS)
          .map((s) => s.conversationId)
      : [];
  const ids = new Set(activeIds);
  if (requested?.decisions.length) ids.add(requested.conversationId);
  return ids;
}

function isUnchangedLiveLease(
  call: BrowserCall | undefined,
  row: NetworkRow | undefined,
  same: boolean,
  next: Replacement,
  now: number,
): boolean {
  if (!call || !row || !same || row.pending) return false;
  if (row.expires_at.getTime() <= now + 10000) return false;
  if (next.scopes.length !== row.scopes.length) return false;
  return next.scopes.every(
    (s, i) =>
      s.scopeId === row.scopes[i]?.scopeId &&
      s.idleExpiresAt === row.scopes[i]?.idleExpiresAt &&
      isDeepStrictEqual(s.loopbackPorts, row.scopes[i]?.loopbackPorts),
  );
}

type Work = { job: ServiceNetworkJob; dispatchBy: number } | { call: BrowserCall };

@Injectable()
export class ServiceNetworkDelivery {
  constructor(
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(NetworkLedger) private readonly ledger: NetworkLedger,
    @Inject(ServiceNetworkAuthority) private readonly authority: ServiceNetworkAuthority,
    @Inject(SandboxService) private readonly sandbox: SandboxService,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KernelDb) private readonly db: KernelDb,
  ) {}

  /** The caller holds the same service-rules lock used by every sandbox service launch. */
  async ensured(
    call: BrowserCall,
    status: DeviceServiceStatus,
    expectedDigest: string,
    p: DeviceServiceMethods,
    h: SandboxHandle,
    signal: AbortSignal,
  ) {
    if (
      !p.declarations.owner ||
      status.state !== "running" ||
      status.filesDigest !== expectedDigest
    )
      return;
    if (!call.trusted()) throw unavailable();
    if (!call.attended) return;
    await this.replace({ call }, status, p, h, signal);
  }

  /** Never resume or create an instance to deliver a renewal or a retirement. */
  async deliver(job: ServiceNetworkJob) {
    const row = await this.current(job);
    if (!row) return;
    // A failed send must not keep creating fresh lease horizons indefinitely.
    if (row.attempts >= 3 || row.expires_at.getTime() <= Date.now()) {
      await this.ledger.defer(job);
      return;
    }
    const dispatchBy = performance.now() + NETWORK_PREPARE_MS;
    const signal = AbortSignal.timeout(NETWORK_JOB_MS);
    try {
      const current = await this.sandbox.currentInstance(job.deviceId);
      if (!current) return;
      // A retirement (no scopes) is the worker's maintenance, unchanged. A renewal is the narrow
      // owner entry of this job: the owner comes only from the device's own row, and it applies
      // only the grants and scopes recorded in PG (the job carries no call, so no new host).
      // An owner removed or disabled, or a device gone, drops it (no worker fallback).
      const authority =
        row.scopes.length === 0
          ? WORKER_AUTHORITY
          : await networkDeliveryAuthority(this.db, { orgId: row.org_id, deviceId: job.deviceId });
      if (!authority) return;
      await this.sandbox.ifRunning(
        job.deviceId,
        {
          createdAt: current.createdAt,
          ...(row.scopes.length === 0 && { maintenance: true }),
          authority,
        },
        async (p, h, sig) => {
          await this.locks.run(
            `service-rules-${job.deviceId}-${BROWSER_SERVICE}`,
            { ttlMs: 30000, waitMs: 5000, signal: sig },
            async (held) => {
              // abort-any(short): run only while both instance and service leases stand.
              const active = AbortSignal.any([sig, held.lost]);
              const status = await p.serviceStatus?.(h, BROWSER_SERVICE, active);
              await this.replace({ job, dispatchBy }, status, p, h, active);
            },
          );
        },
        signal,
      );
    } finally {
      // A completed stage has already advanced the generation and owns its own retry.
      await this.ledger.defer(job);
    }
  }

  @Transactional({ propagation: "requires_new" })
  private async current(job: ServiceNetworkJob) {
    const row = await this.ledger.locked(job);
    return row?.generation === job.generation ? row : undefined;
  }

  @Transactional({ propagation: "requires_new" })
  private async prepare(work: Work, status: DeviceServiceStatus | undefined, supported: boolean) {
    const call = "call" in work ? work.call : undefined;
    const target = "job" in work ? work.job : work.call;
    const who = await this.authority.enrollment(target);
    if (!who) return;
    const row = await this.ledger.locked(target);
    if ("job" in work && row?.generation !== work.job.generation) return;
    if (call && (!call.trusted() || who.accountId !== call.accountId)) throw unavailable();
    // A replacement machine cannot settle a previous enrollment's outstanding lease.
    if (hasOutstandingPreviousEnrollment(row, who)) throw unavailable();
    const requested = call?.attended
      ? await this.authority.decisions(who, call.conversationId)
      : undefined;
    if (!row?.scopes.length && !row?.pending && !requested?.decisions.length) return;
    if (!supported) throw unavailable();
    const grant = await this.authority.provenance(who.orgId, call?.caller);
    const provenance = identity(grant?.key, status);
    if (call && !provenance) throw unavailable();
    const prior = row && stored(row);
    // The device tombstones at the last published deadline. A lost receipt
    // cannot prove that a later deadline reached it before that cutoff.
    if (row && prior) pruneExpiredPriorScopes(row, prior, Date.now());
    const same =
      Boolean(prior) &&
      prior?.epoch === who.epoch &&
      prior?.machineId === who.machineId &&
      prior?.provenance === provenance;
    // No reattachment to another enrollment or revision. A reviewed ensure is needed
    // to bind a fresh conversation after a roll. Never send hosts to a different digest.
    const ids = collectActiveConversationIds(prior, same, provenance, requested, Date.now());
    const inputs: Decisions[] = [];
    for (const id of ids) {
      inputs.push(
        id === requested?.conversationId ? requested : await this.authority.decisions(who, id),
      );
    }
    const live = boundedInputs(inputs, requested?.conversationId);
    if (grant?.loopback) await this.authority.ports(who, live);
    const next = buildReplacement(
      { ...who, provenance },
      live,
      Date.now(),
      prior,
      requested?.conversationId,
    );
    if (isUnchangedLiveLease(call, row, same, next, Date.now())) return;
    return this.ledger.stage(who, next);
  }

  /** Re-read after the intent commits, then again before accepting the exact receipt.
   * Callback arguments and receipt fields can never identify a device or a grant. */
  private async checked(
    target: Owner | ServiceNetworkJob,
    expected: NetworkRow,
    status: DeviceServiceStatus | undefined,
    call?: BrowserCall,
  ) {
    if (call && !call.trusted()) throw unavailable();
    const who = await this.authority.enrollment(target);
    const row = await this.ledger.locked(target);
    if (
      !who ||
      !row?.pending ||
      row.generation !== expected.generation ||
      row.revision !== expected.revision ||
      row.account_id !== who.accountId ||
      row.machine_id !== who.machineId ||
      row.epoch !== who.epoch ||
      row.expires_at.getTime() <= Date.now()
    )
      throw unavailable();
    if (row.scopes.length) {
      const grant = await this.authority.provenance(who.orgId, call?.caller);
      if (!grant || identity(grant?.key, status) !== row.provenance) throw unavailable();
      const inputs: Decisions[] = [];
      for (const scope of row.scopes) {
        const input = await this.authority.decisions(who, scope.conversationId);
        exactRoute(row.scopes, input);
        inputs.push(input);
      }
      if (grant.loopback) await this.authority.ports(who, inputs);
      const now = Date.now();
      for (const [i, input] of inputs.entries()) {
        const scope = row.scopes[i];
        if (
          !scope ||
          scope.idleExpiresAt <= now ||
          row.confirmed.some((c) => c.scopeId === scope.scopeId && c.idleExpiresAt <= now)
        )
          throw unavailable();
        const expected = row.scopes[i]?.loopbackPorts?.filter((p) => p.expiresAt > now) ?? [];
        if (!isDeepStrictEqual(input.loopbackPorts ?? [], expected)) throw unavailable();
      }
    }
    return row;
  }

  private async replace(
    work: Work,
    status: DeviceServiceStatus | undefined,
    p: DeviceServiceMethods,
    h: SandboxHandle,
    signal: AbortSignal,
  ) {
    const target = "job" in work ? work.job : work.call;
    const call = "call" in work ? work.call : undefined;
    signal.throwIfAborted();
    if ("job" in work && performance.now() > work.dispatchBy) throw unavailable();
    const sync = p.syncServiceNetwork?.bind(p);
    const supported = !!sync && p.declarations.owner && p.declarations.privateHosts === true;
    if (!supported && "job" in work) return;
    const intent = await this.prepare(work, status, supported);
    if (!intent || !sync) return;
    // A provider can observe a revision even if the final admission transaction
    // later rolls back. Commit its audit evidence before allowing any dispatch.
    await this.txHost.run(
      async () => {
        const row = await this.checked(target, intent, status, call);
        await this.ledger.issued(row);
      },
      { propagation: "requires_new" },
    );
    const { pending, active } = await this.txHost.run(
      async () => {
        const row = await this.checked(target, intent, status, call);
        const { snapshot } = stored(row);
        signal.throwIfAborted();
        // A mid-sync abort can stop every Browser context. Refuse before sending
        // if lease acquisition or validation consumed the device's time budget.
        if (
          snapshot.expiresAt - Date.now() < NETWORK_DISPATCH_MIN_MS ||
          ("job" in work && performance.now() > work.dispatchBy)
        )
          throw unavailable();
        // abort-any(short): a single control, also fenced by caller and lock loss.
        const active = AbortSignal.any([signal, AbortSignal.timeout(NETWORK_SYNC_MS)]);
        const pending = runOutsideTransaction(() => sync(h, snapshot, active));
        void pending.catch(() => {});
        return { pending, active };
      },
      { propagation: "requires_new" },
    );
    const receipt = await pending;
    active.throwIfAborted();
    await this.txHost.run(
      async () => {
        const current = await this.checked(target, intent, status, call);
        signal.throwIfAborted();
        await this.ledger.ack(current, receipt);
      },
      { propagation: "requires_new" },
    );
  }

  /** In the final request admission transaction, before dispatch. */
  @Transactional({ propagation: "mandatory" })
  async route(
    call:
      | BrowserCall
      | (Owner & {
          conversationId: string;
          attended: true;
          caller?: never;
          viewerScopeId?: string;
          activity?: boolean;
        }),
  ): Promise<ServiceNetworkRoute | undefined> {
    const who = await this.authority.enrollment(call);
    if (!who) return;
    if (who.accountId !== call.accountId) throw unavailable();
    const row = await this.ledger.locked(call);
    const input = await this.authority.decisions(who, call.conversationId);
    if (!row) return exactRoute([], input);
    const confirmed = row.confirmed.find((s) => s.conversationId === call.conversationId);
    const route = exactRoute(row.scopes, input);
    if (!route && confirmed) throw unavailable();
    if (route) {
      const now = Date.now();
      if (
        row.epoch !== who.epoch ||
        row.machine_id !== who.machineId ||
        row.expires_at.getTime() <= now ||
        !row.confirmed_until ||
        row.confirmed_until.getTime() <= now ||
        confirmed?.scopeId !== route.scopeId ||
        confirmed.idleExpiresAt <= now ||
        (!call.caller &&
          call.viewerScopeId !== undefined &&
          call.viewerScopeId !== route.scopeId) ||
        !row.scopes.some((s) => s.scopeId === route.scopeId && s.lastUsedAt > now - NETWORK_IDLE_MS)
      )
        throw unavailable();
      const grant = await this.authority.provenance(who.orgId, call.caller);
      if ((call.caller && !call.trusted()) || !grant || JSON.parse(row.provenance)[0] !== grant.key)
        throw unavailable();
      // Authority reads may straddle the deadline. Never revive a late input.
      if (confirmed.idleExpiresAt <= Date.now() || row.confirmed_until.getTime() <= Date.now())
        throw unavailable();
      if (call.activity && (call.caller || call.viewerScopeId === route.scopeId))
        await this.ledger.touch(row, route.scopeId);
    }
    return route;
  }
}
