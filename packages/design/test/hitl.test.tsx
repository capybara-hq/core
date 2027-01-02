import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalBlock,
  type ApprovalBlockProps,
  approvalArgs,
  ConnectBlock,
  DesignProvider,
  QuestionBlock,
  type QuestionField,
  QueuedMessage,
  QueuePaused,
} from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";
import { css, parseCss } from "./css-rules";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const pending = (over: Partial<ApprovalBlockProps> = {}): ApprovalBlockProps => ({
  tool: "Acme 工单: 发送消息",
  toolKey: "mcp__acme_tickets__send_message",
  input: { text: "你好", channel: "#示例-支持", notify_all: true },
  keyArgs: ["channel"],
  scopes: ["once", "session", "always"],
  policy: "策略：发消息需审批",
  state: { kind: "pending" },
  onApprove: () => {},
  onDeny: () => {},
  ...over,
});

describe("ApprovalBlock (§6.16.11)", () => {
  it("shows the summary above the arguments, and nothing without one", () => {
    const { container, rerender } = wrap(
      <ApprovalBlock {...pending({ summary: "添加市场源 https://x" })} />,
    );
    const el = container.querySelector('[data-part="summary"]');
    expect(el?.textContent).toBe("添加市场源 https://x");
    const grid = container.querySelector('[data-part="kv"]') as Element;
    expect(el?.compareDocumentPosition(grid)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    rerender(
      <DesignProvider locale="zh">
        <ApprovalBlock {...pending()} />
      </DesignProvider>,
    );
    expect(container.querySelector('[data-part="summary"]')).toBeNull();
  });

  it("also gates commands in a tool input", async () => {
    const command = `echo ${"甲".repeat(400)}`;
    wrap(<ApprovalBlock {...pending({ input: { command } })} />);
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "查看全文" }));
    expect(screen.getByRole("button", { name: "批准" })).toBeTruthy();
  });

  it("offers only the scopes the request allows", () => {
    wrap(<ApprovalBlock {...pending({ scopes: ["once"] })} />);
    expect(screen.getByRole("button", { name: "批准" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本会话内都批准" })).toBeNull();
    expect(screen.queryByRole("button", { name: "总是批准" })).toBeNull();
  });

  it("renders one approve button per scope and passes the scope", async () => {
    const onApprove = vi.fn();
    wrap(<ApprovalBlock {...pending({ onApprove })} />);
    expect(screen.getByRole("button", { name: "批准" }).getAttribute("data-variant")).toBe(
      "primary",
    );
    await userEvent.click(screen.getByRole("button", { name: "本会话内都批准" }));
    await userEvent.click(screen.getByRole("button", { name: "总是批准" }));
    expect(onApprove.mock.calls).toEqual([["session"], ["always"]]);
  });

  it("is the accent-outlined group and always shows the model-visible key", () => {
    const { container } = wrap(<ApprovalBlock {...pending()} />);
    const card = container.querySelector('[data-part="approval-block"]');
    expect(card?.getAttribute("role")).toBe("group");
    expect(card?.getAttribute("data-pending")).toBe("true");
    expect(container.querySelector('[data-part="tool-key"]')?.textContent).toBe(
      "mcp__acme_tickets__send_message",
    );
    expect(screen.getByText("策略：发消息需审批").getAttribute("data-part")).toBe("card-note");
  });

  it("lists every argument, the key arguments first, non-strings as compact JSON", () => {
    expect(
      approvalArgs({ text: "hi", channel: "#c", n: { a: [1, 2] }, b: true, z: null }, [
        "channel",
        "missing",
      ]),
    ).toEqual([
      ["channel", "#c"],
      ["text", "hi"],
      ["n", '{"a":[1,2]}'],
      ["b", "true"],
      ["z", "null"],
    ]);
    const { container } = wrap(<ApprovalBlock {...pending()} />);
    const keys = [...container.querySelectorAll('[data-part="kv-key"]')].map((e) => e.textContent);
    expect(keys).toEqual(["channel", "text", "notify_all"]);
  });

  it("opens the whole input as JSON in place, and says when there are no arguments", async () => {
    wrap(<ApprovalBlock {...pending()} />);
    await userEvent.click(screen.getByRole("button", { name: "查看完整输入" }));
    const json = screen.getByText(/"notify_all": true/);
    expect(json.tagName).toBe("PRE");
    cleanup();
    wrap(<ApprovalBlock {...pending({ input: {} })} />);
    expect(screen.getByText("无参数")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看完整输入" })).toBeNull();
  });

  it("Deny… asks for an optional reason the model sees", async () => {
    const onDeny = vi.fn();
    wrap(<ApprovalBlock {...pending({ onDeny })} />);
    await userEvent.click(screen.getByRole("button", { name: "拒绝…" }));
    expect(screen.queryByRole("button", { name: "批准" })).toBeNull();
    expect(screen.getByText("原因会写入会话，模型能看到")).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "拒绝原因" }), "太危险");
    const deny = screen.getByRole("button", { name: "拒绝" });
    expect(deny.getAttribute("data-variant")).toBe("danger");
    await userEvent.click(deny);
    expect(onDeny).toHaveBeenCalledWith("太危险");
  });

  it("reserves IME and repeat in the denial reason", async () => {
    const onDeny = vi.fn();
    wrap(<ApprovalBlock {...pending({ onDeny })} />);
    await userEvent.click(screen.getByRole("button", { name: "拒绝…" }));
    const field = screen.getByRole("textbox");
    for (const init of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }])
      fireEvent.keyDown(field, { key: "Enter", ...init });
    expect(onDeny).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onDeny).toHaveBeenCalledOnce();
  });
  it("Deny with an empty reason passes none; Cancel goes back", async () => {
    const onDeny = vi.fn();
    wrap(<ApprovalBlock {...pending({ onDeny })} />);
    await userEvent.click(screen.getByRole("button", { name: "拒绝…" }));
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "批准" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "拒绝…" }));
    await userEvent.type(screen.getByRole("textbox", { name: "拒绝原因" }), "   ");
    await userEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onDeny).toHaveBeenCalledWith(undefined);
  });

  it("disables the actions while busy", () => {
    wrap(<ApprovalBlock {...pending({ state: { kind: "pending", busy: true } })} />);
    expect((screen.getByRole("button", { name: "批准" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "拒绝…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("collapses to one line naming who, the tool, its key, the scope and when", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({
          state: {
            kind: "decided",
            decision: "approved",
            who: "grant",
            when: "10:32",
            scope: "once",
          },
        })}
      />,
    );
    const line = container.querySelector('[data-part="tool-line"]');
    expect(line?.textContent).toBe(
      "grant 批准了 Acme 工单: 发送消息 mcp__acme_tickets__send_message · 仅这一次 · 10:32",
    );
    expect(container.querySelector('[data-part="approval-block"]')).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a denial names the reason", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({
          state: {
            kind: "decided",
            decision: "denied",
            who: "grant",
            when: "10:35",
            reason: "先别写",
          },
        })}
      />,
    );
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toBe(
      "grant 拒绝了 Acme 工单: 发送消息 mcp__acme_tickets__send_message · 「先别写」 · 10:35",
    );
  });

  it("speaks English", () => {
    wrap(<ApprovalBlock {...pending()} />, "en");
    expect(screen.getByText("Approval needed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve for this conversation" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny…" })).toBeTruthy();
  });
});

