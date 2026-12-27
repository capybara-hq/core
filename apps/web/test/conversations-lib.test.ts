// @vitest-environment jsdom
// The loaders as the browser calls them (on the server, apiFetch goes through the server transport).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveConversation,
  type ConversationGroup,
  deleteConversation,
  listConversationGroups,
  listConversations,
  postMessage,
  serializeFirstMessage,
  submitFirstMessage,
} from "../src/lib/conversations";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stubFetch(body: unknown, status = 200): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(input)}${init?.body ? ` ${init.body}` : ""}`);
      return status === 204 ? new Response(null, { status }) : json(status, body);
    }),
  );
  return urls;
}

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllGlobals());

const GROUP: ConversationGroup = {
  key: "ag 1",
  location: { kind: "unbound" },
  total: 2,
  next: "c1.100",
  canNew: false,
  latestAt: "2026-10-26T12:20:00.000Z",
  conversations: [
    {
      id: "c1",
      orgId: "o/1",
      kind: "chat",
      external: null,
      agent: {
        id: "ag 1",
        name: "研究助手",
        profile: { avatar: null, updatedAt: "2026-10-20T06:32:00.000Z" },
      },
      agentId: "ag 1",
      title: null,
      titleSource: null,
      deviceId: null,
      activity: null,
      lastSeq: 0,
      createdAt: "2026-10-26T12:00:00.000Z",
      updatedAt: "2026-10-26T12:20:00.000Z",
    },
  ],
  more: true,
};

describe("listConversationGroups", () => {
  it("GET .../conversations/groups with no query by default", async () => {
    const urls = stubFetch({ groups: [GROUP], next: null });
    const res = await listConversationGroups("o/1");
    expect(urls).toEqual(["GET /api/v1/orgs/o%2F1/conversations/groups"]);
    expect(res).toEqual({ groups: [GROUP], next: null });
  });

  it("encodes perGroup, limit and after", async () => {
    const urls = stubFetch({ groups: [], next: null });
    await listConversationGroups("o1", { perGroup: 3, limit: 10, after: "ag 1&x" });
    expect(urls).toEqual([
      "GET /api/v1/orgs/o1/conversations/groups?perGroup=3&limit=10&after=ag+1%26x",
    ]);
  });
});

describe("listConversations", () => {
  it("filters by agentId and pages with after / limit", async () => {
    const urls = stubFetch({ conversations: GROUP.conversations, next: "c1" });
    const res = await listConversations("o1", { agentId: "ag 1", after: "c0", limit: 20 });
    expect(urls).toEqual(["GET /api/v1/orgs/o1/conversations?agentId=ag+1&after=c0&limit=20"]);
    expect(res.next).toBe("c1");
    expect(res.conversations[0]?.id).toBe("c1");
  });

  it("no options -> no query string", async () => {
    const urls = stubFetch({ conversations: [], next: null });
    await listConversations("o1");
    expect(urls).toEqual(["GET /api/v1/orgs/o1/conversations"]);
  });

  it("withTotal asks the first page for the count, never a later one", async () => {
    const urls = stubFetch({ conversations: [], next: null, total: 0 });
    await listConversations("o1", { limit: 30, withTotal: true });
    await listConversations("o1", { limit: 30, withTotal: true, after: "c9" });
    await listConversations("o1", { limit: 30, withTotal: false });
    expect(urls).toEqual([
      "GET /api/v1/orgs/o1/conversations?limit=30&withTotal=true",
      "GET /api/v1/orgs/o1/conversations?after=c9&limit=30",
      "GET /api/v1/orgs/o1/conversations?limit=30",
    ]);
  });
});

describe("search, state and the archived list", () => {
  it("groups pass q, state and archived=1; archivedCount comes back", async () => {
    const urls = stubFetch({ groups: [], next: null, archivedCount: 2 });
    const res = await listConversationGroups("o1", {
      q: "要点 a",
      state: "running",
      archived: true,
    });
    expect(urls).toEqual([
      "GET /api/v1/orgs/o1/conversations/groups?q=%E8%A6%81%E7%82%B9+a&state=running&archived=1",
    ]);
    expect(res.archivedCount).toBe(2);
  });

  it("an empty or blank q is omitted (the kernel rejects ?q=), state all is omitted", async () => {
    const urls = stubFetch({ conversations: [], next: null });
    await listConversations("o1", { q: "  ", state: "all", archived: false });
    expect(urls).toEqual(["GET /api/v1/orgs/o1/conversations"]);
  });

  it("the list (a group's More) passes the same options", async () => {
    const urls = stubFetch({ conversations: [], next: null });
    await listConversations("o1", { locationKey: "a1", after: "c1.100", q: "x", archived: true });
    expect(urls).toEqual([
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.100&q=x&archived=1",
    ]);
  });
});

describe("row actions", () => {
  it("archiveConversation PATCHes { archived }", async () => {
    const urls = stubFetch({ conversation: GROUP.conversations[0] });
    await archiveConversation("o1", "c 1", true);
    await archiveConversation("o1", "c 1", false);
    expect(urls).toEqual([
      'PATCH /api/v1/orgs/o1/conversations/c%201 {"archived":true}',
      'PATCH /api/v1/orgs/o1/conversations/c%201 {"archived":false}',
    ]);
  });

  it("deleteConversation sends DELETE (204)", async () => {
    const urls = stubFetch(null, 204);
    await deleteConversation("o1", "c1");
    expect(urls).toEqual(["DELETE /api/v1/orgs/o1/conversations/c1"]);
  });
});

describe("message sends carry the browser's time zone and UI language (run context spec §3.4)", () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  afterEach(() => {
    document.documentElement.lang = "";
  });

  it("POST …/messages and the first message of POST /conversations/first-message", async () => {
    document.documentElement.lang = "zh";
    const urls = stubFetch({ event: {}, conversation: {} }, 202);
    await postMessage("o1", "c1", { text: "hi", clientMessageId: "m1" });
    await submitFirstMessage(
      "o1",
      serializeFirstMessage(
        { agentId: "ag1", message: { text: "first" }, permission: { profile: "approve-for-me" } },
        "m2",
      ),
    );
    const bodies = urls.map((u) => JSON.parse(u.slice(u.indexOf("{"))) as Record<string, unknown>);
    expect(bodies[0]).toEqual({ text: "hi", clientMessageId: "m1", timeZone: zone, locale: "zh" });
    expect(bodies[1]).toEqual({
      agentId: "ag1",
      message: { text: "first", clientMessageId: "m2", timeZone: zone, locale: "zh" },
      permission: { profile: "approve-for-me" },
    });
  });

  it("leaves out a language the app does not have", async () => {
    document.documentElement.lang = "fr";
    const urls = stubFetch({ event: {} }, 202);
    await postMessage("o1", "c1", { text: "hi", clientMessageId: "m1" });
    const body = JSON.parse(urls[0]?.slice(urls[0].indexOf("{")) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(body).toEqual({ text: "hi", clientMessageId: "m1", timeZone: zone });
  });
});

describe("the first message: one serialized envelope, sent as stored (atomic first send)", () => {
  afterEach(() => {
    document.documentElement.lang = "";
  });

  it("serializes every field once and submits exactly those bytes, never the legacy create", async () => {
    document.documentElement.lang = "en";
    const body = serializeFirstMessage(
      {
        agentId: "ag 1",
        message: {
          text: "go \uFFFC",
          tokens: [{ type: "resource", connectorId: "k1", uri: "doc://1" }],
          files: ["f1"],
          skill: { name: "triage" },
          model: { provider: "p", model: "m" },
          effort: "high",
        },
        permission: { profile: "full-access", consentScopeRevision: "scope-1" },
        deviceId: "d1",
        project: "core",
      },
      "m1",
    );
    expect(JSON.parse(body)).toEqual({
      agentId: "ag 1",
      message: {
        text: "go \uFFFC",
        clientMessageId: "m1",
        tokens: [{ type: "resource", connectorId: "k1", uri: "doc://1" }],
        files: ["f1"],
        model: { provider: "p", model: "m" },
        effort: "high",
        skill: { name: "triage" },
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: "en",
      },
      deviceId: "d1",
      project: "core",
      permission: { profile: "full-access", consentScopeRevision: "scope-1" },
    });
    // a later language change cannot alter what a retry sends: the bytes are stored
    document.documentElement.lang = "zh";
    const urls = stubFetch({ conversation: {}, event: {} }, 201);
    await submitFirstMessage("o 1", body);
    expect(urls).toEqual([`POST /api/v1/orgs/o%201/conversations/first-message ${body}`]);
  });

  it("a device-less restricted choice omits the device and project", () => {
    const body = JSON.parse(
      serializeFirstMessage(
        { agentId: "ag1", message: { text: "go" }, permission: { profile: "request-approval" } },
        "m1",
      ),
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("deviceId");
    expect(body).not.toHaveProperty("project");
    expect(body.permission).toEqual({ profile: "request-approval" });
  });
});

describe("a first message to a local agent", () => {
  it("serializes the target, its options and a text-only message, with no permission", () => {
    document.documentElement.lang = "en";
    const body = JSON.parse(
      serializeFirstMessage(
        {
          target: { extension: "agent-codex", targetKey: "codex" },
          message: { text: "go" },
          deviceId: "e2",
          project: "core",
          model: "m1",
          effort: "high",
          mode: "plan",
        },
        "m9",
      ),
    ) as Record<string, unknown>;
    expect(body).toMatchObject({
      target: { extension: "agent-codex", targetKey: "codex" },
      message: { text: "go", clientMessageId: "m9", locale: "en" },
      deviceId: "e2",
      project: "core",
      model: "m1",
      effort: "high",
      mode: "plan",
    });
    expect(body).not.toHaveProperty("permission");
    expect(body).not.toHaveProperty("agentId");
    expect(body.message).not.toHaveProperty("model");
  });
});
