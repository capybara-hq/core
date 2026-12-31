import { parseLocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { type ReadPermit, readBudget } from "../../../dial-in/gateway/session-read-exchange.js";
import type { ConnectionContext } from "../../../dial-in/gateway/types.js";
import type { ExtensionPointServing } from "../../../extensions/point-serving.js";
import { currentScope } from "../../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../../infra/database/transaction-host.js";
import { type LinkedSignal, linkSignals } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { type LocalReadBinding, revalidateLocalReadBinding } from "./local-read-binding.js";
import { claimLocalReadPermit, type LocalReadRoute } from "./local-read-permit.js";
import { type LocalReadSlot, lockPendingLocalRead } from "./local-read-slot.js";
import { prepareGatewayReadGuard } from "./local-reads.js";

type Host = Parameters<typeof claimLocalReadPermit>[0] & {
  transactions: TransactionHost;
  points: Pick<ExtensionPointServing, "pinLocalRead">;
};

export function independent(orgId: string) {
  const scope = currentScope();
  return !currentStore() && scope?.kind === "org" && scope.orgId === orgId;
}

// The caller can stop waiting before a pooled connection or row lock is
// available. Recheck after admission and before commit. Preserve shorter
// database limits. PG 17+ also provides a whole-transaction timer.
export function boundedTransaction<T>(
  host: Host,
  signal: AbortSignal,
  remaining: () => number,
  action: () => Promise<T>,
) {
  function budget() {
    const ms = remaining();
    if (signal.aborted || !(ms > 0)) throw new Error("Local read cancelled");
    return ms;
  }
  return host.transactions.run(async () => {
    const ms = budget();
    const limits = await sql`
      select set_config(name, least(${ms}::int, nullif(setting::int, 0))::text, true)
      from pg_settings where name in ('lock_timeout', 'statement_timeout', 'transaction_timeout')
    `.execute(host.db.db);
    if (limits.rows.length < 2) throw new Error("Local read limits unavailable");
    budget();
    const value = await action();
    budget();
    return value;
  });
}

async function stillCurrent(host: Host, slot: LocalReadSlot, binding: LocalReadBinding) {
  const { db, actor, authority } = host;
  const pending = await lockPendingLocalRead(db, slot, authority, actor);
  if (!pending || !(await revalidateLocalReadBinding(db, slot, binding))) return false;
  const row = await db
    .selectFrom("conversation_local_read_slots")
    .select("request_id")
    .where("org_id", "=", slot.orgId)
    .where(pending)
    .where("permit_digest", "=", "spent")
    .executeTakeFirst();
  return !!row;
}

function project(
  slot: LocalReadSlot,
  route: LocalReadRoute,
  binding: LocalReadBinding,
  remainingMs: number,
) {
  const { orgId, accountId, deviceId, conversationId, method, requestId, expiresAt } = slot;
  const { treeId, turnId, agent, mode, modeDigest, root, cwd, model, effort } = binding;
  const { placementId, digest, launchId, readConnectionId } = route.ready;
  return parseLocalSessionReadRequest({
    kind: "read",
    orgId,
    accountId,
    deviceId,
    conversationId,
    method,
    requestId,
    expiresAt,
    treeId,
    turnId,
    agent,
    mode,
    modeDigest,
    root,
    cwd,
    model,
    effort,
    placementId,
    digest,
    launchId,
    readConnectionId,
    remainingMs,
  });
}

async function authorize(
  host: Host,
  slot: LocalReadSlot,
  binding: LocalReadBinding,
  signal: AbortSignal,
  policy: Omit<ReadPermit, "remaining">,
  live: () => boolean,
  remaining: () => number,
): Promise<ReadPermit | undefined> {
  const serving = await prepareGatewayReadGuard(
    host.points,
    slot.orgId,
    binding.grant,
    slot.method,
    signal,
  );
  if (!serving) return;
  const check = () => live() && serving.check() && live();
  return {
    signal,
    remaining,
    transitMs: policy.transitMs,
    check,
    async confirm(abort) {
      if (!check() || (await policy.confirm(abort)) !== true || abort.aborted || !check())
        return false;
      if (!(await serving.confirm(abort)) || abort.aborted || !check()) return false;
      return (
        (await boundedTransaction(host, abort, remaining, () =>
          stillCurrent(host, slot, binding),
        )) && check()
      );
    },
  };
}

function once(life: LinkedSignal, live: () => boolean, verify: () => Promise<boolean>) {
  let used = false;
  return async () => {
    if (used) return false;
    used = true;
    try {
      return live() && (await verify()) && live();
    } catch {
      return false;
    } finally {
      life.abort();
    }
  };
}

// The authenticated gateway supplies the org scope and a mandatory serving
// policy. Never follow a replacement registration or retry an uncertain claim.
export function captureLocalReadGateway(
  conn: Pick<ConnectionContext, "identity" | "sessionReads">,
) {
  const lane = conn.sessionReads;
  const source = lane?.snapshot();
  if (!source) return;
  const { machineId, orgId, accountId, deviceId } = conn.identity;
  const { connectionId, epoch, consentRevision, ready } = source;
  const route = Object.freeze({ machineId, connectionId, epoch, consentRevision, ready });
  return Object.freeze({
    route,
    current: source.current,
    live: () => conn.sessionReads === lane && lane?.snapshot()?.ready === ready,
    async dispatch(
      context: Host,
      reservation: LocalReadSlot,
      key: string,
      remainingMs: number,
      caller: ReadPermit,
    ) {
      const start = performance.now();
      const wall = Date.now();
      const slot = Object.freeze({ ...reservation });
      const host = { ...context };
      const { transitMs, signal } = caller;
      const policy = {
        transitMs,
        signal,
        check: caller.check.bind(caller),
        confirm: caller.confirm.bind(caller),
      };
      if (
        slot.orgId !== orgId ||
        slot.accountId !== accountId ||
        slot.deviceId !== deviceId ||
        !Number.isSafeInteger(remainingMs) ||
        remainingMs > 5000 ||
        !Number.isSafeInteger(transitMs) ||
        transitMs <= 0 ||
        remainingMs <= transitMs
      )
        return;
      const remaining = readBudget(
        { remainingMs, expiresAt: slot.expiresAt },
        start,
        wall,
        caller.remaining.bind(caller),
      );
      const initial = remaining();
      if (!(initial > transitMs)) return;
      const life = linkSignals([signal]);
      life.deadline(initial);
      const active = () =>
        !life.signal.aborted &&
        independent(orgId) &&
        conn.sessionReads === lane &&
        lane?.snapshot()?.ready === ready &&
        remaining() > 0;
      const live = () => active() && policy.check() === true && active();
      let retained = false;
      try {
        if (!live() || !(await untilAborted(source.current(), life.signal)) || !live()) return;
        const binding = await untilAborted(
          boundedTransaction(host, life.signal, remaining, () =>
            claimLocalReadPermit(host, slot, route, key),
          ),
          life.signal,
        );
        if (!binding || !live()) return;
        const access = await untilAborted(
          authorize(host, slot, binding, life.signal, policy, live, remaining),
          life.signal,
        );
        if (!access?.check()) return;
        const request = project(slot, route, binding, remaining());
        if (!request) return;
        const reply = await source.read(request, access);
        if (!reply || !access.check()) return;
        retained = reply.result.revision !== null;
        return { result: reply.result, check: once(life, access.check, reply.check) };
      } catch {
        // A failed check cannot authorize fallback or another attempt.
      } finally {
        if (!retained) life.abort();
      }
    },
  });
}
