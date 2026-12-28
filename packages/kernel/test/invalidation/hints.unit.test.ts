import { describe, expect, it } from "vitest";
import { publishConversationState } from "../../src/invalidation/audiences.js";
import {
  acctTopic,
  HINT_KINDS,
  Hint,
  hintFrame,
  type InvalidationTopic,
  orgCapsTopic,
  orgRoleTopic,
  PLATFORM_ADMINS_TOPIC,
  PLATFORM_CAPS_TOPIC,
  parseHint,
  roleTopicRoles,
  streamTopics,
  type TopicRole,
} from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";

/** Account invalidation hints: kind-only schema, topic builders and the role-topic sets. */

describe("hint schema", () => {
  it("accepts every kind and nothing but the kind", () => {
    for (const kind of HINT_KINDS) expect(parseHint({ kind })).toEqual({ kind });
  });

  it("rejects extra fields, unknown kinds and non-objects", () => {
    for (const bad of [
      { kind: "inbox", orgId: "o1" },
      { kind: "conversation-state", conversationId: "c1" },
      { kind: "conversation-read", seq: 1 },
      { kind: "requests", id: "r1" },
      { kind: "inbox", count: 3 },
      { kind: "nope" },
      {},
      "inbox",
      null,
    ]) {
      expect(parseHint(bad)).toBeUndefined();
      expect(Hint.safeParse(bad).success).toBe(false);
    }
  });

  it("refuses an extra field at publish, before anything reaches the bus", async () => {
    const published: unknown[] = [];
    const hints = new InvalidationHints(
      { publish: async (_t, p) => void published.push(p) },
      { warn() {} },
    );
    const forged = { kind: "inbox", orgId: "o2" } as unknown as Hint;
    await expect(hints.publish([acctTopic("a1")], forged)).rejects.toThrow();
    expect(() => hints.publishAfterCommit([acctTopic("a1")], forged)).toThrow();
    expect(published).toEqual([]);
  });

  it("routes conversation changes only to the owner's account after commit", () => {
    const queued: unknown[] = [];
    publishConversationState(
      {
        publishAfterCommit: (topics, hint) => void queued.push([topics, hint]),
      },
      "a1",
    );
    expect(queued).toEqual([[["acct.a1"], { kind: "conversation-state" }]]);
  });

  it.each(["conversation-state", "conversation-read"] as const)(
    "refuses %s on shared or malformed topics before publishing",
    async (kind) => {
      const published: unknown[] = [];
      const hints = new InvalidationHints(
        { publish: async (t, p) => void published.push([t, p]) },
        { warn() {} },
      );
      const hint = { kind };
      for (const topic of [
        orgRoleTopic("o1", "member"),
        orgCapsTopic("o1"),
        PLATFORM_ADMINS_TOPIC,
        PLATFORM_CAPS_TOPIC,
        "acct." as InvalidationTopic,
        "acct.a1.other" as InvalidationTopic,
      ]) {
        const topics = [acctTopic("a1"), topic];
        expect(() => hints.publishAfterCommit(topics, hint)).toThrow();
        await expect(hints.publish(topics, hint)).rejects.toThrow();
      }
      await hints.publish([acctTopic("a1"), acctTopic("a1")], hint);
      expect(published).toEqual([["acct.a1", hint]]);
    },
  );

  it("publishes the bare kind once per topic and swallows bus failures", async () => {
    const published: [string, unknown][] = [];
    const warned: unknown[] = [];
    const hints = new InvalidationHints(
      {
        publish: async (t, p) => {
          if (t === orgCapsTopic("o1")) throw new Error("redis down");
          published.push([t, p]);
        },
      },
      { warn: (m) => void warned.push(m) },
    );
    await hints.publish([acctTopic("a1"), acctTopic("a1"), orgCapsTopic("o1")], {
      kind: "capabilities",
    });
    expect(published).toEqual([["acct.a1", { kind: "capabilities" }]]);
    expect(warned).toEqual(["invalidation hint publish failed"]);
  });

  it("publishes nothing and fails nothing without a bus (the Redis-free CLI)", async () => {
    const warned: unknown[] = [];
    const hints = new InvalidationHints(undefined, { warn: (m) => void warned.push(m) });
    await expect(hints.publish([acctTopic("a1")], { kind: "inbox" })).resolves.toBeUndefined();
    // outside a transaction the after-commit publish runs at once: still a no-op
    expect(() => hints.publishAfterCommit([acctTopic("a1")], { kind: "inbox" })).not.toThrow();
    // a bad hint is still a programming error, bus or not
    const forged = { kind: "inbox", orgId: "o1" } as unknown as Hint;
    expect(() => hints.publishAfterCommit([acctTopic("a1")], forged)).toThrow();
    expect(warned).toEqual([]);
  });

  it("frames a hint as event: hint with the kind only", () => {
    expect(hintFrame({ kind: "requests" })).toBe('event: hint\ndata: {"kind":"requests"}\n\n');
  });
});

