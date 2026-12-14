import { describe, expect, it } from "vitest";
import {
  FairQueue,
  type FairRequest,
  fairnessKey,
} from "../../src/extensions/isolated/fair-queue.js";

const limits = {
  maxQueued: 64,
  maxQueuedPerOrg: 16,
  maxQueuedPerPrincipal: 8,
  maxUnaryPerPrincipal: 8,
  maxStreamsPerPrincipal: 16,
};

function request(
  orgId: string,
  accountId: string,
  conversationId: string,
  admit: () => boolean,
  weight?: number,
): FairRequest {
  return {
    ...fairnessKey(orgId, { accountId, conversationId }),
    work: "unary",
    policy: weight === undefined ? undefined : { weight },
    admit,
  };
}

describe("isolated fair queue", () => {
  it("gives each organization its weight and rotates principals and conversations within it", () => {
    const queue = new FairQueue();
    const order: string[] = [];
    const add = (org: string, member: string, thread: string, label: string, weight?: number) => {
      queue.add(
        request(
          org,
          member,
          thread,
          () => {
            order.push(label);
            return true;
          },
          weight,
        ),
      );
    };
    add("a", "1", "x", "ax1", 2);
    add("a", "1", "x", "ax2", 2);
    add("a", "1", "y", "ay", 2);
    add("a", "2", "z", "az", 2);
    add("b", "1", "x", "b1");
    add("b", "1", "x", "b2");
    while (queue.admitNext()) {}
    expect(order).toEqual(["ax1", "az", "b1", "ay", "ax2", "b2"]);
    expect(queue.size).toBe(0);
  });

  it("rotates an organization once its credit crosses zero", () => {
    const queue = new FairQueue();
    const admitted: string[] = [];
    const add = (org: string, weight: number) =>
      queue.add(
        request(
          org,
          "member",
          "thread",
          () => {
            admitted.push(org);
            return true;
          },
          weight,
        ),
      );
    add("a", 1.5);
    add("a", 1.5);
    add("a", 1.5);
    add("b", 1);
    while (queue.admitNext()) {}
    expect(admitted).toEqual(["a", "a", "b", "a"]);
  });

  it("bounds unidentified callers, counts independent work kinds and applies a contended share", () => {
    const queue = new FairQueue();
    const service = { ...fairnessKey("a"), work: "unary" as const, policy: undefined };
    const releases = Array.from({ length: 8 }, () => queue.reserve(service));
    expect(queue.blockedBy(service, limits, 12)).toBe("principal");
    expect(queue.blockedBy({ ...service, work: "stream" }, limits, 12)).toBeUndefined();
    const waiting = request("b", "actor", "thread", () => false);
    const remove = queue.add(waiting);
    const member = { ...service, ...fairnessKey("a", { accountId: "member" }) };
    expect(queue.blockedBy(member, limits, 12)).toBe("org");
    remove();
    expect(queue.blockedBy(member, limits, 12)).toBeUndefined();
    for (const release of releases) {
      release();
      release();
    }
    expect(queue.blockedBy(service, limits, 12)).toBeUndefined();
  });

  it("uses the updated org share for new reservations", () => {
    const queue = new FairQueue();
    const active = request("a", "first", "thread", () => true);
    const next = request("a", "second", "thread", () => true, 2);
    const release = queue.reserve(active);
    const remove = queue.add(request("b", "other", "thread", () => false));

    expect(queue.blockedBy({ ...next, policy: { weight: 2, maxShare: 0.25 } }, limits, 4)).toBe(
      "org",
    );
    expect(
      queue.blockedBy({ ...next, policy: { weight: 2, maxShare: 0.5 } }, limits, 4),
    ).toBeUndefined();

    remove();
    release();
  });

  it("enforces queue caps independently of invocation group and ignores a blocked conversation", () => {
    const queue = new FairQueue();
    const blocked = request("a", "actor", "x", () => false);
    const remove = queue.add(blocked);
    expect(queue.isFull(blocked, { ...limits, maxQueuedPerPrincipal: 1 })).toBe(true);
    const other = request("a", "actor", "y", () => true);
    queue.add(other);
    expect(queue.admitNext()).toBe(true);
    expect(queue.admitNext()).toBe(false);
    remove();
    expect(queue.size).toBe(0);
  });
});

it("shares a stream ceiling across conversations but keeps org and replica boundaries", () => {
  const queue = new FairQueue();
  const stream = (accountId?: string, org = "a") => ({
    ...fairnessKey(org, { accountId, conversationId: "root" }),
    work: "stream" as const,
    policy: undefined,
  });
  for (const id of ["one", undefined]) {
    const releases = Array.from({ length: 16 }, () => queue.reserve(stream(id)));
    expect(queue.blockedBy({ ...stream(id), conversation: "other" }, limits, 32)).toBe("principal");
    expect(queue.blockedBy(stream("two"), limits, 32)).toBeUndefined();
    expect(queue.blockedBy({ ...stream("two"), policy: { maxShare: 0.5 } }, limits, 32)).toBe(
      "org",
    );
    expect(queue.blockedBy(stream(id, "b"), limits, 32)).toBeUndefined();
    expect(new FairQueue().blockedBy(stream(id), limits, 32)).toBeUndefined();
    for (const release of releases) release();
    expect(queue.blockedBy(stream(id), limits, 32)).toBeUndefined();
  }
});
