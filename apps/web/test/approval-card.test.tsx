import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { ExternalRequestCard } from "../src/components/ExternalRequestCard";
import type { Approval, CommandAskDetail } from "../src/lib/approvals";
import type { CommandAsk } from "../src/lib/conversations";
import { keys } from "../src/lib/query/keys";
import type { ApprovalItem } from "../src/lib/timeline";
import { bodyOf, json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { pageElement, renderPage, testQueryClient } from "./support/render";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const EXPIRES = "2026-11-14T12:00:00.000Z";

/** A `command` ask as the timeline event carries it (display only, clipped). */
const eventCommand = (over: Partial<CommandAsk> = {}): CommandAsk => ({
  kind: "command",
  command: "rm -rf build",
  rule: "rm:forced",
  reason: "Deletes files outside the workspace",
  mode: "auto",
  ...over,
});

const DETAIL: CommandAskDetail = {
  deviceId: "d1",
  deviceName: "box",
  mode: "auto",
  kind: "command",
  command: "rm -rf build",
  rule: "rm:forced",
  reason: "Deletes files outside the workspace",
};

const APPROVAL_COMMAND = (over: Partial<Approval> = {}): Approval => ({
  id: "ap1",
  kind: "command",
  command: { ...DETAIL },
  detail: null,
  conversationId: "c1",
  runId: "r1",
  callId: "call_1",
  toolKey: "Bash",
  toolName: "Bash",
  connector: null,
  agent: { id: "ag1", name: "Echo agent" },
  input: {},
  requestedFor: "a1",
  scopes: ["once", "session"],
  approverRole: null,
  status: "pending",
  scope: null,
  decidedBy: null,
  decidedByPerson: null,
  decidedAt: null,
  expiresAt: EXPIRES,
  createdAt: EXPIRES,
  conversationPath: "/chat/c1",
  initiatorAccountId: "a1",
  ...over,
});

const item = (over: Partial<ApprovalItem> = {}): ApprovalItem => ({
  approvalId: "ap1",
  callId: "call_1",
  toolKey: "Bash",
  input: {},
  expiresAt: EXPIRES,
  command: eventCommand(),
  decided: null,
  decidedAt: null,
  ...over,
});

beforeEach(() => resetNavigation("/chat/c1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ApprovalCard: a command review ask (auto mode §5.4)", () => {
  it("checks the original request after returning to the foreground and never enables a stale answer", async () => {
    stubWindowWidth(390);
    const client = testQueryClient();
    client.setQueryData(keys.org("o1").approval("ap1"), APPROVAL_COMMAND());
    let finish!: (r: Response) => void;
    const response = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const calls = stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => response });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    expect(screen.getByRole("button", { name: "Allow once" })).toHaveProperty("disabled", false);
    const state = vi.spyOn(document, "visibilityState", "get");
    try {
      state.mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
      state.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(calls).toHaveLength(1));
      for (const b of screen.queryAllByRole("button", { name: /Allow|Deny/ }))
        expect(b).toHaveProperty("disabled", true);
      await act(async () =>
        finish(json(200, { approval: APPROVAL_COMMAND({ status: "denied" }) })),
      );
      expect(await screen.findByText(/Denied/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    } finally {
      state.mockRestore();
    }
  });

  it("stays locked after a failed foreground read until a successful retry", async () => {
    const client = testQueryClient();
    client.setQueryData(keys.org("o1").approval("ap1"), APPROVAL_COMMAND());
    const replies = [json(500, {}), json(200, { approval: APPROVAL_COMMAND() })];
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => replies.shift() as Response });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    fireEvent(document, new Event("visibilitychange"));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false);
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Allow once" })).toHaveProperty("disabled", false),
    );
  });

  it("labels each compact decision area with its own command and position", async () => {
    stubWindowWidth(390);
    const client = testQueryClient();
    for (const id of ["ap1", "ap2"])
      client.setQueryData(
        keys.org("o1").approval(id),
        APPROVAL_COMMAND({ id, command: { ...DETAIL, command: `echo ${id}` } }),
      );
    const { container } = renderPage(
      <div role="log">
        {["ap1", "ap2"].map((approvalId) => (
          <ApprovalCard key={approvalId} orgId="o1" item={item({ approvalId })} />
        ))}
      </div>,
      { client },
    );
    await act(async () => {});
    const areas = container.querySelectorAll('[data-part="approval-context"]');
    expect(areas[1]?.textContent).toContain("echo ap2");
    expect(areas[1]?.textContent).toContain("2 of 2");
    expect(screen.getAllByRole("button", { name: "Back to request" })).toHaveLength(2);
  });

  it("ties a press to the original card even after the replacement guard expires", async () => {
    const client = testQueryClient();
    for (const id of ["ap1", "ap2"])
      client.setQueryData(keys.org("o1").approval(id), APPROVAL_COMMAND({ id }));
    const calls = stubApi({});
    const { rerender } = renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    const button = screen.getByRole("button", { name: "Allow once" });
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      fireEvent.pointerDown(button);
      rerender(
        pageElement(<ApprovalCard orgId="o1" item={item({ approvalId: "ap2" })} />, { client }),
      );
      const next = screen.getByRole("button", { name: "Allow once" });
      fireEvent.click(next);
      vi.advanceTimersByTime(601);
      fireEvent.pointerUp(next);
      fireEvent.click(next, { detail: 1 });
      await act(async () => {});
      expect(calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains an unparsed command in the page language", async () => {
    const rule = "unsure.unparsed";
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, { approval: APPROVAL_COMMAND({ command: { ...DETAIL, rule } }) }),
    });
    const { container } = renderPage(
      <ApprovalCard orgId="o1" item={item({ command: eventCommand({ rule }) })} />,
      { locale: "zh" },
    );
    expect(await screen.findByText(zh.approval.command.lead.rules.unsure_unparsed)).toBeTruthy();
    expect(container.textContent).not.toContain(rule);
    expect(container.textContent).not.toContain(DETAIL.reason);
  });
  it("asks to run the command with the reason, both scopes and the scope it posts", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL_COMMAND() }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, {
          approval: {
            ...APPROVAL_COMMAND(),
            status: "approved",
            scope: "session",
            decidedBy: "a1",
            decidedAt: EXPIRES,
          },
        }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "zh" });
    expect(
      await screen.findByRole("group", { name: "智能体想运行这条命令，允许吗？" }),
    ).toBeTruthy();
    // the ask is worded in the UI's language; the rule's own reason stays as detail text
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "审查规则 rm:forced 要求你确认这次调用。",
    );
    expect(container.querySelector('[data-part="command-detail"]')?.textContent).toBe(
      "Deletes files outside the workspace",
    );
    expect(container.querySelector('[data-part="code-block"]')?.textContent).toBe("rm -rf build");
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "本会话允许同类" }));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "session",
    });
    expect(await screen.findByText(/已允许（本会话同类）/)).toBeTruthy();
  });

  it("a lost acknowledgement reads the session grant without submitting it twice", async () => {
    let decided = false;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND(
            decided
              ? {
                  status: "approved",
                  scope: "session",
                  decidedBy: "a1",
                  decidedAt: EXPIRES,
                }
              : {},
          ),
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () => {
        decided = true;
        throw new TypeError("Connection reset");
      },
      "GET /api/v1/orgs/o1/inbox": () => json(200, { items: [] }),
      "GET /api/v1/orgs/o1/inbox/count": () => json(200, { count: 0 }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "zh" });
    await userEvent.setup().click(await screen.findByRole("button", { name: "本会话允许同类" }));
    expect(await screen.findByText(/已允许（本会话同类）/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
    const writes = calls.filter((c) => c.method === "POST");
    expect(writes).toHaveLength(1);
    expect(bodyOf(writes[0])).toEqual({ decision: "approve", scope: "session" });
  });

  it("a classifier ask (scopes once) never shows 本会话允许同类", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: { ...DETAIL, rule: null },
          }),
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "zh" });
    expect(await screen.findByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本会话允许同类" })).toBeNull();
  });

  it("a write names the path, never the tool key it carries as its command", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            toolKey: "Write",
            command: {
              ...DETAIL,
              kind: "write",
              command: "Write",
              path: "/etc/capybara/config.yaml",
            },
          }),
        }),
    });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({ toolKey: "Write", command: eventCommand({ kind: "write", path: "/x" }) })}
      />,
      { locale: "zh" },
    );
    expect(
      await screen.findByRole("group", { name: "智能体想写入这个文件，允许吗？" }),
    ).toBeTruthy();
    const code = container.querySelector('[data-part="code-block"]') as Element;
    expect(code.textContent).toContain("/etc/capybara/config.yaml");
    expect(code.textContent).not.toContain("Write");
  });

  it("uses the full command from the approval, not the timeline's clipped copy", async () => {
    const full = `pnpm test ${"--filter @capybara-hq/kernel ".repeat(5)}`;
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            command: { ...DETAIL, command: full },
          }),
        }),
    });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({ command: eventCommand({ command: "pnpm test …" }) })}
      />,
      { locale: "zh" },
    );
    await screen.findByRole("group", { name: "智能体想运行这条命令，允许吗？" });
    expect(container.querySelector('[data-part="code-block"]')?.textContent).toBe(full);
  });

  it.each([
    ["once", "已允许（一次）"],
    ["session", "已允许（本会话同类）"],
  ] as const)("decided with scope %s reads %s", (scope, word) => {
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          decided: {
            approvalId: "ap1",
            callId: "call_1",
            decision: "approved",
            scope,
            byAccountId: "a1",
          },
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "zh" },
    );
    expect(container.textContent).toContain(word);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("denied names the reason; expired reads 已过期; neither reads 已跳过", () => {
    stubApi({});
    const denied = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          decided: {
            approvalId: "ap1",
            callId: "call_1",
            decision: "denied",
            byAccountId: "a1",
            reason: "Too broad",
          },
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "zh" },
    );
    expect(denied.container.textContent).toContain("已拒绝");
    expect(denied.container.textContent).toContain("「Too broad」");
    expect(denied.container.textContent).not.toContain("已跳过");
    cleanup();
    const expired = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          decided: { approvalId: "ap1", callId: "call_1", decision: "expired", byAccountId: null },
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "zh" },
    );
    expect(expired.container.textContent).toContain("已过期");
    expect(expired.container.textContent).not.toContain("已跳过");
  });

  it("speaks English", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL_COMMAND() }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "en" });
    expect(
      await screen.findByRole("group", { name: "The agent wants to run this command. Allow?" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Allow this kind for this conversation" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(
      screen.getByText("The review rule rm:forced asks you to confirm this call."),
    ).toBeTruthy();
    expect(screen.getByText("Deletes files outside the workspace")).toBeTruthy();
  });

  it("a Read crossing asks to read, worded from its facts, never the kernel's English reason", async () => {
    const reason =
      "Approve the exact proposed directory and host access for this call. File-only grants are not supported.";
    const readDetail = {
      ...DETAIL,
      kind: "read" as const,
      command: "Read",
      path: "/tmp/r3df/outside.txt",
      targetPath: "/tmp/r3df/outside.txt",
      rule: null,
      reason,
      permissionScope: { writeDirectories: [], hosts: [] },
      permissionCandidate: { binding: { profile: "request-approval" as const } },
    };
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({ toolKey: "Read", scopes: ["once"], command: readDetail }),
        }),
    });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          toolKey: "Read",
          command: eventCommand({
            kind: "read",
            command: "Read",
            path: "/tmp/r3df/outside.txt",
            rule: null,
            reason,
            permissionScope: readDetail.permissionScope,
            targetPath: "/tmp/r3df/outside.txt",
            profile: "request-approval",
          }),
        })}
      />,
      { locale: "zh" },
    );
    expect(
      await screen.findByRole("group", { name: "智能体想读取这个文件，允许吗？" }),
    ).toBeTruthy();
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      zh.approval.command.lead.read,
    );
    expect(container.querySelector('[data-part="command-detail"]')).toBeNull();
    expect(container.textContent).not.toContain(reason);
    const code = container.querySelector('[data-part="code-block"]') as Element;
    expect(code.textContent).toContain("/tmp/r3df/outside.txt");
  });

  it("under Approve for me a crossing says the review model could not decide it", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          toolKey: "Write",
          command: eventCommand({
            kind: "write",
            command: "Write",
            path: "/outside/a.txt",
            permissionScope: { writeDirectories: ["/outside"], hosts: [] },
            targetPath: "/outside/a.txt",
            profile: "approve-for-me",
          }),
        })}
      />,
      { locale: "en" },
    );
    expect(
      await screen.findByRole("group", { name: "The agent wants to write this file. Allow?" }),
    ).toBeTruthy();
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "The review model couldn't decide this for you. This file is outside what the agent can write now; if you allow it, only this call may write in the directory listed below.",
    );
  });

  it("while the approval read is pending: only denial is available", async () => {
    let answer!: (r: Response) => void;
    const read = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const clipped = `rm -rf build ${"x".repeat(400)}`;
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => read });
    const { container } = renderPage(
      <ApprovalCard orgId="o1" item={item({ command: eventCommand({ command: clipped }) })} />,
      { locale: "zh" },
    );
    expect(await screen.findByText("正在读取审批详情…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /允许|查看全文/ })).toBeNull();
    expect(screen.getByRole("button", { name: "拒绝" })).toHaveProperty("disabled", false);

    // the read answers: both scopes become offered and the buttons interactive
    await act(async () => {
      answer(json(200, { approval: APPROVAL_COMMAND() }));
    });
    expect(await screen.findByRole("button", { name: "本会话允许同类" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "允许一次" })).toHaveProperty("disabled", false);
    expect(container.querySelector('[data-part="code-block"]')?.textContent).toBe("rm -rf build");
  });

  it("never grants from the log after a read error or a missing command, and retries", async () => {
    const replies = [
      json(500, {}),
      json(200, { approval: APPROVAL_COMMAND({ command: null }) }),
      json(200, { approval: APPROVAL_COMMAND() }),
    ];
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => replies.shift() as Response,
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "en" });
    for (let i = 0; i < 2; i++) {
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
      await userEvent.click(retry);
    }
    expect(await screen.findByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("a viewer who cannot decide waits for the device owner", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "Not found" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "zh" });
    expect(await screen.findByText(zh.approval.command.otherApprover)).toBeTruthy();
  });

  it("a non-decider of a write reads the write wording, not 'run a command'", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "Not found" } }),
    });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({ toolKey: "Write", command: eventCommand({ kind: "write", path: "/x" }) })}
      />,
      { locale: "zh" },
    );
    expect(await screen.findByText(zh.approval.command.otherApproverWrite)).toBeTruthy();
    expect(screen.queryByText(zh.approval.command.otherApprover)).toBeNull();
  });
});

