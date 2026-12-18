import { describe, expect, it } from "vitest";
import { PgBorrowQueue } from "../../src/extensions/isolated/pg-multiplexer.js";

interface Borrow {
  orgId: string;
  principal: string;
  name: string;
}

/**
 * A pool of `size` backends on the real queue: a borrow takes a free backend or waits, and a
 * released backend goes to the next waiting borrow, as the multiplexer's release does.
 */
function pool(size: number) {
  const queue = new PgBorrowQueue<Borrow>();
  const holders: (Borrow | undefined)[] = Array.from({ length: size });
  const served: string[] = [];
  return {
    queue,
    served,
    borrow(orgId: string, principal: string, name: string): Borrow {
      const borrow = { orgId, principal, name };
      const free = holders.indexOf(undefined);
      if (free >= 0) {
        holders[free] = borrow;
        served.push(name);
      } else queue.push(borrow);
      return borrow;
    },
    /** The transaction on backend `index` ends: the backend goes to the next waiting borrow. */
    release(index: number) {
      const next = queue.shift();
      holders[index] = next;
      if (next) served.push(next.name);
    },
  };
}

describe("PostgreSQL borrow queue (#1519)", () => {
  it("serves a member within one rotation behind a heavy principal's queued borrows", () => {
    const p = pool(4);
    for (let index = 0; index < 4; index++) p.borrow("org", "account:heavy", `held-${index}`);
    for (let index = 0; index < 6; index++) p.borrow("org", "account:heavy", `heavy-${index}`);
    p.borrow("org", "account:member", "member");
    // Before #1519 the member waited behind all six heavy borrows of its org.
    p.release(0);
    p.release(1);
    expect(p.served.slice(4)).toEqual(["heavy-0", "member"]);
    p.release(2);
    p.release(3);
    expect(p.served.slice(6)).toEqual(["heavy-1", "heavy-2"]);
  });

  it("keeps orgs in turn and principals in turn within each org", () => {
    const p = pool(1);
    p.borrow("a", "service", "held");
    p.borrow("a", "account:1", "a1-0");
    p.borrow("a", "account:1", "a1-1");
    p.borrow("a", "account:2", "a2-0");
    p.borrow("b", "account:1", "b1-0");
    p.borrow("b", "account:1", "b1-1");
    for (let index = 0; index < 5; index++) p.release(0);
    // The same account ID in another org is another principal.
    expect(p.served.slice(1)).toEqual(["a1-0", "b1-0", "a2-0", "b1-1", "a1-1"]);
    expect(p.queue.size).toBe(0);
  });

  it("unlinks a cancelled borrow and counts waiters per org for the caps", () => {
    const p = pool(1);
    p.borrow("org", "account:heavy", "held");
    const cancelled = p.borrow("org", "account:heavy", "cancelled");
    p.borrow("org", "account:heavy", "heavy");
    p.borrow("org", "account:member", "member");
    expect(p.queue.count("org")).toBe(3);
    p.queue.remove(cancelled);
    // Removing twice changes nothing.
    p.queue.remove(cancelled);
    expect(p.queue.count("org")).toBe(2);
    expect(p.queue.size).toBe(2);
    p.release(0);
    p.release(0);
    expect(p.served).toEqual(["held", "heavy", "member"]);
    p.release(0);
    expect(p.served).toHaveLength(3);
    expect(p.queue.count("org")).toBe(0);
  });

  it("hands every waiter back once when the pool closes", () => {
    const p = pool(1);
    p.borrow("a", "account:1", "held");
    p.borrow("a", "account:1", "x");
    p.borrow("a", "account:2", "y");
    p.borrow("b", "service", "z");
    expect(
      p.queue
        .drain()
        .map(({ name }) => name)
        .sort(),
    ).toEqual(["x", "y", "z"]);
    expect(p.queue.size).toBe(0);
    expect(p.queue.shift()).toBeUndefined();
    expect(p.queue.drain()).toEqual([]);
  });
});
