import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalBlock,
  type ApprovalBlockProps,
  DesignProvider,
  NetworkBlockedFacts,
  registrableDomain,
} from "../src/index";
import { findNestedBoxes } from "../src/reference/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const ask = (over: Partial<ApprovalBlockProps> = {}): ApprovalBlockProps => ({
  tool: "Bash",
  toolKey: "Bash",
  input: {},
  scopes: ["once"],
  network: {
    hosts: ["files.slack.com"],
    command: "curl -sS https://files.slack.com/x",
    description: "Download the export",
  },
  state: { kind: "pending" },
  onApprove: () => {},
  onDeny: () => {},
  ...over,
});

const many = { hosts: ["files.slack.com", "api.github.com"], command: "npm install" };

describe("registrableDomain (a display aid)", () => {
  it.each([
    ["files.slack.com", "slack.com"],
    ["files.slack.com.evil.io", "evil.io"],
    ["slack.com", "slack.com"],
    ["a.b.example.co.uk", "example.co.uk"],
    ["mirrors.aliyun.com.cn", "aliyun.com.cn"],
    ["Files.Slack.COM.", "slack.com"],
    ["10.0.0.5", "10.0.0.5"],
    ["[::1]", "[::1]"],
    ["localhost", "localhost"],
  ])("%s → %s", (host, want) => {
    expect(registrableDomain(host)).toBe(want);
  });
});