/** An outside write's exact reach (permission profiles Task 7 wire): long paths, several hosts. */
const LONG = `/outside/${"very-long-directory-name-".repeat(12)}end`;
const SCOPE = {
  writeDirectories: ["/outside/reports", LONG],
  hosts: ["api.example.com", "files.example.org", "registry.npmjs.org"],
};
/** The reach the pending card lists among its facts (design spec §6.16.11), by kind. */
const scopeOf = (container: HTMLElement) => {
  const card = container.querySelector('[data-part="approval-block"]');
  const values = (k: "write" | "hosts" | "target") => {
    const labels = [zh.approval.permissionScope[k], en.approval.permissionScope[k]];
    const fact = [...(card?.querySelectorAll('[data-part="fact"]') ?? [])].find((f) =>
      labels.includes(f.querySelector('[data-part="fact-label"]')?.textContent ?? ""),
    );
    return [...(fact?.querySelectorAll('[data-part="fact-value"]') ?? [])].map(
      (e) => e.textContent,
    );
  };
  return {
    write: values("write"),
    hosts: values("hosts"),
    target: values("target"),
  };
};
/** Nothing is drawn below the card (maintainer decision 2026-11-21). */
const nothingBelow = (container: HTMLElement) => {
  const root = container.querySelector('[data-role="approval"]');
  expect(root?.querySelector('[data-role="permission-scope"]')).toBeNull();
  expect(root?.querySelector('[data-role="sandbox-escalation"]')).toBeNull();
};