describe("the command review variant (auto mode spec §5.4)", () => {
  const ask = (over: Partial<ApprovalBlockProps> = {}): ApprovalBlockProps =>
    pending({
      tool: "Bash",
      toolKey: "Bash",
      input: {},
      scopes: ["once", "session"],
      command: {
        kind: "command",
        command: "rm -rf build && pnpm build",
        reason: "Deletes build output and rebuilds",
      },
      ...over,
    });

  it("asks to run the command, shows the review's reason and the command as code", () => {
    const { container } = wrap(<ApprovalBlock {...ask()} />);
    expect(screen.getByRole("group", { name: "智能体想运行这条命令，允许吗？" })).toBeTruthy();
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "Deletes build output and rebuilds",
    );
    expect(container.querySelector('[data-part="code-block"]')?.textContent).toBe(
      "rm -rf build && pnpm build",
    );
    expect(container.querySelector('[data-part="command"]')).toBeNull();
  });

  it("offers both scopes the approval offers, once primary, and the command's deny", async () => {
    const onApprove = vi.fn();
    wrap(<ApprovalBlock {...ask({ onApprove })} />);
    const once = screen.getByRole("button", { name: "允许一次" });
    expect(once.getAttribute("data-variant")).toBe("primary");
    expect(screen.getByRole("button", { name: "本会话允许同类" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    await userEvent.click(once);
    await userEvent.click(screen.getByRole("button", { name: "本会话允许同类" }));
    expect(onApprove.mock.calls).toEqual([["once"], ["session"]]);
  });

  it("a classifier ask offers once only: never 本会话允许同类", () => {
    wrap(<ApprovalBlock {...ask({ scopes: ["once"] })} />);
    expect(screen.getByRole("button", { name: "允许一次" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本会话允许同类" })).toBeNull();
  });

  it("a write names the path, not the tool key the detail carries as its command", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          tool: "Write",
          toolKey: "Write",
          command: {
            kind: "write",
            command: "Write",
            path: "/etc/capybara/config.yaml",
            reason: "Writes outside the workspace",
          },
        })}
      />,
    );
    expect(screen.getByRole("group", { name: "智能体想写入这个文件，允许吗？" })).toBeTruthy();
    const code = container.querySelector('[data-part="code-block"]') as Element;
    expect(code.textContent).toBe("路径/etc/capybara/config.yaml");
    expect(code.textContent).not.toBe("Write");
  });

  it("a read asks to read its path; a lead replaces the reason, a detail follows it", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          tool: "Read",
          toolKey: "Read",
          command: {
            kind: "read",
            command: "Read",
            path: "/tmp/outside.txt",
            reason: "Approve the exact proposed directory",
            lead: "这个文件不在智能体现在可以读取的范围内。",
            detail: "Rule detail",
          },
        })}
      />,
    );
    expect(screen.getByRole("group", { name: "智能体想读取这个文件，允许吗？" })).toBeTruthy();
    expect(container.querySelector('[data-part="command-reason"]')?.textContent).toBe(
      "这个文件不在智能体现在可以读取的范围内。",
    );
    expect(container.querySelector('[data-part="command-detail"]')?.textContent).toBe(
      "Rule detail",
    );
    expect(container.textContent).not.toContain("Approve the exact proposed directory");
    const code = container.querySelector('[data-part="code-block"]') as Element;
    expect(code.textContent).toBe("路径/tmp/outside.txt");
  });

  it("allows 300 code points including emoji and a literal ellipsis in one step", async () => {
    const onApprove = vi.fn();
    const command = `${"中".repeat(298)}🦊…`;
    wrap(
      <ApprovalBlock {...ask({ command: { kind: "command", command, reason: "r" }, onApprove })} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(onApprove).toHaveBeenCalledWith("once");
  });

  it("allows ten CRLF lines in one step without a preview", async () => {
    const command = `echo start${"\r\n".repeat(9)}echo end`;
    const onApprove = vi.fn();
    const { container } = wrap(
      <ApprovalBlock {...ask({ command: { kind: "command", command, reason: "r" }, onApprove })} />,
    );
    expect(container.querySelector("pre")?.textContent).toBe(command);
    expect(screen.queryByRole("button", { name: "查看全文" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "允许一次" }));
    expect(onApprove).toHaveBeenCalledWith("once");
  });

  it("reveals both ends of 301 code points before any grant, including keyboard activation", async () => {
    const prefix = `${"中".repeat(149)}🦊${"x".repeat(150)}`;
    const onApprove = vi.fn();
    const card = (tail: string) => (
      <ApprovalBlock
        {...ask({ command: { kind: "command", command: prefix + tail, reason: "r" }, onApprove })}
      />
    );
    const { container, rerender } = wrap(card("甲"));
    expect(container.textContent).toContain("🦊");
    expect(container.textContent).toContain("中间省略了 1 个字符");
    expect(container.textContent).toContain("甲");
    expect(screen.queryByRole("button", { name: /允许/ })).toBeNull();
    expect(screen.getByRole("button", { name: "拒绝" })).toHaveProperty("disabled", false);
    screen.getByRole("button", { name: "查看全文" }).focus();
    await userEvent.keyboard("{Control>}{Enter}{/Control}{Enter}");
    expect(onApprove).not.toHaveBeenCalled();
    expect(screen.getByText(`${prefix}甲`)).toBeTruthy();
    expect(container.querySelector('[data-part="code-block-copy"]')).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "本会话允许同类" }));
    expect(onApprove).toHaveBeenCalledWith("session");
    rerender(<DesignProvider locale="zh">{card("乙")}</DesignProvider>);
    expect(container.textContent).toContain("乙");
    expect(screen.getByRole("button", { name: "查看全文" })).toBeTruthy();
  });

  it.each([
    ["once", "已允许（一次）"],
    ["session", "已允许（本会话同类）"],
  ] as const)("an approval with scope %s reads %s", (scope, word) => {
    const { container } = wrap(
      <ApprovalBlock
        {...ask({
          state: { kind: "decided", decision: "approved", who: "grant", when: "10:32", scope },
        })}
      />,
    );
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toBe(
      `${word} Bash · grant · 10:32`,
    );
    expect(container.querySelector('[data-part="approval-block"]')).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a denial names the reason; expiry and cancel name no one", () => {
    const denied = wrap(
      <ApprovalBlock
        {...ask({
          state: {
            kind: "decided",
            decision: "denied",
            who: "grant",
            when: "10:35",
            reason: "Too broad",
          },
        })}
      />,
    );
    expect(denied.container.querySelector('[data-part="tool-line"]')?.textContent).toBe(
      "已拒绝 Bash · grant · 「Too broad」 · 10:35",
    );
    cleanup();
    const expired = wrap(
      <ApprovalBlock
        {...ask({ state: { kind: "decided", decision: "expired", who: "", when: "" } })}
      />,
    );
    expect(expired.container.textContent).toContain("已过期");
  });

  it("never reads 已跳过: a message cannot skip a command approval", () => {
    const skipped = wrap(
      <ApprovalBlock
        {...ask({ state: { kind: "decided", decision: "skipped", who: "grant", when: "10:36" } })}
      />,
    );
    expect(skipped.container.textContent).toContain("已取消");
    expect(skipped.container.textContent).not.toContain("已跳过");
  });

  it("speaks English", () => {
    wrap(<ApprovalBlock {...ask()} />, "en");
    expect(screen.getByText("The agent wants to run this command. Allow?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Allow this kind for this conversation" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });
});

