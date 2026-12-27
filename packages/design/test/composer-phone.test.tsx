import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRow,
  ComposerBox,
  type ComposerBoxProps,
  ConversationPage,
  DesignProvider,
  isShortPickerValue,
  type PickerProps,
  QuickActionList,
  QuickActions,
  shortDeviceLabel,
  shortModelLabel,
} from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";

// Phones (below 640; maintainer decision 2026-11-09, spec §5.4, §6.16.2, §6.16.27): the new
// conversation's layout, the composer's options button and sheet, the listed quick actions, and
// the effort label that was cut in half.

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const css = readFileSync(resolve(__dirname, "../src/styles/conversation-page.css"), "utf8");
/** The body of the `@media not all and (min-width: 600px)` blocks, joined. */
const phoneCss = [...css.matchAll(/@media not all and \(min-width: 600px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1])
  .join("\n");

function modelPicker(
  onPick: (id: string) => void = vi.fn(),
  value = "DeepSeek-V4.1-Flash",
): PickerProps {
  return {
    label: "切换模型",
    value,
    groups: [
      {
        label: "DeepSeek",
        items: [
          {
            id: "ds/flash",
            label: "DeepSeek-V4.1-Flash",
            checked: value === "DeepSeek-V4.1-Flash",
          },
          { id: "ds/pro", label: "DeepSeek-V4-Pro", checked: value === "DeepSeek-V4-Pro" },
        ],
      },
      { label: "Qwen", items: [{ id: "qw/max", label: "Qwen3.8-Max" }] },
    ],
    note: "从下一条消息起生效",
    onPick,
  };
}

function effortPicker(onPick: (id: string) => void = vi.fn(), value = "高"): PickerProps {
  return {
    label: "思考程度",
    value,
    groups: [
      {
        items: [
          { id: "low", label: "低", checked: value === "低" },
          { id: "high", label: "高", checked: value === "高" },
        ],
      },
    ],
    onPick,
  };
}

function devicePicker(onPick = vi.fn()): PickerProps {
  return {
    label: "切换设备",
    value: "个人设备",
    groups: [
      {
        items: [
          { id: "personal", label: "个人设备", checked: true },
          { id: "e2b", label: "个人设备（E2B 沙箱）", disabled: true, tag: "不可用" },
        ],
      },
    ],
    onPick,
  };
}

const box = (over: Partial<ComposerBoxProps> = {}) => (
  <ComposerBox
    segments={[]}
    onSubmit={() => {}}
    onChange={() => {}}
    placeholder="p"
    onAttach={() => {}}
    pickers={{ device: devicePicker(), model: modelPicker(), effort: effortPicker() }}
    send={{ mode: "send", disabled: true, onClick: () => {} }}
    {...over}
  />
);

it("shows a project warning in phone options and closes the sheet before inspecting it", async () => {
  const onInspect = vi.fn();
  wrap(
    box({
      pickers: {
        model: modelPicker(),
        device: {
          ...devicePicker(),
          value: "Laptop · core",
          locked: { hint: "Fixed device", warning: { label: "项目未加载", onInspect } },
        },
      },
    }),
  );
  const trigger = document.querySelector('[data-part="composer-options"]') as HTMLElement;
  expect(trigger.getAttribute("aria-label")).toContain("项目未加载");
  expect(trigger.querySelector('[data-part="options-warning"]')).not.toBeNull();
  await userEvent.click(trigger);
  const dialog = screen.getByRole("dialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "项目未加载" }));
  expect(onInspect).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

describe("the composer's options button (phones, §6.16.2)", () => {
  function PermissionHarness({ readOnlyDisabled = false }: { readOnlyDisabled?: boolean }) {
    const [selected, setSelected] = useState("Approve for me");
    return box({
      pickers: {
        device: devicePicker(),
        permission: {
          label: "Permissions",
          value: selected,
          groups: [
            {
              items: ["Read only", "Approve for me", "Full access"].map((label) => ({
                id: label,
                label,
                checked: selected === label,
                ...(readOnlyDisabled && label === "Read only"
                  ? { disabled: true, tag: "This device cannot enforce read-only access" }
                  : {}),
              })),
            },
          ],
          onPick: setSelected,
        },
        model: modelPicker(),
        effort: effortPicker(),
      },
    });
  }

  it.each([
    ["zh", "权限"],
    ["en", "Permissions"],
  ] as const)(
    "offers a localized permission group in %s and updates the selected profile without closing",
    async (locale, title) => {
      const user = userEvent.setup();
      wrap(<PermissionHarness />, locale);
      const trigger = document.querySelector('[data-part="composer-options"]') as HTMLElement;
      expect(trigger.getAttribute("aria-label")).toContain("Approve for me");
      await user.click(trigger);
      const sheet = screen.getByRole("dialog");
      expect(
        [...sheet.querySelectorAll('[data-part="options-group"]')].map((group) =>
          group.getAttribute("data-group"),
        ),
      ).toEqual(["device", "permission", "model", "effort"]);
      const permissions = within(sheet).getByRole("radiogroup", { name: title });
      for (const label of ["Read only", "Full access", "Approve for me"]) {
        const radios = within(permissions).getAllByRole("radio");
        expect(radios.map((radio) => radio.closest("label")?.className)).toEqual([
          "cb-options-item",
          "cb-options-item",
          "cb-options-item",
        ]);
        expect(permissions.querySelector('[data-tone], [style], [data-part="badge"]')).toBeNull();
        await user.click(within(permissions).getByRole("radio", { name: label }));
        const chosen = within(permissions).getByRole("radio", { name: label }) as HTMLInputElement;
        expect(chosen.checked).toBe(true);
        expect(chosen.closest("label")?.querySelector('[data-icon="check"]')).not.toBeNull();
        expect(permissions.querySelectorAll('[data-icon="check"]')).toHaveLength(1);
        expect(screen.getByRole("dialog")).toBe(sheet);
        expect(trigger.getAttribute("aria-label")).toContain(label);
      }
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("keeps unsupported permissions disabled with the capability reason visible", async () => {
    const user = userEvent.setup();
    wrap(<PermissionHarness readOnlyDisabled />);
    await user.click(screen.getByRole("button", { name: /^会话选项/ }));
    const permissions = screen.getByRole("radiogroup", { name: "权限" });
    const readOnly = within(permissions).getByRole("radio", {
      name: /^Read only/,
    }) as HTMLInputElement;
    expect(
      within(permissions).getByText("This device cannot enforce read-only access"),
    ).toBeTruthy();
    expect(readOnly.disabled).toBe(true);
    await user.click(readOnly);
    expect(
      (within(permissions).getByRole("radio", { name: "Approve for me" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it("mobile option groups retain order and checked state with icons and descriptions", async () => {
    const user = userEvent.setup();
    function Described() {
      const [picked, setPicked] = useState("approve");
      const rows = [
        {
          id: "request",
          label: "Request approval",
          icon: "hand" as const,
          description: "Asks you.",
        },
        {
          id: "approve",
          label: "Approve for me",
          icon: "shield-check" as const,
          description: "Review.",
        },
        {
          id: "full",
          label: "Full access",
          icon: "lock-open" as const,
          description: "Device access.",
        },
      ];
      return box({
        pickers: {
          device: devicePicker(),
          permission: {
            label: "Permissions",
            value: rows.find((r) => r.id === picked)?.label ?? "",
            groups: [
              {
                items: rows.map((r) => ({
                  ...r,
                  checked: r.id === picked,
                  ...(r.id === "full" ? { disabled: true, tag: "Choose a device first" } : {}),
                })),
              },
            ],
            action: { label: "Set up the review model", onSelect: onAction },
            onPick: setPicked,
          },
          model: modelPicker(),
        },
      });
    }
    const onAction = vi.fn();
    wrap(<Described />, "en");
    await user.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
    const group = screen.getByRole("radiogroup", { name: "Permissions" });
    const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.value)).toEqual(["request", "approve", "full"]);
    expect(within(group).getByRole("radio", { name: "Request approval" })).toBe(radios[0]);
    expect(within(group).getByRole("radio", { name: "Full access Choose a device first" })).toBe(
      radios[2],
    );
    expect(
      radios.map(
        (r) => document.getElementById(r.getAttribute("aria-describedby") ?? "")?.textContent,
      ),
    ).toEqual(["Asks you.", "Review.", "Device access."]);
    expect(radios[2]?.disabled).toBe(true);
    for (const [i, icon] of ["hand", "shield-check", "lock-open"].entries())
      expect(radios[i]?.closest("label")?.querySelector(`[data-icon="${icon}"]`)).not.toBeNull();
    await user.click(radios[0] as HTMLInputElement);
    expect(
      (within(group).getByRole("radio", { name: "Request approval" }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(group.querySelectorAll('[data-icon="check"]')).toHaveLength(1);
    const sheet = screen.getByRole("dialog");
    await user.click(within(sheet).getByRole("button", { name: "Set up the review model" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("shows the current values, shortened, and the whole values in its name", () => {
    wrap(box());
    const button = document.querySelector('[data-part="composer-options"]') as HTMLElement;
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("aria-label")).toBe("会话选项: DeepSeek-V4.1-Flash · 高 · 个人设备");
    const parts = [...button.querySelectorAll(".cb-options-value")].map((e) => [
      e.getAttribute("data-part"),
      e.textContent,
    ]);
    expect(parts).toEqual([
      ["options-model", "DeepSeek-V4.1-Flash"],
      ["options-effort", "高"],
      ["options-device", "个人"],
    ]);
    // the pickers stay for 640 and up; CSS shows one of the two
    const pickers = document.querySelector('[data-part="composer-pickers"]') as HTMLElement;
    expect(within(pickers).getAllByRole("button")).toHaveLength(1);
    expect(css).toMatch(/\.cb-composer-pickers \{\s*display: none;/);
    expect(css).toMatch(
      /\.cb-composer-bar > \.cb-composer-options\.cb-btn \{\s*display: inline-flex;/,
    );
    expect(css).toMatch(/\.cb-composer-bar > \.cb-composer-options\.cb-btn \{\s*display: none;/);
  });

  it("opens a bottom sheet with the device, model and effort groups", async () => {
    const user = userEvent.setup();
    wrap(box());
    await user.click(screen.getByRole("button", { name: /^会话选项/ }));
    const sheet = screen.getByRole("dialog", { name: "会话选项" });
    expect(sheet.getAttribute("data-part")).toBe("composer-options-sheet");
    const groups = [...sheet.querySelectorAll('[data-part="options-group"]')];
    expect(groups.map((g) => g.getAttribute("data-group"))).toEqual(["device", "model", "effort"]);
    expect(
      within(sheet)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["设备", "思考程度"]);
    // the model is one row: Model · the current model · chevron (§6.59 in-sheet drill-in)
    const row = within(sheet).getByRole("button", { name: /^模型/ });
    expect(row.getAttribute("data-part")).toBe("options-model");
    expect(row.textContent).toContain("DeepSeek-V4.1-Flash");
    expect(within(sheet).queryByRole("radio", { name: "DeepSeek-V4-Pro" })).toBeNull();
    // the other pickers' contents: checked items, a disabled item with its reason
    const e2b = within(sheet).getByRole("radio", { name: /E2B/ }) as HTMLInputElement;
    expect(e2b.disabled).toBe(true);
    expect(e2b.closest("label")?.textContent).toContain("不可用");
    // one box: nothing boxed inside the sheet
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("keeps the effort radio focused and blocks repeat picks during a pending selection", async () => {
    const user = userEvent.setup();
    const pick = vi.fn();
    function Harness() {
      const [pending, setPending] = useState(false);
      const effort = effortPicker((id) => {
        pick(id);
        setPending(true);
      });
      return box({ pickers: { model: modelPicker(), effort: { ...effort, disabled: pending } } });
    }
    wrap(<Harness />);
    await user.click(screen.getByRole("button", { name: /^会话选项/ }));
    const low = screen.getByRole("radio", { name: "低" });
    await user.click(low);
    expect(document.activeElement).toBe(low);
    expect(low.closest('[role="radiogroup"]')?.getAttribute("aria-disabled")).toBe("true");
    await user.keyboard("{ArrowRight}{Enter}");
    expect(document.activeElement).toBe(low);
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it("choosing in the sheet changes the value and keeps the sheet open", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [model, setModel] = useState("DeepSeek-V4.1-Flash");
      const [effort, setEffort] = useState("高");
      const label = (id: string) => (id === "ds/pro" ? "DeepSeek-V4-Pro" : "DeepSeek-V4.1-Flash");
      return box({
        pickers: {
          model: modelPicker((id) => setModel(label(id)), model),
          effort: effortPicker((id) => setEffort(id === "low" ? "低" : "高"), effort),
        },
      });
    }
    wrap(<Harness />);
    await user.click(screen.getByRole("button", { name: /^会话选项/ }));
    // the model page: a pick goes back to the options
    await user.click(screen.getByRole("button", { name: /^模型/ }));
    await user.click(screen.getByRole("radio", { name: "DeepSeek-V4-Pro" }));
    await user.click(screen.getByRole("radio", { name: "低" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^模型/ }).textContent).toContain("DeepSeek-V4-Pro");
    const button = document.querySelector('[data-part="composer-options"]') as HTMLElement;
    expect(button.getAttribute("aria-label")).toBe("会话选项: DeepSeek-V4-Pro · 低");
    // no device picker: two groups
    expect(document.querySelectorAll('[data-part="options-group"]')).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a locked device (an existing conversation) is read-only in the sheet", async () => {
    const user = userEvent.setup();
    wrap(
      box({
        pickers: {
          device: {
            label: "设备",
            value: "个人设备",
            locked: { hint: "发送第一条消息后不能再换设备" },
            groups: [],
            onPick: () => {},
          },
          model: modelPicker(),
          effort: effortPicker(),
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: /^会话选项/ }));
    const env = document.querySelector('[data-group="device"]') as HTMLElement;
    expect(within(env).queryAllByRole("radio")).toHaveLength(0);
    const locked = env.querySelector('[data-part="options-locked"]') as HTMLElement;
    expect(locked.textContent).toBe("个人设备发送第一条消息后不能再换设备");
  });

  it("shortens names sensibly", () => {
    expect(shortModelLabel("deepseek/DeepSeek-V4-Pro")).toBe("DeepSeek-V4-Pro");
    expect(shortModelLabel("claude-opus-5-5-20261101")).toBe("claude-opus-5-5");
    expect(shortModelLabel("gpt-latest")).toBe("gpt");
    expect(shortModelLabel("Qwen3.8-Max")).toBe("Qwen3.8-Max");
    expect(shortDeviceLabel("个人设备")).toBe("个人");
    expect(shortDeviceLabel("Personal device")).toBe("Personal");
    expect(shortDeviceLabel("设备")).toBe("设备");
    expect(shortDeviceLabel("Grant's MacBook")).toBe("Grant's MacBook");
  });
});

describe("the effort label is never cut in half", () => {
  it("a short value's picker keeps its width (data-short + flex: none)", () => {
    wrap(box());
    const pickers = [
      ...document.querySelectorAll('[data-part="composer-pickers"] [data-part="picker"]'),
    ];
    expect(pickers.map((p) => p.getAttribute("data-short"))).toEqual([null]);
    expect(pickers[0]?.querySelector('[data-part="picker-detail"]')?.textContent).toBe("高");
    expect(css).toMatch(
      /\.cb-composer-bar \.cb-picker\.cb-btn\[data-short="true"\] \{\s*flex: none;/,
    );
    expect(isShortPickerValue("高")).toBe(true);
    expect(isShortPickerValue("max")).toBe(true);
    expect(isShortPickerValue("个人设备")).toBe(false);
  });
});

describe("QuickActionList (phones, §6.16.27)", () => {
  const ITEMS = [
    { id: "0", title: "总结这个仓库" },
    { id: "1", title: "跑一遍测试" },
  ];

  it("lists every title as a row; a tap runs the same handler as the zap menu", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    wrap(
      <>
        <QuickActionList items={ITEMS} onPick={onPick} />
        <QuickActions items={ITEMS} onPick={onPick} />
      </>,
    );
    const list = document.querySelector('[data-part="quick-action-list"]') as HTMLElement;
    expect(within(list).getByRole("heading").textContent).toBe("常用任务");
    const rows = within(list).getAllByRole("button");
    expect(rows.map((r) => r.textContent)).toEqual(["总结这个仓库", "跑一遍测试"]);
    await user.click(rows[1] as HTMLElement);
    expect(onPick).toHaveBeenLastCalledWith("1");
    await user.click(screen.getByRole("button", { name: "常用任务" }));
    await user.click(screen.getAllByRole("menuitem")[1] as HTMLElement);
    expect(onPick).toHaveBeenCalledTimes(2);
    expect(onPick).toHaveBeenLastCalledWith("1");
  });

  it("draws nothing without quick actions", () => {
    const { container } = wrap(<QuickActionList items={[]} onPick={() => {}} />);
    expect(container.textContent).toBe("");
  });
});

describe("the new conversation on a phone (§5.4)", () => {
  const base = {
    titleBar: {
      title: "t",
      untitled: "u",
      menu: [],
      properties: { pressed: false, onToggle: () => {} },
      panels: [],
    },
    right: "none" as const,
    onCloseRight: () => {},
  };
  const agents = [
    { id: "a", name: "塞尔达", avatar: null },
    { id: "b", name: "技术调研", avatar: null },
    { id: "c", name: "Stella", avatar: null },
  ];

  it("greeting, agents row, the listed quick actions, then the composer in the same scroll", () => {
    const { container } = wrap(
      <ConversationPage
        {...base}
        newConversation={{
          greeting: <div data-testid="greeting">g</div>,
          agents: <AgentRow agents={agents} selected="b" onSelect={() => {}} />,
          quickActions: <QuickActionList items={[{ id: "0", title: "总结" }]} onPick={() => {}} />,
        }}
        composer={box({
          quickActions: <QuickActions items={[{ id: "0", title: "总结" }]} onPick={() => {}} />,
        })}
      />,
    );
    const body = container.querySelector('[data-part="new-conversation-body"]') as HTMLElement;
    expect(body.getAttribute("data-quick")).toBe("true");
    expect(
      [...body.children].map((e) => e.getAttribute("data-part") ?? e.getAttribute("data-testid")),
    ).toEqual(["greeting", "agent-row", "new-quick-actions", "new-composer"]);
    const composer = body.querySelector('[data-part="new-composer"]') as HTMLElement;
    expect(composer.querySelector('[data-part="composer"]')).not.toBeNull();
    expect(css).toMatch(/\.cb-conv-new-quick \{\s*display: none;/);
    expect(phoneCss).toMatch(/\.cb-conv-new-quick \{\s*display: block;/);
    expect(phoneCss).toMatch(
      /\.cb-conv-new\[data-quick="true"\] \.cb-composer-bar \[data-part="quick-actions"\] \{\s*display: none;/,
    );
    expect(css).toMatch(
      /\.cb-conv-scroll\[data-center="true"\] \{[^}]*justify-content: safe center;/,
    );
    expect(phoneCss).not.toMatch(/\.cb-conv-new-composer \{[^}]*position: sticky;/);
    expect(phoneCss).toMatch(/\.cb-conv-new \.cb-agent-row \{\s*flex-wrap: wrap;/);
    expect(findNestedBoxes(container).map(describeNestedBox)).toEqual([]);
  });

  it("without quick actions nothing is listed and the zap stays", () => {
    const { container } = wrap(
      <ConversationPage {...base} newConversation={{ agentName: "a" }} composer={box()} />,
    );
    const body = container.querySelector('[data-part="new-conversation-body"]') as HTMLElement;
    expect(body.getAttribute("data-quick")).toBeNull();
    expect(body.querySelector('[data-part="new-quick-actions"]')).toBeNull();
  });

  it("the agents row's chips are keyboard reachable buttons, the selected one pressed", async () => {
    const user = userEvent.setup();
    wrap(<AgentRow agents={agents} selected="c" onSelect={() => {}} />);
    const chips = screen.getAllByRole("button");
    expect(chips.map((c) => c.getAttribute("data-agent"))).toEqual(["a", "b", "c"]);
    await user.tab();
    expect(document.activeElement).toBe(chips[0]);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(chips[2]);
    expect(chips[2]?.getAttribute("aria-pressed")).toBe("true");
  });
});

it.each(["zh", "en"] as const)(
  "retains long %s options and restores keyboard focus before stopping",
  async (locale) => {
    const user = userEvent.setup();
    const name =
      locale === "en"
        ? "provider/reasoning-model-with-a-long-display-name"
        : "云端服务/用于复杂推理和长文本写作的模型";
    const effort = locale === "en" ? "Extra high" : "超高";
    const stop = vi.fn();
    wrap(
      box({
        pickers: { model: modelPicker(vi.fn(), name), effort: effortPicker(vi.fn(), effort) },
        send: { mode: "stop", onClick: stop },
      }),
      locale,
    );
    const trigger = document.querySelector('[data-part="composer-options"]') as HTMLElement;
    expect(trigger.getAttribute("aria-label")).toContain(`${name} · ${effort}`);
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog").textContent).toContain(name);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    await user.tab();
    expect(document.activeElement?.getAttribute("data-part")).toBe("stop");
    await user.keyboard("{Enter}");
    expect(stop).toHaveBeenCalledOnce();
  },
);