describe("ApprovalCard: exact permission scope and supersession (Task 10D)", () => {
  it("lists every directory and host whole inside the card, from the event before the read", async () => {
    stubApi({
      // the read never answers here: the log's own fields draw the same scope
      "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}),
    });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          toolKey: "Write",
          command: eventCommand({
            kind: "write",
            path: "/outside/reports/report.txt",
            permissionScope: SCOPE,
            targetPath: "/outside/reports/report.txt",
          }),
        })}
      />,
      { locale: "en" },
    );
    expect(scopeOf(container)).toEqual({
      write: ["/outside/reports", LONG],
      hosts: ["api.example.com", "files.example.org", "registry.npmjs.org"],
      // the target is the path the card already shows: not repeated as a fact
      target: [],
    });
    // the long intro is a short hint under Allow once
    expect(container.querySelector('[data-part="scope-hint"]')?.textContent).toBe(
      "This call only; each directory includes everything inside it",
    );
    // nothing clipped, nothing inferred (no parent, no root), nothing a link
    expect(container.textContent).toContain(LONG);
    expect(container.querySelector('[data-part="facts"] a')).toBeNull();
    expect(scopeOf(container).write).not.toContain("/outside");
    nothingBelow(container);
  });

  it("the approval read's scope agrees with the event's", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: {
              ...DETAIL,
              permissionScope: SCOPE,
              targetPath: "/outside/reports/report.txt",
            },
          }),
        }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={item()} />, {
      locale: "zh",
    });
    expect(await screen.findByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本会话允许同类" })).toBeNull();
    expect(scopeOf(container).hosts).toEqual(SCOPE.hosts);
    // a command shows no path of its own: the target file is a fact
    expect(scopeOf(container).target).toEqual(["/outside/reports/report.txt"]);
    expect(screen.getByText(zh.approval.permissionScope.write)).toBeTruthy();
  });

  it("superseded in the log is final before any read: no approve, deny or scope controls", async () => {
    const calls = stubApi({});
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          command: eventCommand({ permissionScope: SCOPE }),
          decided: {
            approvalId: "ap1",
            callId: "call_1",
            decision: "superseded",
            byAccountId: null,
            reason: "user",
            revision: 7,
          },
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "en" },
    );
    expect(container.querySelector('[data-state="superseded"]')).toBeTruthy();
    expect(screen.getByText("Superseded")).toBeTruthy();
    expect(
      screen.getByText(
        "A permission change replaced this request before anyone decided it. Nothing was approved; if still needed, a new request appears.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Permissions revision 7")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    // the details belonged to the pending card: the log keeps them
    expect(container.textContent).not.toContain("api.example.com");
    nothingBelow(container);
    // decided in the log: nothing is read, nothing is posted
    expect(calls).toEqual([]);
  });

  it("a sub-agent's card read from the API maps supersededRevision/Reason (authority change)", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            status: "superseded",
            supersededRevision: 3,
            supersededReason: "authority-changed",
          }),
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} fromRead />, { locale: "zh" });
    expect(await screen.findByText(zh.approval.superseded.authorityChanged)).toBeTruthy();
    expect(screen.getByText("已被取代")).toBeTruthy();
    expect(screen.getByText("权限版本 3")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("a late click on a card superseded meanwhile reads it again, drops the actions and never retries", async () => {
    let read = 0;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval:
            ++read === 1
              ? APPROVAL_COMMAND()
              : APPROVAL_COMMAND({
                  status: "superseded",
                  supersededRevision: 4,
                  supersededReason: "user",
                }),
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(409, {
          error: { code: "approval.already_decided", message: "Approval already decided" },
        }),
      "GET /api/v1/orgs/o1/inbox": () => json(200, { items: [] }),
      "GET /api/v1/orgs/o1/inbox/count": () => json(200, { count: 0 }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "en" });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Allow once" }));
    expect(await screen.findByText("Superseded")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("ApprovalCard: a per-call sandbox escalation", () => {
  const JUSTIFICATION = "The dev server must bind port 3000 on the machine.";
  const escalationCommand = eventCommand({
    command: "npm run dev",
    rule: null,
    reason: `Run this command outside the sandbox for this call only. Justification: ${JUSTIFICATION}`,
    permissionScope: { writeDirectories: [], hosts: [] },
    escalation: { justification: JUSTIFICATION },
    workingRoot: "/work/app",
  });
  it("explains the grant conflict and leaves the command pending", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: { ...DETAIL, ...escalationCommand, enableOutsideSandbox: true },
          }),
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(409, { error: { code: "outside_grant_conflict", message: "Conflict" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item({ command: escalationCommand })} />, {
      locale: "en",
    });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Allow once" }));
    expect(await screen.findByText(en.errors.outside_grant_conflict)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" }).hasAttribute("disabled")).toBe(false);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("leads the card with the justification, names the directory and hints only this call leaves the sandbox", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: {
              ...DETAIL,
              command: "npm run dev",
              rule: null,
              reason: escalationCommand.reason,
              permissionScope: { writeDirectories: [], hosts: [] },
              escalation: { justification: JUSTIFICATION },
              workingRoot: "/work/app",
            },
          }),
        }),
    });
    const { container } = renderPage(
      <ApprovalCard orgId="o1" item={item({ command: escalationCommand })} />,
      { locale: "zh" },
    );
    expect(await screen.findByRole("button", { name: "允许一次" })).toBeTruthy();
    // a once-only grant: never a session scope
    expect(screen.queryByRole("button", { name: "本会话允许同类" })).toBeNull();
    const card = container.querySelector('[data-part="approval-block"]');
    const reason = card?.querySelector('[data-part="reason"]');
    expect(reason?.querySelector('[data-part="reason-label"]')?.textContent).toBe(
      zh.approval.escalation.justification,
    );
    expect(reason?.querySelector('[data-part="reason-text"]')?.textContent).toBe(JUSTIFICATION);
    expect(reason?.querySelector("a")).toBeNull();
    expect(card?.querySelector('[data-part="working-root"]')?.textContent).toBe(
      "在 /work/app 运行",
    );
    expect(card?.querySelector('[data-part="scope-hint"]')?.textContent).toBe(
      zh.approval.escalation.hint,
    );
    expect(card?.textContent).toContain("npm run dev");
    // the long intro is gone; an escalation names no directory scope: no empty facts
    expect(container.textContent).not.toContain(zh.approval.escalation.intro);
    expect(card?.querySelector('[data-part="facts"]')).toBeNull();
    // a foreground command: no background note
    expect(card?.querySelector('[data-part="card-hint"]')).toBeNull();
    nothingBelow(container);
  });
  it("says a background command keeps running outside the sandbox, at most N minutes", async () => {
    const background = {
      justification: JUSTIFICATION,
      background: true as const,
      maxSeconds: 1530,
    };
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: {
              ...DETAIL,
              command: "npm run dev",
              rule: null,
              reason: escalationCommand.reason,
              permissionScope: { writeDirectories: [], hosts: [] },
              escalation: background,
              workingRoot: "/work/app",
            },
          }),
        }),
    });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({ command: { ...escalationCommand, escalation: background } })}
      />,
      { locale: "en" },
    );
    await screen.findByRole("button", { name: "Allow once" });
    const line = container.querySelector('[data-part="approval-block"] [data-part="card-hint"]');
    // 1530 seconds round up to 26 minutes
    expect(line?.textContent).toBe(
      "Approving starts a background process that keeps running outside the sandbox until it exits or is stopped, at most 26 minutes.",
    );
  });
  it("omits the limit when a background command names no deadline", () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          command: {
            ...escalationCommand,
            escalation: { justification: JUSTIFICATION, background: true },
          },
        })}
      />,
      { locale: "zh" },
    );
    expect(container.querySelector('[data-part="card-hint"]')?.textContent).toBe(
      zh.approval.escalation.background,
    );
  });
  it("speaks English from the log before the read", () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    const { container } = renderPage(
      <ApprovalCard orgId="o1" item={item({ command: escalationCommand })} />,
      { locale: "en" },
    );
    expect(container.querySelector('[data-part="reason-label"]')?.textContent).toBe(
      "Agent's reason",
    );
    expect(container.querySelector('[data-part="scope-hint"]')?.textContent).toBe(
      "This call only; the next one runs in the sandbox again",
    );
    expect(container.querySelector('[data-part="working-root"]')?.textContent).toBe(
      "Runs in /work/app",
    );
  });
  it("decided, one line says it ran outside the sandbox and nothing else stays", () => {
    stubApi({});
    const { container } = renderPage(
      <ApprovalCard
        orgId="o1"
        item={item({
          command: escalationCommand,
          decided: {
            approvalId: "ap1",
            callId: "call_1",
            decision: "approved",
            scope: "once",
            byAccountId: null,
          },
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "zh" },
    );
    const line = container.querySelector('[data-part="tool-line"]');
    expect(line?.textContent).toContain(zh.approval.escalation.decided);
    expect(container.querySelector('[data-part="approval-block"]')).toBeNull();
    expect(container.textContent).not.toContain(JUSTIFICATION);
    expect(container.textContent).not.toContain("/work/app");
    nothingBelow(container);
  });
});