const choice: QuestionField = {
  key: "category",
  label: "类别",
  kind: "enum",
  options: ["服务费", "办公租金"],
  allowOther: true,
  required: true,
};

describe("QuestionBlock buttons (choices: one mechanism for confirm and one-value forms)", () => {
  const confirm = {
    key: "done",
    label: "完成",
    kind: "boolean" as const,
    required: true,
    choices: [
      { value: true, label: "完成" },
      { value: false, label: "取消" },
    ],
  };

  it("a confirm form: body under a short title, 完成 primary first, 取消, an action; a press answers at once", async () => {
    const onAnswer = vi.fn();
    const onOpen = vi.fn();
    const { container } = wrap(
      <QuestionBlock
        title="请在浏览器中完成：登录"
        body="请登录你的账号，完成后交还。"
        fields={[confirm]}
        action={{ label: "打开浏览器面板", icon: "globe", onClick: onOpen }}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    expect(container.querySelector('[data-part="question-body"]')?.textContent).toBe(
      "请登录你的账号，完成后交还。",
    );
    // no switch and no Answer button: the choices are the answer
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "回答" })).toBeNull();
    const buttons = Array.from(container.querySelectorAll(".cb-hcard-actions button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["完成", "取消", "打开浏览器面板"]);
    expect(buttons[0]?.getAttribute("data-variant")).toBe("primary");
    expect(buttons[1]?.getAttribute("data-variant")).not.toBe("primary");
    await userEvent.click(screen.getByRole("button", { name: "打开浏览器面板" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onAnswer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onAnswer).toHaveBeenCalledWith({ done: false });
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("a one-value required enum renders as one button", async () => {
    const onAnswer = vi.fn();
    wrap(
      <QuestionBlock
        title="智能体正在等待：页面出现“支付成功”"
        fields={[
          {
            key: "end",
            label: "结束等待",
            kind: "enum",
            options: ["end"],
            required: true,
            choices: [{ value: "end", label: "结束等待" }],
          },
        ]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.queryByRole("radio")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "结束等待" }));
    expect(onAnswer).toHaveBeenCalledWith({ end: "end" });
  });

  it("more than two choice buttons mark the row to stack at compact; two do not", () => {
    const field = (n: number) => ({
      key: "pick",
      label: "选择",
      kind: "enum" as const,
      options: Array.from({ length: n }, (_, i) => `o${i}`),
      required: true,
      choices: Array.from({ length: n }, (_, i) => ({ value: `o${i}`, label: `选项 ${i}` })),
    });
    const three = wrap(
      <QuestionBlock title="三个" fields={[field(3)]} state={{ kind: "pending" }} />,
    );
    expect(three.container.querySelector(".cb-hcard-actions")?.getAttribute("data-stack")).toBe(
      "true",
    );
    three.unmount();
    const two = wrap(
      <QuestionBlock title="两个" fields={[field(2)]} state={{ kind: "pending" }} />,
    );
    expect(two.container.querySelector(".cb-hcard-actions")?.hasAttribute("data-stack")).toBe(
      false,
    );
  });

  it("choices on an optional field draw the ordinary control", () => {
    wrap(
      <QuestionBlock
        title="T"
        fields={[{ ...confirm, required: false }]}
        state={{ kind: "pending" }}
        onAnswer={() => {}}
      />,
    );
    expect(screen.getByRole("switch")).toBeTruthy();
    expect(screen.getByRole("button", { name: "回答" })).toBeTruthy();
  });
});

describe("QuestionBlock (§6.16.12)", () => {
  it("answers with the picked option", async () => {
    const onAnswer = vi.fn();
    const { container } = wrap(
      <QuestionBlock
        title="保留哪一个类别？"
        fields={[choice]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
        onSkip={() => {}}
      />,
    );
    expect(screen.getByRole("group", { name: "保留哪一个类别？" })).toBeTruthy();
    expect(container.querySelector('[data-part="question-title"]')?.textContent).toBe(
      "保留哪一个类别？",
    );
    const option = screen.getByRole("radio", { name: "办公租金" });
    for (const init of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }])
      fireEvent.keyDown(option, { key: "Enter", ...init });
    expect(option.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(option);
    expect(
      container.querySelector('[data-part="option"][aria-checked="true"]')?.textContent,
    ).toContain("办公租金");
    await userEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenCalledWith({ category: "办公租金" });
  });

  it("offers Other with free text when allowOther", async () => {
    const onAnswer = vi.fn();
    wrap(
      <QuestionBlock
        title="保留哪一个类别？"
        fields={[choice]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: "其他" }), "差旅费");
    expect(
      (screen.getByRole("radio", { name: /其他/ }) as HTMLElement).getAttribute("aria-checked"),
    ).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenCalledWith({ category: "差旅费" });
  });

  it("m12: the Other text box is not inside the radio (whose children are presentational)", async () => {
    wrap(
      <QuestionBlock
        title="保留哪一个类别？"
        fields={[choice]}
        state={{ kind: "pending" }}
        onAnswer={() => {}}
      />,
    );
    const box = screen.getByRole("textbox", { name: "其他" });
    expect(box.closest('[role="radio"]')).toBeNull();
    const other = screen.getByRole("radio", { name: /其他/ });
    await userEvent.click(other);
    expect(other.getAttribute("aria-checked")).toBe("true");
  });

  it("no Other row without allowOther; a required field must be filled", async () => {
    const onAnswer = vi.fn();
    wrap(
      <QuestionBlock
        title="保留哪一个类别？"
        fields={[{ ...choice, allowOther: false }]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.queryByRole("textbox", { name: "其他" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByText("必填")).toBeTruthy();
  });

  it("multi-select fields use checkboxes and answer a list", async () => {
    const onAnswer = vi.fn();
    wrap(
      <QuestionBlock
        title="选几个"
        fields={[{ key: "k", label: "k", kind: "multi", options: ["a", "b", "c"] }]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "a" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "c" }));
    await userEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenCalledWith({ k: ["a", "c"] });
  });

  it("text, number and boolean fields", async () => {
    const onAnswer = vi.fn();
    wrap(
      <QuestionBlock
        title="填表"
        fields={[
          { key: "name", label: "名称", kind: "string" },
          { key: "n", label: "数量", kind: "number" },
          { key: "ok", label: "确认", kind: "boolean" },
        ]}
        state={{ kind: "pending" }}
        onAnswer={onAnswer}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: "名称" }), "Acme");
    await userEvent.type(screen.getByRole("spinbutton", { name: "数量" }), "3");
    await userEvent.click(screen.getByRole("switch", { name: "确认" }));
    await userEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenCalledWith({ name: "Acme", n: 3, ok: true });
  });

  it("shows the full URL as a link that opens in a new tab", () => {
    const url = "https://portal.acme.example/oauth/consent?session=7f3a2c&very=long";
    wrap(
      <QuestionBlock
        title="需要你在浏览器里确认授权"
        url={url}
        fields={[]}
        state={{ kind: "pending" }}
        onSkip={() => {}}
      />,
    );
    const link = screen.getByRole("link", { name: url });
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("data-part")).toBe("question-url");
    expect(screen.getByRole("link", { name: "打开链接" }).getAttribute("href")).toBe(url);
    expect(screen.getByText("完成后回到这里继续")).toBeTruthy();
  });

  it("never links a non-http(s) URL", () => {
    wrap(
      <QuestionBlock title="t" url="javascript:alert(1)" fields={[]} state={{ kind: "pending" }} />,
    );
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("collapses to the question and the answer pairs", () => {
    const { container } = wrap(
      <QuestionBlock
        title="保留哪一个类别？"
        fields={[choice]}
        state={{ kind: "answered", pairs: [["类别", "服务费"]], who: "grant" }}
      />,
    );
    const lines = [...container.querySelectorAll('[data-part="tool-line"]')].map(
      (l) => l.textContent,
    );
    expect(lines).toEqual(["保留哪一个类别？", "服务费 · grant"]);
    cleanup();
    const two = wrap(
      <QuestionBlock
        title="填表"
        fields={[]}
        state={{
          kind: "answered",
          pairs: [
            ["名称", "Acme"],
            ["数量", "3"],
          ],
        }}
      />,
    );
    expect(two.container.textContent).toContain("名称：Acme");
    expect(two.container.textContent).toContain("数量：3");
  });

  it("uses an explicit cancellation label", () => {
    const card = wrap(
      <QuestionBlock title="q" fields={[]} state={{ kind: "cancelled", label: "Turn ended" }} />,
      "en",
    );
    expect(card.container.textContent).toContain("Turn ended");
  });
  it("skipped (a message was sent instead), cancelled and expired", () => {
    const { container } = wrap(
      <QuestionBlock title="q" fields={[]} state={{ kind: "skipped", who: "grant" }} />,
    );
    expect(container.textContent).toContain("已跳过：直接回复了消息 · grant");
    expect(container.querySelector('[data-part="question-done"]')?.getAttribute("data-state")).toBe(
      "skipped",
    );
    cleanup();
    const c = wrap(<QuestionBlock title="q" fields={[]} state={{ kind: "cancelled" }} />);
    expect(c.container.textContent).toContain("已取消");
    expect(c.container.textContent).not.toContain("已跳过");
    expect(
      c.container.querySelector('[data-part="question-done"]')?.getAttribute("data-state"),
    ).toBe("cancelled");
    cleanup();
    const e = wrap(<QuestionBlock title="q" fields={[]} state={{ kind: "expired" }} />);
    expect(e.container.textContent).toContain("已过期");
  });

  it("skipped and cancelled in English", () => {
    const s = wrap(
      <QuestionBlock title="q" fields={[]} state={{ kind: "skipped", who: "You" }} />,
      "en",
    );
    expect(s.container.textContent).toContain("Skipped: replied with a message · You");
    cleanup();
    const c = wrap(<QuestionBlock title="q" fields={[]} state={{ kind: "cancelled" }} />, "en");
    expect(c.container.textContent).toContain("Cancelled");
  });
});

describe("ConnectBlock (§6.16.13)", () => {
  it("names the service and why, says it only affects you, and connects", async () => {
    const onConnect = vi.fn();
    const { container } = wrap(
      <ConnectBlock service="Acme 文档" reason="连接 Acme 文档 后才能读取" onConnect={onConnect} />,
    );
    expect(container.querySelector('[data-part="connect-initial"]')?.textContent).toBe("A");
    expect(screen.getByText("只影响你")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "连接" }));
    expect(onConnect).toHaveBeenCalled();
  });

  it("closed is one line", () => {
    const { container } = wrap(
      <ConnectBlock service="Acme 文档" reason="r" closed={{ who: "grant", when: "10:36" }} />,
    );
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toBe(
      "grant 已连接 Acme 文档 · 10:36",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("QueuedMessage (§6.16.14)", () => {
  const handlers = () => ({
    onCopy: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onSendNow: vi.fn(),
  });

  it("is a dashed bubble with named actions", async () => {
    const h = handlers();
    const { container } = wrap(<QueuedMessage text="再按收款人汇总" {...h} />);
    expect(container.querySelector('[data-part="bubble"]')?.getAttribute("data-queued")).toBe(
      "true",
    );
    expect(screen.getByText("排队中").getAttribute("data-part")).toBe("queued-label");
    for (const name of ["复制", "编辑", "删除"]) {
      expect(screen.getByRole("button", { name }).getAttribute("data-part")).toBe("icon-button");
    }
    await userEvent.click(screen.getByRole("button", { name: "立即发送" }));
    await userEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(h.onSendNow).toHaveBeenCalled();
    expect(h.onDelete).toHaveBeenCalled();
  });

  it("edits in place", async () => {
    const h = handlers();
    const onSave = vi.fn();
    const onCancelEdit = vi.fn();
    wrap(
      <QueuedMessage
        text="顺便把 PDF 也重新生成"
        editing
        onSave={onSave}
        onCancelEdit={onCancelEdit}
        {...h}
      />,
    );
    const box = screen.getByRole("textbox", { name: "编辑排队消息" });
    expect((box as HTMLTextAreaElement).value).toBe("顺便把 PDF 也重新生成");
    for (const init of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }]) {
      fireEvent.keyDown(box, { key: "Escape", ...init });
      fireEvent.keyDown(box, { key: "Enter", metaKey: true, ...init });
    }
    expect(onCancelEdit).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    await userEvent.type(box, "一下");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith("顺便把 PDF 也重新生成一下");
    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onCancelEdit).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "立即发送" })).toBeNull();
  });

  it("paused: bubbles without actions, then one line to continue", async () => {
    const onContinue = vi.fn();
    wrap(
      <>
        <QueuedMessage text="a" paused {...handlers()} />
        <QueuePaused count={2} onContinue={onContinue} />
      </>,
    );
    expect(screen.queryByRole("button", { name: "立即发送" })).toBeNull();
    const line = screen.getByText("运行已停止，队列已暂停（2 条）");
    expect(line.getAttribute("data-part")).toBe("queued-paused");
    await userEvent.click(screen.getByRole("button", { name: "继续发送" }));
    expect(onContinue).toHaveBeenCalled();
  });

  it("a queued skill invocation shows its chip before the arguments", () => {
    const { container } = wrap(<QueuedMessage text="9" skill="/fix-issue" {...handlers()} />);
    const b = container.querySelector('[data-part="bubble"]') as Element;
    expect(b.querySelector('[data-part="bubble-skill"]')?.textContent).toBe("/fix-issue");
    expect(b.textContent).toBe("/fix-issue9");
  });

  it("paused for a reason: the reason replaces the default line", () => {
    wrap(<QueuePaused count={1} text="技能已不可用，队列已暂停" onContinue={vi.fn()} />);
    expect(screen.getByText("技能已不可用，队列已暂停").getAttribute("data-part")).toBe(
      "queued-paused",
    );
    expect(screen.queryByText(/运行已停止/)).toBeNull();
  });

  it("speaks English", () => {
    wrap(<QueuedMessage text="a" {...handlers()} />, "en");
    const actions = screen.getByText("Queued").parentElement as HTMLElement;
    for (const name of ["Copy", "Edit", "Delete", "Send now"]) {
      expect(within(actions).getByRole("button", { name })).toBeTruthy();
    }
  });
});

