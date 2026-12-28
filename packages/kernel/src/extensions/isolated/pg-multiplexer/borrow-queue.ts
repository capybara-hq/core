import type { Backend } from "./backend.js";

export interface PgWaiter {
  orgId: string;
  /** The borrow's principal within its org (`PgLease.principal`). */
  principal: string;
  /** Hands it a backend; false when the borrow already ended (the backend stays the caller's). */
  resolve(backend: Backend): boolean;
  reject(error: Error): void;
}

/**
 * Borrows waiting for a backend, served one org at a time in turn and, inside an org, one
 * principal at a time in turn (#1519): a member's transaction waits at most one turn of each
 * waiting principal of its org, not behind every queued borrow of a heavy one. A borrow is one
 * transaction, so the rotation happens only at transaction boundaries: a held transaction is
 * never interrupted.
 */
export class PgBorrowQueue<W extends Pick<PgWaiter, "orgId" | "principal"> = PgWaiter> {
  /** In serving order: an org that got a backend moves to the end, a principal within its org. */
  private readonly byOrg = new Map<string, { principals: Map<string, W[]>; size: number }>();
  size = 0;

  /** Waiting borrows of `orgId`, or of its `principal` when given. */
  count(orgId: string, principal?: string): number {
    const org = this.byOrg.get(orgId);
    if (principal === undefined) return org?.size ?? 0;
    return org?.principals.get(principal)?.length ?? 0;
  }

  push(waiter: W): void {
    let org = this.byOrg.get(waiter.orgId);
    if (!org) {
      org = { principals: new Map(), size: 0 };
      this.byOrg.set(waiter.orgId, org);
    }
    const list = org.principals.get(waiter.principal);
    if (list) list.push(waiter);
    else org.principals.set(waiter.principal, [waiter]);
    org.size++;
    this.size++;
  }

  remove(waiter: W): void {
    const org = this.byOrg.get(waiter.orgId);
    const list = org?.principals.get(waiter.principal);
    const at = list?.indexOf(waiter) ?? -1;
    if (!org || !list || at < 0) return;
    list.splice(at, 1);
    if (list.length === 0) org.principals.delete(waiter.principal);
    org.size--;
    if (org.size === 0) this.byOrg.delete(waiter.orgId);
    this.size--;
  }

  shift(): W | undefined {
    const first = this.byOrg.entries().next();
    if (first.done) return undefined;
    const [orgId, org] = first.value;
    const next = org.principals.entries().next();
    if (next.done) {
      this.byOrg.delete(orgId);
      return undefined;
    }
    const [principal, list] = next.value;
    const waiter = list.shift();
    org.principals.delete(principal);
    if (list.length > 0) org.principals.set(principal, list);
    org.size--;
    this.byOrg.delete(orgId);
    if (org.size > 0) this.byOrg.set(orgId, org);
    this.size--;
    return waiter;
  }

  drain(): W[] {
    const all = [...this.byOrg.values()].flatMap((org) => [...org.principals.values()].flat());
    this.byOrg.clear();
    this.size = 0;
    return all;
  }
}