describe("ApprovalCard: a loopback port ask (browser loopback port grants §5.2)", () => {
  const LOOPBACK = {
    kind: "loopback" as const,
    deviceId: "d1",
    service: "browser",
    url: "http://localhost:5432/",
    port: 5432,
    database: false,
    attempt: 1,
  };
  const APPROVAL_LOOPBACK = (detail: Partial<typeof LOOPBACK> = {}): Approval => ({
    ...APPROVAL_COMMAND(),
    kind: "network",
    command: null,
    detail: { ...LOOPBACK, ...detail },
    scopes: ["session"],
  });
  const loopbackItem = (over: Partial<ApprovalItem> = {}) =>
    item({
      toolKey: "browser_open",
      command: undefined as unknown as CommandAsk,
      ...over,
    });

  it("renders a loopback ask with its port and one allow choice", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL_LOOPBACK() }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={loopbackItem()} />, {
      locale: "en",
    });
    expect(
      await screen.findByRole("group", {
        name: en.approval.network.loopbackTitle.replace("{port}", "5432"),
      }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow for this conversation" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Allow once|Add to this device/ })).toBeNull();
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
  });

  it("names a database port", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, { approval: APPROVAL_LOOPBACK({ database: true }) }),
    });
    renderPage(<ApprovalCard orgId="o1" item={loopbackItem()} />, { locale: "zh" });
    expect(await screen.findByText(zh.approval.network.loopbackDatabase)).toBeTruthy();
  });

  it("approves with scope session and no hosts", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL_LOOPBACK() }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...APPROVAL_LOOPBACK(), status: "approved", scope: "session" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={loopbackItem()} />, { locale: "en" });
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Allow for this conversation" }));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "session",
    });
  });

  it("renders from the log before the detail is read", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise(() => {}) });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={loopbackItem({ loopback: { service: "browser", port: 3000, database: false } })}
      />,
      { locale: "en" },
    );
    expect(
      await screen.findByRole("group", {
        name: en.approval.network.loopbackTitle.replace("{port}", "3000"),
      }),
    ).toBeTruthy();
  });
});

describe("ApprovalCard: a loopback ask, body and decided line", () => {
  const detail = {
    kind: "loopback" as const,
    deviceId: "d1",
    service: "browser",
    url: null,
    port: 3000,
    database: false,
    attempt: 1,
  };
  const view = (over: Partial<Approval> = {}): Approval => ({
    ...APPROVAL_COMMAND(),
    kind: "network",
    command: null,
    detail,
    scopes: ["session"],
    ...over,
  });
  const loopbackItem = (over: Partial<ApprovalItem> = {}) =>
    item({ toolKey: "browser_open", command: undefined as unknown as CommandAsk, ...over });

  it("draws no body when there is no url and no database flag", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: view() }) });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={loopbackItem()} />, {
      locale: "en",
    });
    await screen.findByRole("button", { name: "Allow for this conversation" });
    expect(container.querySelector('[data-part="network-body"]')).toBeNull();
  });

  it("reads a decided session grant as allowed for this conversation", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: view({
            status: "approved",
            scope: "session",
            decidedBy: "a1",
            decidedAt: EXPIRES,
          }),
        }),
    });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={loopbackItem({
          loopback: { service: "browser", port: 3000, database: false },
          decided: { decision: "approved", scope: "session", byAccountId: "a1" } as never,
          decidedAt: EXPIRES,
        })}
      />,
      { locale: "en" },
    );
    expect(await screen.findByText(/Allowed for this conversation/)).toBeTruthy();
  });
});

