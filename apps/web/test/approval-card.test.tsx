import { Button } from "@capybara-hq/design";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { SubagentPanel } from "../src/components/conversation/SubagentPanel";
import { SigningCard, useSigningRetry } from "../src/components/SigningCard";
import { ApiClientError } from "../src/lib/api";
import type { Approval, CommandAskDetail } from "../src/lib/approvals";
import type { CommandAsk } from "../src/lib/conversations";
import { delegationsQuery } from "../src/lib/query/signing";
import { outsideSubject, statementChallenge } from "../src/lib/signing";
import type { ApprovalItem } from "../src/lib/timeline";
import { bodyOf, json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderPage, testQueryClient } from "./support/render";
import { fakePasskey, signingRequest } from "./support/signing";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

vi.mock("../src/components/conversation/useConversation", () => ({
  useConversation: () => ({
    events: [
      {
        seq: 1,
        runId: "r1",
        type: "approval_requested",
        createdAt: EXPIRES,
        payload: {
          approvalId: "ap1",
          callId: "call_1",
          toolKey: "demo_sign",
          input: {},
          expiresAt: EXPIRES,
          signatureRequired: true,
        },
      },
    ],
    people: {},
    state: { drafts: [] },
  }),
}));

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

  it("while the approval read is pending: the event's clipped command, disabled buttons, no session scope", async () => {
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
    // before the authoritative read answers: the log's clipped copy, only one scope, all disabled
    const once = await screen.findByRole("button", { name: "允许一次" });
    expect(once).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: "本会话允许同类" })).toBeNull();
    const code = container.querySelector('[data-part="code-block"]') as Element;
    expect(Array.from(code.textContent ?? "")).toHaveLength(300);
    expect(code.textContent?.endsWith("…")).toBe(true);

    // the read answers: both scopes become offered and the buttons interactive
    await act(async () => {
      answer(json(200, { approval: APPROVAL_COMMAND() }));
    });
    expect(await screen.findByRole("button", { name: "本会话允许同类" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "允许一次" })).toHaveProperty("disabled", false);
    expect(container.querySelector('[data-part="code-block"]')?.textContent).toBe("rm -rf build");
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
    expect(screen.getByRole("button", { name: "Allow for this conversation" })).toBeTruthy();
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

  it("explains replacement on the pending private card before signing", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: APPROVAL_PRIVATE({
            detail: { ...PRIVATE, replacingHosts: ["db.internal:5432"] },
          }),
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "en" });
    expect(
      await screen.findByText(
        "The remembered approval for db.internal:5432 is invalid. Approving replaces it.",
      ),
    ).toBeTruthy();
  });

  it("private card offers Allow on this device and Deny only", async () => {
    const calls = stubApi({
      // even a view listing a run grant gets no "Allow this time"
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
      name: "Allow reaching the private address db.internal:5432 on this device?",
    });
    const allow = screen.getByRole("button", { name: /^Allow on this device/ });
    await vi.waitFor(() => expect(allow.hasAttribute("disabled")).toBe(false));
    expect(
      [...card.querySelectorAll("button")].map((b) => b.textContent?.replace(/Applies.*$/, "")),
    ).toEqual(["Allow on this device", "Deny"]);
    expect(card.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    await userEvent.setup().click(allow);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "always",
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
    expect(await screen.findByRole("button", { name: "Allow once" })).toBeTruthy();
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
    expect(await screen.findByRole("button", { name: /^Allow this time/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Allow on this device/ })).toBeNull();
    expect(container.querySelector('[data-variant="private"]')).toBeNull();
  });

  it("the private card is the private one from the log before the read, in Chinese", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => new Promise<Response>(() => {}) });
    renderPage(<ApprovalCard orgId="o1" item={privateItem()} />, { locale: "zh" });
    const card = await screen.findByRole("group", {
      name: "允许在这台设备上访问内网地址 db.internal:5432？",
    });
    expect(
      [...card.querySelectorAll("button")].map((b) => b.textContent?.replace(/从下一条.*$/, "")),
    ).toEqual(["在这台设备上允许", "拒绝"]);
  });
});