describe("ApprovalBlock, network variant (network ask spec §6.5)", () => {
  it("supplements a single private command title only with a distinct domain", () => {
    const host = "files.example.com";
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          network: {
            variant: "private-command",
            hosts: [host],
            title: `Allow ${host}?`,
            command: "pwd",
          },
        })}
      />,
    );
    expect(container.querySelector('[data-part="registrable"]')?.textContent).toBe("example.com");
    expect(container.textContent?.split(host)).toHaveLength(2);
  });

  it("keeps every destination in a multi-host private command review", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          network: {
            ...many,
            variant: "private-command",
          },
          scopes: [],
        })}
      />,
    );
    expect(
      [...container.querySelectorAll('[data-part="network-host"] code')].map(
        (node) => node.textContent,
      ),
    ).toEqual(many.hosts);
  });

  it("one host: the title names it, the body the description, the command in code, the registrable domain prominent", () => {
    const { container } = wrap(<ApprovalBlock {...ask()} />);
    const group = screen.getByRole("group", { name: "智能体想访问 files.slack.com，允许吗？" });
    expect(group.getAttribute("data-pending")).toBe("true");
    expect(container.querySelector('[data-part="network-title"] code')?.textContent).toBe(
      "files.slack.com",
    );
    expect(
      screen.getByText("这条命令被这台设备的网络规则拦下了：Download the export"),
    ).toBeTruthy();
    expect(container.querySelector('[data-part="network-command"]')?.textContent).toBe(
      "curl -sS https://files.slack.com/x",
    );
    expect(container.querySelector('[data-part="registrable"]')?.textContent).toBe("slack.com");
    // no checkboxes for one host, no tool key, no argument grid
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(container.querySelector('[data-part="kv"]')).toBeNull();
    expect(screen.queryByText("需要你批准")).toBeNull();
  });

  it("offers only 这次允许 (primary, with its hint) and 拒绝 when only once is listed", async () => {
    const onApprove = vi.fn();
    wrap(<ApprovalBlock {...ask({ scopes: ["once"], onApprove })} />);
    const once = screen.getByRole("button", { name: "这次允许" });
    expect(once.getAttribute("data-variant")).toBe("primary");
    expect(screen.queryByRole("button", { name: /一直允许/ })).toBeNull();
    expect(screen.getByText("到智能体这次回复结束为止有效")).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    await userEvent.setup().click(once);
    expect(onApprove).toHaveBeenCalledWith("once", ["files.slack.com"]);
  });

  it("n hosts: a checkbox per host, all checked; the decision carries the checked ones; none checked disables approving", async () => {
    const onApprove = vi.fn();
    wrap(<ApprovalBlock {...ask({ network: many, onApprove })} />);
    expect(screen.getByRole("group", { name: "智能体想访问 2 个域名，允许吗？" })).toBeTruthy();
    expect(screen.getByText("这条命令被这台设备的网络规则拦下了。")).toBeTruthy();
    const boxes = within(screen.getByRole("group", { name: "域名" })).getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    for (const b of boxes) expect((b as HTMLInputElement).checked).toBe(true);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: "api.github.com" }));
    await user.click(screen.getByRole("button", { name: "这次允许" }));
    expect(onApprove).toHaveBeenCalledWith("once", ["files.slack.com"]);
    await user.click(screen.getByRole("checkbox", { name: "files.slack.com" }));
    expect((screen.getByRole("button", { name: "这次允许" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    // Deny stays available
    expect((screen.getByRole("button", { name: "拒绝" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("Deny asks for an optional reason, as for tool approvals", async () => {
    const onDeny = vi.fn();
    wrap(<ApprovalBlock {...ask({ onDeny })} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "拒绝" }));
    await user.type(screen.getByRole("textbox", { name: "拒绝原因" }), "不需要");
    await user.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onDeny).toHaveBeenCalledWith("不需要");
  });

  it("requires review for eleven network command lines", () => {
    wrap(
      <ApprovalBlock
        {...ask({ network: { hosts: ["db.test"], command: `${"a\n".repeat(10)}end` } })}
      />,
    );
    expect(screen.queryByRole("button", { name: "这次允许" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看全文" })).toBeTruthy();
  });

  it("long commands need review and model text is never markup", async () => {
    const command = `<b>bold</b>${"a".repeat(400)}`;
    const { container } = wrap(
      <ApprovalBlock {...ask({ network: { hosts: ["x.`y`.com"], command } })} />,
    );
    expect(container.querySelector("b")).toBeNull();
    expect(screen.queryByRole("button", { name: "这次允许" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "查看全文" }));
    expect(screen.getByText(command)).toBeTruthy();
  });

  it.each([
    [{ decision: "approved", scope: "once" }, "已允许（这次）"],
    [{ decision: "approved", scope: "session" }, "已允许本会话"],
    [{ decision: "denied" }, "已拒绝"],
    [{ decision: "expired" }, "已过期"],
    [{ decision: "skipped" }, "已跳过"],
  ] as const)("decided %o reads %s", (d, word) => {
    const { container } = wrap(
      <ApprovalBlock {...ask({ state: { kind: "decided", who: "张三", when: "10:41", ...d } })} />,
    );
    const line = container.querySelector('[data-part="tool-line"]');
    expect(line?.getAttribute("data-decision")).toBe(d.decision);
    expect(line?.textContent?.startsWith(word)).toBe(true);
    expect(line?.textContent).toContain("files.slack.com");
    if (d.decision === "expired") expect(line?.textContent).not.toContain("张三");
    else expect(line?.textContent).toContain("张三");
  });

  it("decided: the granted hosts and the reason", () => {
    const { container, rerender } = wrap(
      <ApprovalBlock
        {...ask({
          network: many,
          state: {
            kind: "decided",
            decision: "approved",
            scope: "once",
            who: "张三",
            when: "10:41",
            hosts: ["api.github.com"],
          },
        })}
      />,
    );
    const line = container.querySelector('[data-part="tool-line"]');
    expect(line?.textContent).toContain("api.github.com");
    expect(line?.textContent).not.toContain("files.slack.com");
    expect(container.querySelector('[data-part="network-fallback"]')).toBeNull();
    rerender(
      <DesignProvider locale="en">
        <ApprovalBlock
          {...ask({
            state: {
              kind: "decided",
              decision: "approved",
              scope: "once",
              who: "Ann",
              when: "10:41",
            },
          })}
        />
      </DesignProvider>,
    );
    expect(container.textContent).toContain("Allowed (this time)");
    expect(container.textContent).not.toContain("instead");
    rerender(
      <DesignProvider locale="en">
        <ApprovalBlock
          {...ask({
            state: { kind: "decided", decision: "denied", who: "Ann", when: "", reason: "no" },
          })}
        />
      </DesignProvider>,
    );
    expect(container.textContent).toContain("Denied files.slack.com · Ann · “no”");
  });

  it("a network ask offering once and always shows both, always with its timing hint", async () => {
    const onApprove = vi.fn();
    wrap(
      <ApprovalBlock
        {...ask({
          scopes: ["once", "always"],
          onApprove,
          network: { hosts: ["a.dev"], command: "curl a.dev", appliesAt: "next-use" },
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "这次允许" })).toBeTruthy();
    const always = screen.getByRole("button", { name: "加入此设备的列表" });
    expect(screen.getByText("下次使用这台设备时生效")).toBeTruthy();
    await userEvent.setup().click(always);
    expect(onApprove).toHaveBeenCalledWith("always", ["a.dev"]);
  });

  it("a list-only network ask offers only add-to-list, as the primary", () => {
    wrap(
      <ApprovalBlock
        {...ask({
          scopes: ["always"],
          network: { hosts: ["a.dev"], command: "curl a.dev", appliesAt: "files-reset" },
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: "这次允许" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "加入此设备的列表" }).getAttribute("data-variant"),
    ).toBe("primary");
    expect(screen.getByText("重建文件后生效")).toBeTruthy();
  });

  it("an always decision reads as added to the device's list", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          state: { kind: "decided", decision: "approved", who: "Ann", when: "", scope: "always" },
        })}
      />,
    );
    expect(container.textContent).toContain("已加入此设备的列表");
  });

  it("speaks English", () => {
    wrap(<ApprovalBlock {...ask({ network: many, scopes: ["once", "always"] })} />, "en");
    expect(
      screen.getByRole("group", { name: "The agent wants to reach 2 domains. Allow?" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow this time" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to this device's list" })).toBeTruthy();
    expect(screen.getByText("Until the agent finishes this reply")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("a tool approval may be skipped too", () => {
    const { container } = wrap(
      <ApprovalBlock
        tool="Acme"
        toolKey="acme__x"
        input={{}}
        scopes={["once"]}
        state={{ kind: "decided", decision: "skipped", who: "张三", when: "10:41" }}
      />,
    );
    expect(container.textContent).toContain("批准请求已跳过：Acme");
  });
});

describe("ApprovalBlock, private network variant (device model simplification §5.2)", () => {
  const priv = (over: Partial<ApprovalBlockProps> = {}) =>
    ask({
      scopes: ["once", "always"],
      network: {
        hosts: ["db.internal:5432", "10.0.0.7"],
        command: "psql -h db.internal",
        appliesAt: "next-command",
        variant: "private",
      },
      ...over,
    });

  it("asks to allow on this device: only that and Deny, no checkboxes, the decision covers all", async () => {
    const onApprove = vi.fn();
    const { container } = wrap(<ApprovalBlock {...priv({ onApprove })} />);
    const group = screen.getByRole("group", { name: "允许在这台设备上访问 2 个内网地址？" });
    expect(group.getAttribute("data-variant")).toBe("private");
    expect(screen.getByText("这条命令访问内网地址时被拦下了，需要你允许。")).toBeTruthy();
    // the addresses as requested, no registrable domain set apart, no checkboxes
    expect(
      [...container.querySelectorAll('[data-part="network-host"]')].map((e) => e.textContent),
    ).toEqual(["db.internal:5432", "10.0.0.7"]);
    expect(container.querySelector('[data-part="registrable"]')).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // a run grant is never offered, even when the page lists one
    expect(screen.queryByRole("button", { name: "这次允许" })).toBeNull();
    expect(
      within(group)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["在这台设备上允许", "拒绝"]);
    expect(screen.getByText("从下一条命令起生效")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "在这台设备上允许" }));
    expect(onApprove).toHaveBeenCalledWith("always", ["db.internal:5432", "10.0.0.7"]);
  });

  it("one address in English; decided on the device reads Allowed on this device", () => {
    const one = {
      hosts: ["10.0.0.7"],
      command: "curl 10.0.0.7",
      description: "Read the dashboard",
      variant: "private" as const,
    };
    wrap(<ApprovalBlock {...priv({ network: one })} />, "en");
    expect(
      screen.getByRole("group", {
        name: "Allow reaching the private address 10.0.0.7 on this device?",
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "This command was stopped at a private network address, which needs your approval: Read the dashboard",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow on this device" })).toBeTruthy();
    cleanup();
    const { container } = wrap(
      <ApprovalBlock
        {...priv({
          network: one,
          state: { kind: "decided", decision: "approved", who: "Ann", when: "", scope: "always" },
        })}
      />,
      "en",
    );
    expect(container.textContent).toContain("Allowed on this device 10.0.0.7 · Ann");
  });
});

describe("NetworkBlockedFacts", () => {
  it("states the org and address layers as text, no box inside a box, nothing for none", () => {
    const { container, rerender } = wrap(
      <NetworkBlockedFacts
        hosts={[
          { host: "api.foo.com", layer: "org" },
          { host: "10.0.0.5", layer: "address" },
        ]}
      />,
    );
    const facts = [...container.querySelectorAll('[data-part="network-fact"]')];
    expect(facts.map((f) => f.textContent)).toEqual([
      "api.foo.com 不在组织的网络白名单里，只有组织管理员能添加。",
      "10.0.0.5：这个地址指向内网或本机，智能体的命令不能访问。",
    ]);
    expect(facts[0]?.querySelector("code")?.textContent).toBe("api.foo.com");
    expect(screen.queryByRole("button")).toBeNull();
    expect(findNestedBoxes(container)).toEqual([]);
    rerender(
      <DesignProvider locale="zh">
        <NetworkBlockedFacts hosts={[]} />
      </DesignProvider>,
    );
    expect(container.querySelector('[data-part="network-facts"]')).toBeNull();
  });

  it("the org-layer action slot", async () => {
    const onSelect = vi.fn();
    wrap(
      <NetworkBlockedFacts
        hosts={[{ host: "api.foo.com", layer: "org" }]}
        action={{ label: "请管理员添加", onSelect }}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "请管理员添加" }));
    expect(onSelect).toHaveBeenCalled();
  });
});