describe("ApprovalCard: a site access ask", () => {
  const site = {
    service: "browser.browser",
    origin: "https://app.example.test:8443",
    action: "evaluate" as const,
  };
  const title = "Allow the agent to run a script on https://app.example.test:8443?";
  const siteItem = (): ApprovalItem => {
    const { command: _command, ...base } = item();
    return { ...base, toolKey: "browser_evaluate", site, input: { script: "LOG_INPUT" } };
  };
  const approval = (detail: string, over: Partial<Approval> = {}): Approval => ({
    ...APPROVAL_COMMAND(),
    kind: "network",
    command: null,
    detail: { ...site, kind: "site", deviceId: "d1", attempt: 1, detail },
    ...over,
  });

  it.each([false, true])(
    "keeps site denial available when the read fails (fromRead %s)",
    async (fromRead) => {
      stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(500, {}) });
      renderPage(<ApprovalCard orgId="o1" item={siteItem()} fromRead={fromRead} />);
      await screen.findByRole("button", { name: "Retry" });
      expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", false);
    },
  );

  it("shows the exact origin and 40 lines, then reveals the full script as text", async () => {
    const script = [
      '<img src="x" onerror="doNotRun()">',
      ...Array.from({ length: 39 }, (_, i) => `// preview line ${i + 2}`),
      "// line only visible after expanding",
    ].join("\n");
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: approval(script) }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={siteItem()} />, {
      locale: "en",
    });
    expect(await screen.findByText(title)).toBeTruthy();
    const code = () => container.querySelector('[data-part="code-block"] code')?.textContent;
    const show = await screen.findByRole("button", { name: "Show all" });
    expect(code()).toBe(script.split("\n").slice(0, 40).join("\n"));
    expect(container.querySelector('img[src="x"]')).toBeNull();
    await userEvent.setup().click(show);
    expect(code()).toBe(script);
    expect(container.textContent).not.toContain("LOG_INPUT");
  });

  it.each([
    ["Only this call", "once"],
    ["This site for this conversation (24 hours)", "session"],
  ] as const)("posts %s without hosts", async (label, scope) => {
    const request = approval("document.title");
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: request }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...request, status: "approved", scope } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={siteItem()} />, { locale: "en" });
    await userEvent.setup().click(await screen.findByRole("button", { name: label }));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope,
    });
  });

  it("hides the session option when the approval offers once only", async () => {
    const request = approval("document.title", { scopes: ["once"] });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: request }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...request, status: "denied" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={siteItem()} />, { locale: "en" });
    expect(await screen.findByRole("button", { name: "Only this call" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /This site for this conversation/ })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Deny" }));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ decision: "deny" });
  });

  it.each([
    ["storage-read", "允许智能体查看 https://app.example.test:8443 的 Cookie 和网站数据？"],
    ["permission-grant", "允许 https://app.example.test:8443 读取浏览器剪贴板？"],
  ] as const)("shows the localized %s question", async (action, question) => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: approval("", {
            detail: {
              ...site,
              action,
              kind: "site",
              deviceId: "d1",
              attempt: 1,
              detail: "Details",
            },
          }),
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={siteItem()} />, { locale: "zh" });
    expect(await screen.findByText(question)).toBeTruthy();
    expect(screen.getByText("Details")).toBeTruthy();
    expect(screen.getByRole("button", { name: "仅本次允许" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "本会话内允许此网站（24 小时）" })).toBeTruthy();
  });

  it("uses the event's title and waits for the approval read before enabling buttons", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise(() => {}) });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={siteItem()} />, {
      locale: "en",
    });
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Only this call" })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: /This site for this conversation/ })).toBeNull();
    expect(container.textContent).not.toContain("LOG_INPUT");
  });
});

