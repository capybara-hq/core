import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "../errors.js";
import type { TransactionHost } from "../infra/database/transaction-host.js";
import type { DeviceKubernetesEnrollment } from "../sandbox/kubernetes/enrollment.js";

const unavailable = "Verify the current Kubernetes device enrollment before retrying.";

// A single binding attempt only. The database remains authoritative on reentry.
type Engine = Awaited<ReturnType<DeviceKubernetesEnrollment["current"]>>;
const prepared = new AsyncLocalStorage<{
  orgId: string;
  accountId: string;
  engine: Engine | null;
}>();

class EnrollmentRequired extends ApiError {
  constructor(
    readonly orgId: string,
    readonly accountId: string,
    readonly enrollment: DeviceKubernetesEnrollment,
  ) {
    super("device.unavailable", unavailable);
  }
}

export function requireDeviceEngine(
  orgId: string,
  accountId: string,
  enrollment: DeviceKubernetesEnrollment,
) {
  const proof = prepared.getStore();
  if (!proof) throw new EnrollmentRequired(orgId, accountId, enrollment);
  if (!proof.engine || proof.orgId !== orgId || proof.accountId !== accountId)
    throw new ApiError("device.unavailable", unavailable);
  return proof.engine;
}

// Place outside @Transactional only on rollback-safe database operations. Nested
// calls propagate the request to the owner of the connection. Never replay a send.
export function WithDeviceEnrollment() {
  return (_target: object, _key: string | symbol, descriptor: PropertyDescriptor) => {
    const write = descriptor.value as (...args: unknown[]) => Promise<unknown>;
    descriptor.value = async function (this: { txHost: TransactionHost }, ...args: unknown[]) {
      if (this.txHost.current() || prepared.getStore()) return write.apply(this, args);
      try {
        return await write.apply(this, args);
      } catch (error) {
        if (!(error instanceof EnrollmentRequired)) throw error;
        const { orgId, accountId, enrollment } = error;
        let engine: Engine | null;
        try {
          engine = await enrollment.current(AbortSignal.timeout(30000));
        } catch {
          // A peer may have bound the run while this replica was outside
          // the transaction. Refuse only if the locked retry still needs us.
          engine = null;
        }
        return prepared.run({ orgId, accountId, engine }, () => write.apply(this, args));
      }
    };
  };
}