describe("topic builders", () => {
  it("builds the four families", () => {
    expect(acctTopic("acc_1")).toBe("acct.acc_1");
    expect(orgRoleTopic("org-1", "admin")).toBe("org-role.org-1.admin");
    expect(orgCapsTopic("org-1")).toBe("org-caps.org-1");
    expect(PLATFORM_CAPS_TOPIC).toBe("platform-caps");
    expect(PLATFORM_ADMINS_TOPIC).toBe("platform-admins");
  });

  it("refuses ids that could spell another topic, and roles without a topic", () => {
    expect(() => acctTopic("a1.x")).toThrow();
    expect(() => acctTopic("")).toThrow();
    expect(() => orgRoleTopic("o1.admin", "member")).toThrow();
    expect(() => orgRoleTopic("o1", "guest" as TopicRole)).toThrow();
    expect(() => orgRoleTopic("o1", "superadmin" as TopicRole)).toThrow();
    expect(() => orgCapsTopic("o1 o2")).toThrow();
    expect(() => acctTopic({ toString: () => "a1" } as unknown as string)).toThrow();
  });

  it("role-topic sets: guest none, member, admin, owner cumulative", () => {
    expect(roleTopicRoles("guest")).toEqual([]);
    expect(roleTopicRoles("member")).toEqual(["member"]);
    expect(roleTopicRoles("admin")).toEqual(["member", "admin"]);
    expect(roleTopicRoles("owner")).toEqual(["member", "admin", "owner"]);
  });
});

describe("stream topics", () => {
  const id = { accountId: "a1", orgId: "o1", superAdmin: false };

  it("a guest gets only its account topic", () => {
    expect(streamTopics({ ...id, role: "guest" })).toEqual(["acct.a1"]);
  });

  it("a member gets the member role topic and the org and platform caps topics", () => {
    expect(streamTopics({ ...id, role: "member" })).toEqual([
      "acct.a1",
      "org-role.o1.member",
      "org-caps.o1",
      "platform-caps",
    ]);
  });

  it("an admin and an owner get every role topic at or below theirs", () => {
    expect(streamTopics({ ...id, role: "admin" })).toEqual([
      "acct.a1",
      "org-role.o1.member",
      "org-role.o1.admin",
      "org-caps.o1",
      "platform-caps",
    ]);
    expect(streamTopics({ ...id, role: "owner" })).toEqual([
      "acct.a1",
      "org-role.o1.member",
      "org-role.o1.admin",
      "org-role.o1.owner",
      "org-caps.o1",
      "platform-caps",
    ]);
  });

  it("a super admin also gets platform-admins, whatever its org role", () => {
    expect(streamTopics({ ...id, role: "guest", superAdmin: true })).toEqual([
      "acct.a1",
      "platform-admins",
    ]);
  });

  it("refuses a role that is not an org role", () => {
    expect(() => streamTopics({ ...id, role: "root" as "owner" })).toThrow();
  });
});