describe("ApprovalCard: devices with an owner (device model simplification §6.8)", () => {
  /** A directory crossing on a device with an owner: approved, it lasts for the conversation. */
  const DIRECTORY = { writeDirectories: ["~/code/app"], hosts: [] };
  const directoryItem = () =>
    item({
      toolKey: "Write",
      command: eventCommand({
        kind: "write",
        command: "Write",
        path: "~/code/app/src/main.ts",
        rule: null,
        permissionScope: DIRECTORY,
        targetPath: "~/code/app/src/main.ts",
        directoryScope: "conversation",
      }),
    });

  it('directory card reads "Allow writing in ~/code/app for this conversation?"', async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={directoryItem()} />, {
      locale: "en",
    });
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "Allow writing in ~/code/app for this conversation?",
    );
    expect(screen.queryByRole("button", { name: "Allow for this conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    // never "only this call": the hint names the conversation
    expect(container.querySelector('[data-part="scope-hint"]')?.textContent).toBe(
      en.approval.directoryConversation.hint,
    );
  });

  it("the directory card speaks Chinese from the approval read and posts once", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_COMMAND({
            scopes: ["once"],
            command: {
              ...DETAIL,
              kind: "write",
              command: "Write",
              path: "~/code/app/src/main.ts",
              rule: null,
              permissionScope: DIRECTORY,
              directoryScope: "conversation",
            },
          }),
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...APPROVAL_COMMAND(), status: "approved", scope: "once" } }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={directoryItem()} />, {
      locale: "zh",
    });
    const allow = await screen.findByRole("button", { name: "在本次会话中允许" });
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "允许智能体在本次会话中写入 ~/code/app？",
    );
    await vi.waitFor(() => expect(allow.hasAttribute("disabled")).toBe(false));
    await userEvent.setup().click(allow);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "once",
    });
  });

  it.each([
    ["zh", "本次会话已允许"],
    ["en", "Allowed for this conversation"],
  ] as const)(
    "an allowed directory reads as allowed for this conversation (%s)",
    async (locale, word) => {
      const directory = {
        ...DETAIL,
        kind: "write" as const,
        command: "Write",
        path: "~/code/app/src/main.ts",
        rule: null,
        permissionScope: DIRECTORY,
        directoryScope: "conversation" as const,
      };
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: {
              ...APPROVAL_COMMAND({ command: directory }),
              status: "approved",
              scope: "once",
              decidedBy: "a1",
              decidedAt: EXPIRES,
            },
          }),
      });
      const { container } = renderPage(<ApprovalCard orgId="o1" item={directoryItem()} />, {
        locale,
      });
      await vi.waitFor(() =>
        expect(container.querySelector('[data-part="tool-line"]')?.textContent).toMatch(
          new RegExp(`^${word} `),
        ),
      );
      expect(container.textContent).not.toMatch(/Allowed \(once\)|已允许（一次）/);
    },
  );

  /** A private address a device with an owner refused (kernel `CommandNetworkAskDetail`). */
  const PRIVATE = {
    kind: "command" as const,
    class: "private" as const,
    deviceId: "d1",
    hosts: [{ host: "db.internal:5432", port: 5432 }],
    command: "psql -h db.internal",
    complete: true,
    reason: null,
    digest: "a".repeat(64),
    description: null,
    appliesAt: "next-command" as const,
  };
  const APPROVAL_PRIVATE = (over: Partial<Approval> = {}): Approval => ({
    ...APPROVAL_COMMAND(),
    kind: "network",
    command: null,
    detail: PRIVATE,
    scopes: ["always"],
    ...over,
  });
  const privateItem = (over: Partial<ApprovalItem> = {}) =>
    item({
      command: undefined as unknown as CommandAsk,
      input: { command: "psql -h db.internal" },
      network: { hosts: ["db.internal:5432"], class: "private" },
      ...over,
    });

  it.each([1999, 2000, 2001])(
    "expands a complete %i-unit private command before allowing",
    async (length) => {
      const command = `${"甲".repeat(length - 9)}; rm -rf `;
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, { approval: APPROVAL_PRIVATE({ detail: { ...PRIVATE, command } }) }),
      });
      renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "en" });
      const expand = await screen.findByRole("button", { name: "View full text" });
      expect(document.querySelector("button[data-approval-grant]")).toBeNull();
      expect(document.body.textContent).not.toContain(command);
      expect(document.body.textContent).toContain("; rm -rf");
      await userEvent.click(expand);
      expect(document.body.textContent).toContain(command);
      expect(screen.getByRole("button", { name: /^Remember on this device/ })).toBeTruthy();
    },
  );

  it.each([
    { command: "" },
    { command: "legacy", complete: undefined, digest: undefined },
    { complete: false, reason: "too_large" },
    { digest: "invalid" },
  ])("keeps denial available without verifiable private evidence (%o)", async (overrides) => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_PRIVATE({ detail: { ...PRIVATE, ...overrides } as typeof PRIVATE }),
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "en" });
    expect(await screen.findByText(/cannot verify|too large/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Retry|Allow|Remember|View full/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Deny/ })).toHaveProperty("disabled", false);
  });

  it("cannot finish a press on another private command under the same approval ID", async () => {
    const client = testQueryClient();
    const key = keys.org("o1").approval("ap1");
    client.setQueryData(key, APPROVAL_PRIVATE());
    const calls = stubApi({});
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { client });
    const button = () => screen.getByRole("button", { name: /^Remember on this device/ });
    fireEvent.pointerDown(button());
    client.setQueryData(
      key,
      APPROVAL_PRIVATE({
        detail: { ...PRIVATE, command: "echo replacement", digest: "b".repeat(64) },
      }),
    );
    await screen.findByText("echo replacement");
    fireEvent.pointerUp(button());
    fireEvent.click(button(), { detail: 1 });
    await act(async () => {});
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("requires expansion again after the foreground read changes the private digest", async () => {
    const command = "x".repeat(350);
    let digest = PRIVATE.digest;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, { approval: APPROVAL_PRIVATE({ detail: { ...PRIVATE, command, digest } }) }),
    });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />);
    await userEvent.click(await screen.findByRole("button", { name: "View full text" }));
    expect(screen.getByRole("button", { name: /^Remember on this device/ })).toBeTruthy();
    digest = "b".repeat(64);
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(await screen.findByRole("button", { name: "View full text" })).toBeTruthy();
    expect(document.querySelector("button[data-approval-grant]")).toBeNull();
  });

  it("allows a private browser destination once without remembering", async () => {
    const deviceId = "550e8400-e29b-41d4-a716-446655440000";
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_PRIVATE({
            scopes: ["once", "always"],
            device: { id: deviceId, name: "Work MacBook" },
            detail: {
              kind: "service",
              class: "private",
              service: "browser",
              deviceId,
              url: null,
              hosts: ["db.internal:5432"],
            },
          }),
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: APPROVAL_PRIVATE({ status: "approved", scope: "once" }) }),
    });
    const { container } = renderPage(
      <ApprovalCard orgId="o1" item={privateItem({ toolKey: "Browser" })} />,
      { locale: "en" },
    );
    await userEvent.setup().click(await screen.findByRole("button", { name: /^Allow this time/ }));
    expect(container.textContent).not.toContain(deviceId);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "once",
      hosts: ["db.internal:5432"],
    });
  });

  it.each([
    ["en", "Work MacBook", "remember this destination on Work MacBook until revoked or unlinked"],
    ["zh", "Work MacBook", "在 Work MacBook 上记住此目标，直至撤销或解除关联"],
  ] as const)(
    "private browser card shows the device display name and never the device UUID (%s)",
    async (locale, name, expectedBody) => {
      const deviceId = "550e8400-e29b-41d4-a716-446655440000";
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: APPROVAL_PRIVATE({
              scopes: ["once", "always"],
              device: { id: deviceId, name },
              detail: {
                kind: "service",
                class: "private",
                service: "browser",
                deviceId,
                url: "http://db.internal:5432/",
                hosts: ["db.internal:5432"],
              },
            }),
          }),
      });
      const { container } = renderPage(
        <ApprovalCard orgId="o1" item={privateItem({ toolKey: "Browser" })} />,
        { locale },
      );
      await vi.waitFor(() =>
        expect(container.querySelector('[data-part="network-body"]')?.textContent).toContain(
          expectedBody,
        ),
      );
      expect(container.textContent).not.toContain(deviceId);
    },
  );

  it.each([
    ["en", "Personal", "this device"],
    ["zh", "个人设备", "这台设备"],
  ] as const)(
    "private card matches the device page for default devices and falls back when unavailable (%s)",
    async (locale, personalLabel, fallbackLabel) => {
      const deviceId = "550e8400-e29b-41d4-a716-446655440000";
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: APPROVAL_PRIVATE({
              scopes: ["once", "always"],
              device: { id: deviceId, name: null },
              detail: {
                kind: "service",
                class: "private",
                service: "browser",
                deviceId,
                url: null,
                hosts: ["db.internal:5432"],
              },
            }),
          }),
      });
      const personalView = renderPage(
        <ApprovalCard orgId="o1" item={privateItem({ toolKey: "Browser" })} />,
        { locale },
      );
      await vi.waitFor(() =>
        expect(
          personalView.container.querySelector('[data-part="network-body"]')?.textContent,
        ).toContain(personalLabel),
      );
      expect(personalView.container.textContent).not.toContain(deviceId);
      personalView.unmount();

      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: APPROVAL_PRIVATE({
              scopes: ["once", "always"],
              device: null,
              detail: {
                kind: "service",
                class: "private",
                service: "browser",
                deviceId,
                url: null,
                hosts: ["db.internal:5432"],
              },
            }),
          }),
      });
      const missingView = renderPage(
        <ApprovalCard orgId="o1" item={privateItem({ toolKey: "Browser" })} />,
        { locale },
      );
      await vi.waitFor(() =>
        expect(missingView.container.querySelector("button")?.disabled).toBe(false),
      );
      expect(
        missingView.container.querySelector('[data-part="network-body"]')?.textContent,
      ).toContain(fallbackLabel);
      expect(missingView.container.textContent).not.toContain(deviceId);
    },
  );

  it.each([
    [
      "zh",
      "允许一次",
      "在这台设备上记住",
      "仅允许本次运行访问此目标。",
      "命令已经运行过，批准只放行网络访问，不会再次运行命令。",
    ],
    [
      "en",
      "Allow once",
      "Remember on this device",
      "Allow access to this destination for this run only.",
      "The command already ran. Approval only grants network access and will not run it again.",
    ],
  ] as const)(
    "shows one private destination and places each scope under its button (%s)",
    async (locale, once, remember, runHint, body) => {
      stubWindowWidth(390);
      const client = testQueryClient();
      client.setQueryData(
        keys.org("o1").approval("ap1"),
        APPROVAL_PRIVATE({
          scopes: ["once", "always"],
          device: { id: "d1", name: "Work MacBook" },
        }),
      );
      const { container } = renderPage(
        <div role="log">
          <ApprovalCard orgId="o1" item={privateItem()} />
        </div>,
        { client, locale },
      );
      await act(async () => {});
      expect(container.querySelector('[data-part="network-body"]')?.textContent).toBe(body);
      expect(container.textContent?.split("db.internal:5432")).toHaveLength(2);
      expect(container.querySelector('[data-part="approval-context"]')).toBeNull();
      const hint = (name: string) =>
        screen
          .getByRole("button", { name })
          .closest('[data-part="scope-choice"]')
          ?.querySelector('[data-part="scope-hint"]')?.textContent;
      expect(hint(once)).toBe(runHint);
      expect(hint(remember)).toContain("Work MacBook");
      expect(hint(remember)).toMatch(/撤销或解除关联|revoked or unlinked/);
    },
  );

  it("keeps the compact position when another pending request shares the log", async () => {
    stubWindowWidth(390);
    const client = testQueryClient();
    client.setQueryData(keys.org("o1").approval("ap1"), APPROVAL_PRIVATE());
    client.setQueryData(keys.org("o1").approval("ap2"), APPROVAL_COMMAND({ id: "ap2" }));
    const { container } = renderPage(
      <div role="log">
        <ApprovalCard orgId="o1" item={privateItem()} />
        <ApprovalCard orgId="o1" item={item({ approvalId: "ap2" })} />
      </div>,
      { client },
    );
    await act(async () => {});
    const first = container.querySelector(
      '[data-approval-id="ap1"] [data-part="approval-context"]',
    );
    expect(first?.textContent).toContain("1 of 2");
    expect(first?.textContent).toContain("db.internal:5432");
  });

  it("private access defaults to this run and remembers only by explicit choice", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, { approval: APPROVAL_PRIVATE({ scopes: ["once", "always"] }) }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, {
          approval: {
            ...APPROVAL_PRIVATE(),
            status: "approved",
            scope: "always",
            decidedBy: "a1",
            decidedAt: EXPIRES,
          },
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "en" });
    const card = await screen.findByRole("group", {
      name: "Allow access to db.internal:5432?",
    });
    const allow = await screen.findByRole("button", { name: /^Remember on this device/ });
    expect(card.querySelector("button")?.textContent).toBe("Allow once");
    expect(card.textContent).toMatch(/already ran.*will not run it again/i);
    await userEvent.setup().click(allow);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "always",
      digest: PRIVATE.digest,
      hosts: ["db.internal:5432"],
    });
    expect(await screen.findByText(/Allowed on this device/)).toBeTruthy();
  });

  it.each([
    ["en", "Allowed (this time)", "Allowed on this device"],
    ["zh", "已允许（这次）", "已在这台设备上允许"],
  ] as const)(
    "an auto-decided private ask reads as this run's, not the device's (%s)",
    async (locale, word, device) => {
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: APPROVAL_PRIVATE({
              status: "approved",
              scope: "once",
              decidedBy: null,
              decidedAt: EXPIRES,
              detail: {
                ...PRIVATE,
                decisionSource: "review-model",
                grantedHosts: ["db.internal:5432"],
                outcome: "once",
              },
            }),
          }),
      });
      const { container } = renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, {
        locale,
      });
      await vi.waitFor(() =>
        expect(container.querySelector('[data-part="tool-line"]')?.textContent).toContain(word),
      );
      expect(container.textContent).not.toContain(device);
    },
  );

  it("a directory ask for one call keeps the single-call copy", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    const call = item({
      toolKey: "Write",
      command: eventCommand({
        kind: "write",
        command: "Write",
        path: "~/code/app/src/main.ts",
        rule: null,
        permissionScope: DIRECTORY,
        targetPath: "~/code/app/src/main.ts",
        directoryScope: "call",
      }),
    });
    renderPage(<ApprovalCard orgId="o1" item={call} />, { locale: "en" });
    expect(screen.getByText(en.approval.permissionScope.hint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow for this conversation" })).toBeNull();
  });

  it("once the detail is read, its class wins over the log's private hint", async () => {
    // the call's network_blocked named a private address, but the ask itself is a public one
    const { class: _, ...publicDetail } = PRIVATE;
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_PRIVATE({
            detail: { ...publicDetail, hosts: [{ host: "files.slack.com", port: 443 }] },
            scopes: ["once", "always"],
          }),
        }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, {
      locale: "en",
    });
    expect(
      await screen.findByText("files.slack.com", { selector: '[data-part="network-host"] code' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /^Allow this time|^Add to this device/ }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /^Allow on this device/ })).toBeNull();
    expect(container.querySelector('[data-variant="private"]')).toBeNull();
  });

  it("the private card is the private one from the log before the read, in Chinese", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "zh" });
    const card = await screen.findByRole("group", {
      name: "允许访问 db.internal:5432？",
    });
    expect(card.querySelector("button")?.textContent).toBe("拒绝");
  });
});

