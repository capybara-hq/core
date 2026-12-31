import { type ReadPermit, readBudget } from "../../../dial-in/gateway/session-read-exchange.js";
import { linkSignals } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { boundedTransaction, captureLocalReadGateway, independent } from "./local-read-gateway.js";
import { type LocalReadSlot, lockPendingLocalRead } from "./local-read-slot.js";

type Socket = Parameters<typeof captureLocalReadGateway>[0];
type Gateway = NonNullable<ReturnType<typeof captureLocalReadGateway>>;
type Host = Parameters<Gateway["dispatch"]>[0];

async function unissued(host: Host, slot: LocalReadSlot) {
  const { db, authority, actor } = host;
  const pending = await lockPendingLocalRead(db, slot, authority, actor);
  if (!pending) return false;
  const row = await db
    .selectFrom("conversation_local_read_slots")
    .select("request_id")
    .where("org_id", "=", slot.orgId)
    .where(pending)
    .where("permit_digest", "is", null)
    .executeTakeFirst();
  return !!row;
}

// Only the authenticated internal hop may ask for a route. Recheck the owner
// before consulting the local socket registry and again after the lease wait.
// A successful open exposes no raw lane, connection or reusable authorization.
export async function openLocalReadHolder(
  lookup: (deviceId: string) => Socket | undefined,
  context: Host,
  reservation: LocalReadSlot,
  remainingMs: number,
  caller: ReadPermit,
) {
  const slot = Object.freeze({ ...reservation });
  const host = { ...context };
  const { deviceId, orgId, accountId } = slot;
  const { signal, transitMs } = caller;
  if (
    !Number.isSafeInteger(remainingMs) ||
    remainingMs > 5000 ||
    !Number.isSafeInteger(transitMs) ||
    transitMs <= 0 ||
    remainingMs <= transitMs ||
    !independent(orgId)
  )
    return;
  const remaining = readBudget(
    { remainingMs, expiresAt: slot.expiresAt },
    performance.now(),
    Date.now(),
    caller.remaining.bind(caller),
  );
  const initial = remaining();
  if (!(initial > transitMs)) return;
  const life = linkSignals([signal]);
  life.deadline(initial);
  const close = () => life.abort();
  const active = () => !life.signal.aborted && independent(orgId) && remaining() > transitMs;
  const check = caller.check.bind(caller);
  const confirm = caller.confirm.bind(caller);
  const current = () => active() && check() === true && active();
  const valid = async () =>
    current() &&
    (await untilAborted(confirm(life.signal), life.signal)) === true &&
    current() &&
    (await untilAborted(
      boundedTransaction(host, life.signal, remaining, () => unissued(host, slot)),
      life.signal,
    )) &&
    current();
  let retained = false;
  try {
    if (!(await valid()) || !current()) return;
    const socket = lookup(deviceId);
    if (
      !socket ||
      socket.identity.orgId !== orgId ||
      socket.identity.accountId !== accountId ||
      socket.identity.deviceId !== deviceId
    )
      return;
    const gateway = captureLocalReadGateway(socket);
    if (!gateway) return;
    const live = () => current() && lookup(deviceId) === socket && gateway.live();
    if (
      !live() ||
      !(await untilAborted(gateway.current(), life.signal)) ||
      !live() ||
      !(await valid()) ||
      !live()
    )
      return;
    let used = false;
    retained = true;
    return Object.freeze({
      route: gateway.route,
      close,
      async dispatch(key: string) {
        if (used) return;
        used = true;
        let checking = false;
        try {
          if (!live()) return;
          const reply = await gateway.dispatch(host, slot, key, remaining(), {
            signal: life.signal,
            remaining,
            transitMs,
            check: live,
            confirm,
          });
          if (!reply || !live()) return;
          checking = reply.result.revision !== null;
          return Object.freeze({
            result: reply.result,
            check: finishOnce(reply.check, live, close),
          });
        } catch {
          return;
        } finally {
          if (!checking) close();
        }
      },
    });
  } catch {
    return;
  } finally {
    if (!retained) close();
  }
}

// A pending verification must not keep the observation or goal text alive.
function finishOnce(verify: () => Promise<boolean>, live: () => boolean, close: () => void) {
  let used = false;
  return async () => {
    if (used) return false;
    used = true;
    try {
      return live() && (await verify()) && live();
    } catch {
      return false;
    } finally {
      close();
    }
  };
}