const boundConversation = () => json(200, { conversation: { deviceId: "e1" } });
const machineRoutes = (state = "off", pinned = true) => {
  const keys = pinned
    ? [{ keyId: "other", credentialId: "AQ", fingerprint: "fp", pinnedDeviceIds: ["e1"] }]
    : [];
  return {
    "GET /api/v1/orgs/o1/devices/e1/machine-consents": () =>
      json(200, {
        keys,
        keysEpoch: "current",
        consent: { outsideSandbox: state, hostServices: "off", services: [] },
      }),
    "GET /api/v1/orgs/o1/signing-keys": () => json(200, { keys }),
  };
};
it.each([
  ["directory", "/private", ["/private"]],
  ["private-host", "db.corp:443", ["db.corp:443"]],
  ["host-call", "all", ["browser.preview", '{"option":"all"}']],
  [
    "machine-consent",
    JSON.stringify({
      switch: "host-services",
      service: "browser.preview",
      entry: "run.js",
      digest: `sha256:${"1234567890abcdef".repeat(4)}`,
      argsDigest: "hash",
    }),
    ["host-services", "browser.preview", "run.js", `sha256:${"1234567890abcdef".repeat(4)}`],
  ],
] as const)(
  "shows %s bindings independently of misleading prose",
  async (kind, subject, fields) => {
    const request = await signingRequest(kind, subject);
    request.statement.text.en = "Allow /project";
    request.challenge = await statementChallenge(request.statement);
    stubApi({
      ...machineRoutes(),
      "GET /api/v1/orgs/o1/devices": () => json(200, { items: [{ id: "e1", name: "Laptop" }] }),
    });
    renderPage(<SigningCard orgId="o1" deviceId="e1" request={request} />);
    await screen.findByText("Allow /project");
    for (const value of fields) expect(screen.getByText(value)).toBeTruthy();
    expect(await screen.findByText("Laptop · e1")).toBeTruthy();
  },
);
it.each(["never", "unpinned"])(
  "checks live eligibility before signing after %s",
  async (change) => {
    const passkey = fakePasskey();
    let stale = false;
    const request = await signingRequest("machine-consent");
    const routes = machineRoutes();
    const path = "GET /api/v1/orgs/o1/devices/e1/machine-consents";
    stubApi({
      ...routes,
      [path]: () =>
        stale
          ? machineRoutes(change === "never" ? "never" : "off", change !== "unpinned")[path]()
          : routes[path](),
    });
    renderPage(<SigningCard orgId="o1" deviceId="e1" request={request} />);
    const button = await screen.findByRole("button", { name: en.signing.allow });
    stale = true;
    await userEvent.setup().click(button);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: en.signing.allow })).toBeNull(),
    );
    expect(passkey.get).not.toHaveBeenCalled();
  },
);
it("blocks a wrong device even with a matching conversation label and a fresh challenge", async () => {
  const key = fakePasskey();
  const request = await signingRequest();
  request.statement.deviceId = "d1";
  request.challenge = await statementChallenge(request.statement);
  stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": boundConversation,
    "GET /api/v1/orgs/o1/approvals/ap1": () =>
      json(200, {
        approval: APPROVAL_COMMAND({ conversationId: "other", signingRequests: [request] }),
      }),
  });
  renderPage(<ApprovalCard orgId="o1" conversationId="c1" item={item()} />);
  await screen.findByText(en.signing.mismatch);
  expect(screen.getByText("d1")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Sign" }) as HTMLButtonElement).disabled).toBe(true);
  expect(key.get).not.toHaveBeenCalled();
});
it("shows a private predecessor warning and allows a reviewed cross-account replacement", async () => {
  const key = fakePasskey();
  const request = await signingRequest("delegation");
  const { replacesDelegationId: _id, ...other } = request;
  const offer = { ...other, replacesOtherAccount: true as const };
  const calls = stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": () =>
      json(200, { conversation: { id: "c1", deviceId: "e1", title: "Release notes" } }),
    "GET /api/v1/orgs/o1/devices/e1/delegations": () => json(200, { delegations: [] }),
    "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
      new Response(null, { status: 204 }),
  });
  renderPage(<SigningCard orgId="o1" conversationId="c1" request={offer} />);
  expect(await screen.findByText(/another person.s access/i)).toBeTruthy();
  expect(document.body.textContent).toContain("Release notes");
  expect(document.body.textContent).toContain("c1");
  const sign = screen.getByRole("button", { name: "Sign" });
  await waitFor(() => expect(sign.hasAttribute("disabled")).toBe(false));
  await userEvent.setup().click(sign);
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/assertion"))).toBe(true));
  expect(key.get).toHaveBeenCalledTimes(1);
});
it("requires a new review if the hidden predecessor changes during signing", async () => {
  fakePasskey();
  const request = await signingRequest("delegation");
  const { replacesDelegationId: _id, ...other } = request;
  stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": () =>
      json(200, { conversation: { id: "c1", deviceId: "e1", title: "Notes" } }),
    "GET /api/v1/orgs/o1/devices/e1/delegations": () => json(200, { delegations: [] }),
    "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
      json(409, {
        error: {
          code: "conflict",
          message: "Changed",
          details: [{ reason: "delegation_replaced" }],
        },
      }),
    "POST /api/v1/orgs/o1/signing-requests/req/review": () =>
      json(201, { signingRequest: request }),
  });
  renderPage(
    <SigningCard
      orgId="o1"
      conversationId="c1"
      request={{ ...other, replacesOtherAccount: true }}
    />,
  );
  const sign = await screen.findByRole("button", { name: "Sign" });
  await waitFor(() => expect(sign.hasAttribute("disabled")).toBe(false));
  const user = userEvent.setup();
  await user.click(sign);
  const renew = await screen.findByText(en.signing.renew);
  expect(sign.hasAttribute("disabled")).toBe(true);
  await user.click(renew);
  await waitFor(() => expect(sign.hasAttribute("disabled")).toBe(false));
  expect(screen.queryByText(en.signing.otherAccount)).toBeNull();
});
it.each(["failed", "changed"])("blocks cached delegation data after a %s refresh", async (mode) => {
  const key = fakePasskey();
  const client = testQueryClient();
  const expiresAt = Date.now() + 90000;
  const scope = {
    conversationId: "c1",
    kinds: ["directory", "private-host", "host-service", "outside-sandbox"],
    directories: ["/private"],
    hosts: ["db.internal"],
    services: ["browser.preview"],
    serviceScopes: { "browser.preview": { z: 1, a: true } },
    expiresAt,
  };
  const request = await signingRequest("delegation", JSON.stringify(scope));
  const prior = await signingRequest(
    "delegation",
    JSON.stringify({ conversationId: "c1", kinds: ["directory"], directories: ["/other-tab"] }),
  );
  client.setQueryData(delegationsQuery("o1", "e1").queryKey, { delegations: [] });
  const path = "/api/v1/orgs/o1/devices/e1/delegations";
  const calls = stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": () =>
      json(200, { conversation: { id: "c1", deviceId: "e1", title: "Release" } }),
    [`GET ${path}`]: () =>
      mode === "failed"
        ? json(503, { error: { message: "Unavailable" } })
        : json(200, { delegations: [prior] }),
    "POST /api/v1/orgs/o1/signing-requests/req/review": () =>
      json(201, { signingRequest: { ...request, replacesDelegationId: prior.id } }),
  });
  renderPage(<SigningCard orgId="o1" conversationId="c1" request={request} customize />, {
    client,
  });
  await screen.findByText(en.signing.stale);
  const sign = screen.getByRole("button", { name: "Sign" }) as HTMLButtonElement;
  expect(sign.disabled).toBe(true);
  expect(calls.some((c) => c.method === "GET")).toBe(true);
  for (const part of [
    "/private",
    "db.internal",
    "browser.preview",
    '{"a":true,"z":1}',
    new Date(expiresAt).toISOString(),
    en.signing.outsideKind,
  ])
    expect(document.body.textContent).toContain(part);
  if (mode === "changed") {
    expect(screen.getByText(/other-tab/)).toBeTruthy();
    await userEvent.setup().click(screen.getByText(en.signing.renew));
    await waitFor(() => expect(sign.disabled).toBe(false));
  }
  expect(key.get).not.toHaveBeenCalled();
});
it("reviews the root delegation from the subagent panel and decides the child ask", async () => {
  fakePasskey();
  const request = await signingRequest("delegation");
  const approval = {
    ...APPROVAL_COMMAND({ conversationId: "child", signingRequests: [request] }),
    kind: "signature",
    rootConversationId: "c1",
    parentConversationId: "middle",
  };
  const calls = stubApi({
    "GET /api/v1/orgs/o1/conversations/child": () =>
      json(200, { conversation: { id: "child", deviceId: "e1", parentConversationId: "middle" } }),
    "GET /api/v1/orgs/o1/conversations/c1": () =>
      json(200, { conversation: { id: "c1", deviceId: "e1", title: "Root project" } }),
    "GET /api/v1/orgs/o1/devices/e1/delegations": () => json(200, { delegations: [] }),
    "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval }),
    "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
      new Response(null, { status: 204 }),
    "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
      json(200, { approval: { ...approval, status: "approved" } }),
  });
  renderPage(
    <SubagentPanel
      orgId="o1"
      parentId="middle"
      subagentId="child"
      contextWindowOf={() => undefined}
      reasoningOf={() => undefined}
      onBack={vi.fn()}
      onClose={vi.fn()}
      onFullscreen={vi.fn()}
    />,
  );
  await screen.findByText(/Root project/);
  const sign = await screen.findByRole("button", { name: "Sign" });
  await waitFor(() => expect(sign.hasAttribute("disabled")).toBe(false));
  await userEvent.setup().click(sign);
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
      "/api/v1/orgs/o1/signing-requests/req/assertion",
      "/api/v1/orgs/o1/approvals/ap1/decision",
    ]),
  );
});
async function pendingSignedCard() {
  const req = await signingRequest();
  const calls = stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": boundConversation,
    "GET /api/v1/orgs/o1/approvals/ap1": () =>
      json(200, { approval: APPROVAL_COMMAND({ signingRequests: [req] }) }),
    "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
      new Response(null, { status: 204 }),
    "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
      json(200, { approval: APPROVAL_COMMAND({ status: "approved" }) }),
  });
  renderPage(<ApprovalCard orgId="o1" item={item()} />);
  await screen.findByText(req.statement.text.en);
  return calls;
}
it("widening approve signs and posts assertion", async () => {
  fakePasskey();
  const calls = await pendingSignedCard();
  await userEvent.setup().click(screen.getByRole("button", { name: "Sign" }));
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
      "/api/v1/orgs/o1/signing-requests/req/assertion",
      "/api/v1/orgs/o1/approvals/ap1/decision",
    ]),
  );
});
it("cancelled passkey prompt leaves the card pending", async () => {
  fakePasskey().get.mockRejectedValue(new DOMException("cancel", "NotAllowedError"));
  const calls = await pendingSignedCard();
  await userEvent.setup().click(screen.getByRole("button", { name: "Sign" }));
  expect(await screen.findByText(en.signing.cancelled)).toBeTruthy();
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});
it("allow on this computer shows the machine text and signs a machine-consent", async () => {
  fakePasskey();
  const req = await signingRequest("machine-consent");
  const calls = stubApi({
    ...machineRoutes(),
    "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
      new Response(null, { status: 204 }),
  });
  renderPage(<SigningCard orgId="o1" deviceId="e1" request={req} />);
  expect(await screen.findByText(req.statement.text.en)).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: en.signing.allow }));
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      statement: req.statement,
    }),
  );
});