it("discloses the exact command and bundled server switch before a one-call decision", async () => {
  stubApi({
    "GET /api/v1/orgs/o1/approvals/ap1": () =>
      json(200, {
        approval: APPROVAL_COMMAND({
          command: {
            ...DETAIL,
            enableOutsideSandbox: true,
            outsideExec: { command: "pwd", cwd: "/work", timeoutMs: 60000 },
          },
        }),
      }),
  });
  renderPage(<ApprovalCard orgId="o1" item={item()} />, { locale: "en" });
  expect(await screen.findByText(en.approval.command.enable)).toBeTruthy();
  expect(screen.getByText("pwd")).toBeTruthy();
  expect(screen.getByText(/in \/work/)).toBeTruthy();
});

const externalReview = {
  complete: true,
  reason: null,
  digest: createHash("sha256").update("external").digest("hex"),
  missing: [],
  scopes: { go: "turn" as const },
};
const openExternal = () =>
  json(200, {
    events: [
      {
        conversationId: "c1",
        seq: 2,
        type: "external_request",
        payload: {
          requestId: "q1",
          options: [{ id: "go", answer: { decision: "allow" } }],
          review: { ...externalReview, text: "external" },
        },
      },
    ],
  });

describe("approval review regressions", () => {
  afterEach(() => vi.useRealTimers());
  function seeded(command: string) {
    const client = testQueryClient();
    const view = APPROVAL_COMMAND({ command: { ...DETAIL, command } });
    client.setQueryData(keys.org("o1").approval("ap1"), view);
    return { client, view };
  }
  it.each(["cache", "fromRead", "unmount", "local", "request_answered", "request_closed"])(
    "protects a sibling after %s",
    async (source) => {
      const { client } = seeded("echo first");
      client.setQueryData(keys.org("o1").approval("ap2"), APPROVAL_COMMAND({ id: "ap2" }));
      const calls = stubApi({
        "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
          json(200, { approval: APPROVAL_COMMAND({ status: "approved", scope: "once" }) }),
        "GET /api/v1/orgs/o1/conversations/c1/events?after=1&limit=1": openExternal,
        "POST /api/v1/orgs/o1/conversations/c1/external-requests/q1": () =>
          json(409, { error: { code: `conversation.${source}`, message: "conflict" } }),
      });
      const external = source.startsWith("request");
      const cards = (show: boolean) => (
        <div role="log">
          {show &&
            (external ? (
              <ExternalRequestCard
                orgId="o1"
                conversationId="c1"
                item={{
                  requestId: "q1",
                  seq: 2,
                  review: externalReview,
                  title: "External",
                  options: [
                    {
                      id: "go",
                      label: { en: "Allow external", zh: "允许" },
                      answer: { decision: "allow" },
                    },
                  ],
                  answered: null,
                  closed: null,
                }}
              />
            ) : (
              <ApprovalCard orgId="o1" item={item()} fromRead={source === "fromRead"} />
            ))}
          <ApprovalCard key="second" orgId="o1" item={item({ approvalId: "ap2" })} />
        </div>
      );
      const { rerender } = renderPage(cards(true), { client });
      if (external) await screen.findByRole("button", { name: "Allow for this turn" });
      vi.useFakeTimers({ toFake: ["performance"] });
      if (source === "unmount") rerender(pageElement(cards(false), { client }));
      else if (external || source === "local")
        fireEvent.click(
          screen.getAllByRole("button", {
            name: external ? "Allow for this turn" : "Allow once",
          })[0] as HTMLButtonElement,
        );
      else
        act(() => {
          client.setQueryData(
            keys.org("o1").approval("ap1"),
            APPROVAL_COMMAND({ status: "denied" }),
          );
        });
      await waitFor(() =>
        expect(
          document.querySelectorAll('[data-part="approval-block"][data-pending]'),
        ).toHaveLength(1),
      );
      vi.advanceTimersByTime(100);
      fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
      await act(async () => {});
      expect(calls.some((c) => c.url.includes("ap2/decision"))).toBe(false);
    },
  );
  it("gates short multiline commands and keeps both ends", () => {
    const { client } = seeded(`echo first${"\n".repeat(20)}rm -rf ~`);
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.getByRole("button", { name: "View full text" })).toBeTruthy();
    expect(document.body.textContent).toContain("rm -rf ~");
  });
  it("rejects the second click on a 301-point command", async () => {
    const { client } = seeded("🧪".repeat(301));
    const calls = stubApi({});
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    vi.useFakeTimers({ toFake: ["performance"] });
    fireEvent.click(screen.getByRole("button", { name: "View full text" }));
    vi.advanceTimersByTime(100);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await act(async () => {});
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(501);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await act(async () => {});
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
  it("separates omission copy and focuses the expanded command", async () => {
    const { client } = seeded("z".repeat(301));
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    const omission = screen.getByText(/1 character omitted/);
    expect(omission.closest("pre,code")).toBeNull();
  });
  it("focuses the full command on disclosure", async () => {
    const { client } = seeded("z".repeat(301));
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    await userEvent.click(screen.getByRole("button", { name: "View full text" }));
    expect(document.activeElement?.getAttribute("data-part")).toBe("command-text");
    expect(document.activeElement?.getAttribute("aria-label")).toContain("Full command");
  });
  it("makes invisible characters visible in the command and compact summary", () => {
    stubWindowWidth(390);
    const { client } = seeded("ab\u202ecd\u200b");
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    for (const part of ["command-text", "approval-context"]) {
      const value = document.querySelector(`[data-part="${part}"]`)?.textContent;
      expect(value).toContain("U+202E");
      expect(value).toContain("U+200B");
      expect(value).not.toMatch(/[\u202e\u200b]/);
    }
  });
  it("allows a verified empty shell command", () => {
    const { client } = seeded("");
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("Empty command")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" })).toHaveProperty("disabled", false);
  });
  it.each(["failure", "timeout"])("keeps external denial available on resume %s", async (mode) => {
    const client = testQueryClient();
    client.setQueryData(keys.org("o1").conversation("c1").events(), { events: [], turnsBefore: 0 });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events?after=1&limit=1": openExternal,
      "GET /api/v1/orgs/o1/conversations/c1/events": () =>
        mode === "failure" ? json(503, {}) : new Promise<Response>(() => {}),
      "POST /api/v1/orgs/o1/conversations/c1/external-requests/q1": () =>
        json(409, { error: { code: "conversation.request_closed", message: "closed" } }),
    });
    renderPage(
      <ExternalRequestCard
        orgId="o1"
        conversationId="c1"
        item={{
          requestId: "q1",
          seq: 2,
          review: externalReview,
          title: "External",
          answered: null,
          closed: null,
          options: [
            { id: "go", label: { en: "Allow", zh: "允许" }, answer: { decision: "allow" } },
            { id: "no", label: { en: "Reject", zh: "拒绝" }, answer: { decision: "deny" } },
          ],
        }}
      />,
      { client },
    );
    await screen.findByRole("button", { name: "Allow for this turn" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent(document, new Event("visibilitychange"));
    expect(screen.getByRole("button", { name: "Reject" })).toHaveProperty("disabled", false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(mode === "failure" ? 1 : 15001);
    });
    vi.useRealTimers();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow for this turn" })).toHaveProperty(
      "disabled",
      true,
    );
    const reject = screen.getByRole("button", { name: "Reject" });
    expect(reject).toHaveProperty("disabled", false);
    fireEvent.click(reject);
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ optionId: "no" }),
    );
  });
  it("copies the exact original command despite visible escapes", async () => {
    const command = `${"x".repeat(301)}\u202e\u200b⚠️👨‍👩‍👧‍👦\x1b\x08`;
    const { client } = seeded(command);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    fireEvent.click(screen.getByRole("button", { name: "View full text" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(writeText).toHaveBeenCalledWith(command);
  });
  it("preserves standard emoji but exposes stray joiners, selectors and controls", () => {
    stubWindowWidth(390);
    const emoji = "⚠️👨‍👩‍👧‍👦👩🏽‍💻";
    const { client } = seeded(`${emoji}a\u200db\ufe0f\x1b\x08🚀\u200d🚀`);
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    for (const part of ["command-text", "approval-context"]) {
      const value = document.querySelector(`[data-part="${part}"]`)?.textContent;
      expect(value).toContain(`${emoji}a⟦U+200D⟧b⟦U+FE0F⟧⟦U+001B⟧⟦U+0008⟧🚀⟦U+200D⟧🚀`);
    }
  });
  it("exposes isolated tag characters and extra variation selectors", () => {
    const { client } = seeded("⚠️\ufe0f\u{e0061}\u{e0100}\t\u0000");
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    expect(document.querySelector("pre")?.textContent).toBe(
      "⚠️⟦U+FE0F⟧⟦U+E0061⟧⟦U+E0100⟧⟦U+0009⟧⟦U+0000⟧",
    );
  });
  it("never splits an emoji at either preview boundary", () => {
    const { client } = seeded(`${"a".repeat(149)}👩🏽‍💻${"x".repeat(10)}⚠️${"z".repeat(149)}`);
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    const code = Array.from(document.querySelectorAll("pre"), (node) => node.textContent);
    expect(code).toEqual(["a".repeat(149), "z".repeat(149)]);
    expect(screen.getByText("16 characters omitted")).toBeTruthy();
  });
  it("counts compact approvals once per log per commit", async () => {
    stubWindowWidth(390);
    const client = testQueryClient();
    const ids = Array.from({ length: 12 }, (_, i) => String(i));
    for (const id of ids)
      client.setQueryData(keys.org("o1").approval(id), APPROVAL_COMMAND({ id }));
    const scans = vi.spyOn(Element.prototype, "querySelectorAll");
    try {
      const cards = (rows: string[]) => (
        <div role="log">
          {rows.map((approvalId) => (
            <ApprovalCard key={approvalId} orgId="o1" item={item({ approvalId })} />
          ))}
        </div>
      );
      const { rerender } = renderPage(cards(ids), { client });
      const count = () =>
        scans.mock.calls.filter(([selector]) => selector.includes("approval-footer")).length;
      await act(async () => {});
      expect(count()).toBe(1);
      expect(screen.getByText("12 of 12")).toBeTruthy();
      rerender(pageElement(cards(ids.slice(2)), { client }));
      await act(async () => {});
      expect(count()).toBe(2);
      expect(screen.getByText("10 of 10")).toBeTruthy();
    } finally {
      scans.mockRestore();
    }
  });
  it("keeps the focused denial button mounted across compact resize", () => {
    const { setWidth } = stubWindowWidth(680);
    const client = testQueryClient();
    client.setQueryData(
      keys.org("o1").approval("ap1"),
      APPROVAL_COMMAND({ kind: "tool", command: null, input: { id: "x1" } }),
    );
    const { command: _, ...tool } = item({ input: { id: "x1" } });
    renderPage(<ApprovalCard orgId="o1" item={tool} />, { client });
    const deny = screen.getByRole("button", { name: "Deny…" });
    deny.focus();
    for (const width of [320, 680]) {
      setWidth(width);
      expect(document.activeElement === deny).toBe(true);
      expect(screen.getByRole("button", { name: "Deny…" }) === deny).toBe(true);
    }
  });
  it("accepts a verified empty command and labels it", () => {
    const { client } = seeded("x");
    client.setQueryData(
      keys.org("o1").approval("ap1"),
      APPROVAL_COMMAND({ kind: "tool", command: null, input: { command: "" } }),
    );
    const { command: _, ...tool } = item({ input: { command: "" } });
    renderPage(<ApprovalCard orgId="o1" item={tool} />, { client });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("Empty command")).toBeTruthy();
    expect(document.querySelector("button[data-approval-grant]")).toBeTruthy();
  });
  it("recovers a failed foreground read on reconnect", async () => {
    const { client, view } = seeded("x");
    let reads = 0;
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        ++reads === 1 ? json(503, {}) : json(200, { approval: view }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByRole("button", { name: "Retry" });
    fireEvent(window, new Event("online"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Allow once" })).toHaveProperty("disabled", false),
    );
  });
  it("times out a stalled resume and rechecks when online", async () => {
    const { client, view } = seeded("x");
    let reads = 0;
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        ++reads === 1 ? new Promise<Response>(() => {}) : json(200, { approval: view }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} />, { client });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15001);
    });
    vi.useRealTimers();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    fireEvent(window, new Event("online"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Allow once" })).toHaveProperty("disabled", false),
    );
    expect(reads).toBe(2);
  });
});