describe("a decider as a person (§6.16.11, §6.16.12)", () => {
  const person = { name: "Ada", avatarUrl: null };
  const decided = (
    who: string | (typeof person & { initialFrom?: string }),
  ): ApprovalBlockProps["state"] => ({
    kind: "decided",
    decision: "approved",
    who,
    when: "10-20 14:32",
    scope: "once",
  });

  it("draws an approval's who as a PersonName and keeps a string as text", () => {
    const { container, rerender } = wrap(
      <ApprovalBlock {...pending({ state: decided(person) })} />,
      "en",
    );
    const name = container.querySelector('[data-part="person-name"]') as HTMLElement;
    expect(name.querySelector("[data-part=person-name-text]")?.textContent).toBe("Ada");
    expect(name.getAttribute("data-size")).toBe("16");
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toContain(
      "Ada approved",
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    rerender(
      <DesignProvider locale="en">
        <ApprovalBlock {...pending({ state: decided("你") })} />
      </DesignProvider>,
    );
    expect(container.querySelector('[data-part="person-name"]')).toBeNull();
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toContain(
      "你 approved",
    );
  });

  it("draws a denied approval's who as a PersonName too", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({
          state: { kind: "decided", decision: "denied", who: person, when: "10-20 14:32" },
        })}
      />,
      "en",
    );
    expect(container.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
    expect(container.querySelector('[data-part="tool-line"]')?.textContent).toContain("Ada denied");
  });

  it("draws a network ask's decider as a PersonName after the hosts", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({
          network: { hosts: ["files.slack.com"], command: "curl https://files.slack.com" },
          state: {
            kind: "decided",
            decision: "approved",
            who: person,
            when: "10-20 14:32",
            hosts: ["files.slack.com"],
          },
        })}
      />,
      "en",
    );
    const line = container.querySelector('[data-part="tool-line"][data-network="true"]');
    const key = line?.querySelector('[data-part="tool-key"]') as HTMLElement;
    expect(key.textContent).toContain("files.slack.com");
    expect(key.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("draws a command review's decider as a PersonName after the tool key", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({
          tool: "Bash",
          toolKey: "Bash",
          scopes: ["once", "session"],
          command: { kind: "command", command: "pnpm build", reason: "Builds" },
          state: {
            kind: "decided",
            decision: "approved",
            who: person,
            when: "10:36",
            scope: "once",
          },
        })}
      />,
      "en",
    );
    const line = container.querySelector('[data-part="tool-line"][data-command="true"]');
    const key = line?.querySelector('[data-part="tool-key"]') as HTMLElement;
    expect(key.textContent).toContain("Bash");
    expect(key.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
  });

  it("draws who skipped a question (wrote instead) as a PersonName", () => {
    const { container } = wrap(
      <QuestionBlock title="Which?" fields={[]} state={{ kind: "skipped", who: person }} />,
      "en",
    );
    const name = container.querySelector('[data-part="person-name"]') as HTMLElement;
    expect(name.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
    expect(name.getAttribute("data-size")).toBe("16");
  });

  it("draws the viewer as You with their own initial (initialFrom)", () => {
    const { container } = wrap(
      <ApprovalBlock
        {...pending({ state: decided({ ...person, name: "You", initialFrom: "Grant" }) })}
      />,
      "en",
    );
    expect(container.querySelector('[data-part="person-name-text"]')?.textContent).toBe("You");
    expect(container.querySelector('[data-part="avatar"]')?.textContent).toBe("G");
  });

  it("draws a question's answerer as a PersonName and keeps a string as text", () => {
    const field: QuestionField = { key: "k", label: "Which?", kind: "enum", options: ["a", "b"] };
    const answered = (who: string | typeof person) => (
      <QuestionBlock
        title="Which?"
        fields={[field]}
        state={{ kind: "answered", pairs: [["Which?", "a"]], who }}
      />
    );
    const { container, rerender } = wrap(answered(person), "en");
    expect(container.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    rerender(<DesignProvider locale="en">{answered("system")}</DesignProvider>);
    expect(container.querySelector('[data-part="person-name"]')).toBeNull();
    expect(container.textContent).toContain("system");
  });
});