it.each([true, false])(
  "retries a signed external option once, preserving a reserved id only on start (%s)",
  async (start) => {
    fakePasskey();
    const request = await signingRequest("host-call");
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiClientError(
          409,
          "signature_required",
          "Sign",
          [],
          [{ signingRequest: request, ...(start ? { conversationId: "reserved" } : {}) }],
        ),
      )
      .mockResolvedValue({});
    stubApi({
      "POST /api/v1/orgs/o1/signing-requests/req/assertion": () =>
        new Response(null, { status: 204 }),
    });
    function Retry() {
      const signing = useSigningRetry("o1", "e1");
      return (
        <>
          <Button onClick={() => void signing.retry(send)}>Send</Button>
          {signing.dialog}
        </>
      );
    }
    renderPage(<Retry />);
    const user = userEvent.setup();
    await user.click(screen.getByText("Send"));
    await user.click(await screen.findByRole("button", { name: "Sign" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]).toEqual([
      { signingRequestId: "req", ...(start ? { conversationId: "reserved" } : {}) },
    ]);
  },
);

it("shows six bound command fields before the literal signed text and refuses changed dispatch data", async () => {
  const passkey = fakePasskey();
  const exec = {
    command: "pnpm build",
    cwd: "/atlas",
    env: { CI: "1", API_TOKEN: "secret" },
    timeoutMs: 120000,
    background: { outputPath: "build.log", retainUntilMs: 1800000000000 },
  };
  const req = await signingRequest("outside-sandbox", await outsideSubject(exec));
  stubApi({
    "GET /api/v1/orgs/o1/conversations/c1": boundConversation,
    "GET /api/v1/orgs/o1/approvals/ap1": () =>
      json(200, {
        approval: APPROVAL_COMMAND({
          command: { ...DETAIL, outsideExec: { ...exec, cwd: "/other" } },
          signingRequests: [req],
        }),
      }),
  });
  renderPage(<ApprovalCard orgId="o1" item={item()} />);
  await screen.findByText(en.signing.exact);
  for (const value of [
    "pnpm build",
    "/other",
    "CI, API_TOKEN",
    "120000",
    "build.log",
    new Date(1800000000000).toISOString(),
    req.statement.text.en,
  ])
    expect(screen.getByText(value)).toBeTruthy();
  expect(screen.queryByText(/secret/)).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Sign" }));
  expect(await screen.findByText(en.signing.problem)).toBeTruthy();
  expect(passkey.get).not.toHaveBeenCalled();
});