describe("external approval evidence", () => {
  const show = (text: string) =>
    wrap(
      <ApprovalBlock
        {...pending({
          input: {},
          scopes: [],
          externalReview: { text, id: "e" },
          actions: [
            { id: "yes", label: "Grant", kind: "once", onSelect: vi.fn() },
            { id: "no", label: "Reject", kind: "reject", onSelect: vi.fn() },
          ],
        })}
      />,
      "en",
    );
  it.each([
    ["🧪".repeat(300), false],
    ["🧪".repeat(301), true],
    [`${"line\r\n".repeat(9)}end`, false],
    [`${"line\n".repeat(10)}end`, true],
  ] as const)("gates explicit actions at the text boundary %#", (text, long) => {
    show(text);
    expect(!!screen.queryByRole("button", { name: "Grant" })).toBe(!long);
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    if (long) fireEvent.click(screen.getByRole("button", { name: "View full text" }));
    expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
    expect(document.querySelector('[data-part="command-text"]')?.textContent).toContain(text);
  });
  it.each([
    ["command", "false"],
    ["file_path", "/a/b"],
    ["patch", "-old\n+new"],
  ])("shows a single %s without a prefix", (key, value) => {
    show(JSON.stringify({ input: { [key]: value } }));
    expect(document.querySelector('[data-part="command-text"]')?.textContent).toBe(value);
  });
  it("keeps the command's indentation and copies original line endings and marked controls", () => {
    const command = "echo start \\\r\n  first\n\tsecond\u200b  \n";
    show(JSON.stringify({ input: { command } }));
    const pre = screen.getByText(/echo start/);
    expect(pre.textContent).toBe(command.replace("\r\n", "\n").replace("\u200b", "⟦U+200B⟧"));
    const range = document.createRange();
    range.selectNodeContents(pre);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    expect(window.getSelection()?.getRangeAt(0).toString()).toBe(pre.textContent);
    const setData = vi.fn();
    fireEvent.copy(pre, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", command);
    window.getSelection()?.removeAllRanges();
  });
  it("bounds multiline values and preserves every key, duplicate, large integer and control", () => {
    show(
      '{"tool":"shell","input":"first\\nAllow once","extra\u202e":{"x":"\u200b,}"},"extra":9007199254740993,"extra":null,"__proto__":false}',
    );
    fireEvent.click(screen.getByRole("button", { name: "View full text" }));
    const fields = document.querySelectorAll('[data-part="review-field"]');
    expect(Array.from(fields, (f) => f.querySelector("span")?.textContent)).toEqual([
      "Input",
      "Other information · extra⟦U+202E⟧",
      "Other information · x",
      "Other information · extra",
      "Other information · extra",
      "Other information · __proto__",
    ]);
    expect(fields[0]?.querySelector("pre")?.textContent).toBe("first\nAllow once");
    expect(fields[2]?.textContent).toContain("⟦U+200B⟧,}");
    expect(fields[3]?.textContent).toContain("9007199254740993");
    expect(fields[4]?.textContent).toContain("null");
    expect(fields[5]?.textContent).toContain("false");
  });
  it("labels array elements and empty containers without showing the envelope", () => {
    show('[1,2,{},[],""]');
    expect(
      Array.from(
        document.querySelectorAll('[data-part="review-field"] > :last-child'),
        (node) => node.textContent,
      ),
    ).toEqual(["1", "2", "Empty object", "Empty list", '""']);
  });
  it.each(["{invalid\nraw", "null"])("shows verbatim fallback for %s", (text) => {
    show(text);
    expect(document.querySelector('[data-part="command-text"]')?.textContent).toBe(text);
  });
});

describe("local approval disclosure", () => {
  it("uses the interface font for labels and monospace for code", () => {
    const rules = parseCss(css("local-approval.css"));
    expect(
      rules.find((r) => r.selector === ".cb-local-approval .cb-hcard-command")?.decls[
        "font-family"
      ],
    ).toBe("var(--cb-font-prose)");
    expect(
      rules.find((r) => r.selector.includes(".cb-local-approval pre"))?.decls["font-family"],
    ).toBe("var(--cb-font-code)");
  });
  function show(text: string) {
    const onSelect = vi.fn();
    wrap(
      <ApprovalBlock
        {...pending({
          externalReview: { id: "review", text },
          actions: [
            { id: "yes", label: "Once", kind: "once", onSelect },
            { id: "no", label: "Deny", kind: "reject", deny: true, onSelect },
          ],
        })}
      />,
      "en",
    );
    return onSelect;
  }
  function body() {
    const expand = screen.queryByRole("button", { name: "View full text" });
    if (expand) fireEvent.click(expand);
    return document.querySelector('[data-part="command-text"]')?.textContent;
  }
  it.each(["itemId", "threadId", "turnId", "approvalId", "callId", "toolCallId", "conversationId"])(
    "keeps %s in a tool input",
    (name) => {
      show(JSON.stringify({ tool: "delete", input: { [name]: "customer-42" } }));
      expect(body()).toContain("customer-42");
    },
  );
  it.each([
    [
      '{"input":{"command":"pwd"},"options":[{"id":"yes","decision":"allow","scope":"once","kind":"allow_always"}]}',
      "allow_always",
    ],
    [
      '{"input":{"command":"pwd"},"options":[{"id":"yes","decision":"allow","scope":"once","effect":"Allow delete once with the exact captured input"}]}',
      "delete",
    ],
    [
      '{"input":{"command":"pwd"},"options":[{"id":"yes","decision":"allow","scope":"once","scope":"session"}]}',
      "session",
    ],
    ['{"options":[{"id":"yes","kind":"Bash"}]}', "Bash"],
    ['{"tool":"delete","input":{"command":"echo ok"}}', "delete"],
    ['{"tool":"Read","tool":"Bash","input":{"path":"here"}}', "Bash"],
    ['{"tool":"execCommandApproval","input":{"callId":"alone"}}', "alone"],
    ['{"tool":"Bash"}', "Bash"],
    ['{"tool":"mcp","input":{"availableDecisions":["accept"]}}', "accept"],
    ['{"options":[]}', "Empty list"],
    ['{"rawOptions":{}}', "Empty object"],
    ['{"options":[{}]}', "Empty object"],
    ['{"input":{"command":"   "}}', '"   "'],
    ['{"missing":["unexpected"],"input":{"path":"here"}}', "unexpected"],
    ['{"options":[{"id":"yes","decision":"grant_root_forever"}]}', "grant_root_forever"],
    ['{"options":[{"id":"yes","scope":"always"}]}', "always"],
    ['{"options":[{"id":"yes","scope":"session"}]}', "session"],
    ['{"options":[{"id":"yes","kind":"allow_always"}]}', "allow_always"],
    ['{"options":[{"id":"yes","decision":"deny"}]}', "deny"],
    ['{"options":[{"id":"unoffered","decision":"allow"}]}', "unoffered"],
    [
      '{"options":[{"id":"yes","effect":"Approve similar actions for this session (decision: acceptForSession)"}]}',
      "similar actions",
    ],
    [
      '{"networkApproval":{"host":"a.test"},"options":[{"id":"yes","effect":"Allow network access to b.test for this turn (decision: accept; pending requests to the same target may be approved together)"}]}',
      "b.test",
    ],
  ])("keeps unproven data %#", (text, expected) => {
    show(text);
    expect(body()).toContain(expected);
  });
  it.each(["false", "[]", '"not an object"'])(
    "ignores %s when choosing a network title",
    (value) => {
      show(`{"tool":"Read","networkApproval":${value},"input":{"path":"here"}}`);
      expect(document.querySelector('[data-part="card-title"]')?.textContent).toContain(
        "read files",
      );
    },
  );
  it("does not gate a short value because of JSON whitespace", () => {
    show(`{${" ".repeat(320)}"input":{"command":"pwd"}}`);
    expect(screen.getByRole("button", { name: "Once" })).toBeTruthy();
  });
  it("folds complete lines and counts omitted lines without cutting the first word", () => {
    const line = "x".repeat(160);
    show(
      JSON.stringify({
        input: { command: [line, ...Array(9).fill("middle"), "last"].join("\r\n") },
      }),
    );
    expect(screen.queryByRole("button", { name: "Once" })).toBeNull();
    expect(document.querySelector('[data-part="command-text"]')?.textContent).toContain(line);
    expect(document.querySelector('[data-part="command-omission"]')?.textContent).toMatch(
      /\d+ lines? /,
    );
  });
  it("counts omitted characters without splitting a grapheme on a single line", () => {
    show(`${"x".repeat(149)}🧑‍💻${"y".repeat(150)}`);
    expect(screen.getByText("3 characters omitted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Once" })).toBeNull();
  });
  it("copies a triple-clicked last line ending just outside its pre", () => {
    show(JSON.stringify({ input: { command: "first\nlast\u200b" } }));
    const pre = screen.getByText(/first/);
    const range = document.createRange();
    range.setStart(pre.firstChild as Text, 6);
    range.setEndAfter(pre);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const copy = vi.fn();
    fireEvent.copy(pre, { clipboardData: { setData: copy } });
    expect(copy).toHaveBeenCalledWith("text/plain", "last\u200b");
    selection?.removeAllRanges();
  });
  it("maps partial selections and lines back to the original, preserving literal markers", () => {
    const second = "  a⟦U+200B⟧b\u200bc\u202ed\r\n";
    show(JSON.stringify({ input: { command: `first\r\n${second}last` } }));
    const pre = screen.getByText(/first/);
    const node = pre.firstChild as Text;
    const range = document.createRange();
    expect(node.data).not.toContain("\r");
    range.setStart(node, 6);
    range.setEnd(node, node.length - 4);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const copy = vi.fn();
    fireEvent.copy(pre, { clipboardData: { setData: copy } });
    expect(copy).toHaveBeenLastCalledWith("text/plain", second);
    range.setStart(node, node.data.indexOf("b⟦"));
    range.setEnd(node, node.data.indexOf("d\n"));
    fireEvent.copy(pre, { clipboardData: { setData: copy } });
    expect(copy).toHaveBeenLastCalledWith("text/plain", "b\u200bc\u202e");
    selection?.removeAllRanges();
  });
  it.each(["dialog", "alertdialog", "menu", "listbox", "native", "picker", "modal"])(
    "yields both body shortcuts to an open %s only",
    (kind) => {
      const select = show("pwd");
      const layer = document.createElement(kind === "native" ? "dialog" : "div");
      if (kind === "native") layer.setAttribute("open", "");
      else if (kind === "picker") layer.dataset.part = "composer-picker-panel";
      else if (kind === "modal") layer.setAttribute("aria-modal", "true");
      else layer.setAttribute("role", kind);
      layer.textContent = "Layer";
      document.body.append(layer);
      const keys = () => {
        fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
        fireEvent.keyDown(document.body, { key: "Escape" });
      };
      try {
        keys();
        expect(select).not.toHaveBeenCalled();
        layer.hidden = true;
        keys();
        expect(select).toHaveBeenCalledTimes(2);
      } finally {
        layer.remove();
      }
    },
  );
  it("leaves Escape for the open side panel", () => {
    const select = show("pwd");
    const panel = document.createElement("aside");
    panel.dataset.part = "right-panel";
    document.body.append(panel);
    try {
      expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
      expect(select).not.toHaveBeenCalled();
      panel.style.display = "none";
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(select).toHaveBeenCalledOnce();
    } finally {
      panel.remove();
    }
  });
});
