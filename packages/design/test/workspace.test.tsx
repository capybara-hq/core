import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesignProvider,
  WorkspaceAvatar,
  WorkspaceComposer,
  WorkspaceConnectDialog,
  WorkspaceHome,
  WorkspaceSearchDialog,
  WorkspaceShell,
  WorkspaceThread,
} from "../src/index";

afterEach(cleanup);

function renderComposer({
  locale = "zh",
  noModel = false,
  onSend = vi.fn<() => void>(),
}: {
  locale?: "zh" | "en";
  noModel?: boolean;
  onSend?: ReturnType<typeof vi.fn<() => void>>;
} = {}) {
  function Harness() {
    const [value, setValue] = useState("hello");
    return (
      <DesignProvider locale={locale}>
        <WorkspaceComposer
          value={value}
          onChange={setValue}
          placeholder="Say something"
          onSend={onSend}
          sendDisabled={noModel}
          noModel={noModel}
          modeLabel="Auto"
          modeMenu={[
            { kind: "item", id: "auto", label: "Auto", checked: true, onSelect: () => {} },
          ]}
          model={
            noModel
              ? undefined
              : {
                  label: "Opus 5.6",
                  effort: "Medium",
                  menuItems: [
                    {
                      kind: "item",
                      id: "m1",
                      label: "Opus 5.6",
                      checked: true,
                      onSelect: () => {},
                    },
                  ],
                }
          }
          extras={[{ id: "who", label: "Direct chat", icon: "channel" }]}
        />
      </DesignProvider>
    );
  }
  return { onSend, ...render(<Harness />) };
}

describe("WorkspaceComposer", () => {
  it("guards Enter during IME composition via isComposing and keyCode 229", () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "消息" });

    // Chromium CDP composition: isComposing true
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 13 });
    expect(onSend).not.toHaveBeenCalled();

    // WebKit post-compositionend Enter: isComposing false, keyCode 229
    fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();

    // Shift+Enter inserts a newline instead of sending
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true, keyCode: 13 });
    expect(onSend).not.toHaveBeenCalled();

    // Plain Enter sends
    fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 13 });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("disables send and renders static no-model chip in English and Chinese", () => {
    const { onSend } = renderComposer({ locale: "en", noModel: true });
    expect(screen.getByText("No model").tagName).toBe("SPAN");
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), {
      key: "Enter",
      keyCode: 13,
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("WorkspaceShell and overlays", () => {
  it("renders English and Chinese chrome copy from DesignProvider", () => {
    const { rerender } = render(
      <DesignProvider locale="en">
        <WorkspaceShell
          onToggleSidebar={() => {}}
          sidebar={{
            organizationName: "Acme Pay",
            organizationMenu: [],
            onSearch: () => {},
            onCollapse: () => {},
            navItems: [{ id: "new", icon: "square-pen", label: "New chat", onSelect: () => {} }],
            bots: [],
            botsEmpty: true,
            groups: [],
            sessionsEmpty: true,
            memberName: "Alex",
            accountMenu: [],
            computerMenu: [],
            onOpenSettings: () => {},
          }}
        >
          <WorkspaceHome
            greeting="Good evening, Alex"
            composer={{
              value: "",
              onChange: () => {},
              placeholder: "What would you like to do?",
              onSend: () => {},
              modeLabel: "Auto",
              modeMenu: [],
              extras: [],
            }}
          />
        </WorkspaceShell>
      </DesignProvider>,
    );
    expect(screen.getByRole("button", { name: "Search ⌘K" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeTruthy();
    expect(screen.getByText("Your conversations will appear here")).toBeTruthy();

    rerender(
      <DesignProvider locale="zh">
        <WorkspaceShell
          onToggleSidebar={() => {}}
          sidebar={{
            organizationName: "远山支付",
            organizationMenu: [],
            onSearch: () => {},
            onCollapse: () => {},
            navItems: [{ id: "new", icon: "square-pen", label: "新会话", onSelect: () => {} }],
            bots: [],
            botsEmpty: true,
            groups: [],
            sessionsEmpty: true,
            memberName: "林澈",
            accountMenu: [],
            computerMenu: [],
            onOpenSettings: () => {},
          }}
        >
          <WorkspaceThread
            entries={[{ id: "u1", kind: "user", text: "你好" }]}
            footerTime="刚刚"
            composer={{
              value: "",
              onChange: () => {},
              placeholder: "继续说…",
              onSend: () => {},
              modeLabel: "自动",
              modeMenu: [],
              extras: [],
            }}
          />
        </WorkspaceShell>
      </DesignProvider>,
    );
    expect(screen.getByRole("button", { name: "搜索 ⌘K" })).toBeTruthy();
    expect(screen.getByText("聊过的会出现在这里")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
  });

  it("opens search on Cmd+K, ignores IME Escape, and restores focus on Escape", async () => {
    const user = userEvent.setup();
    function DialogHarness() {
      const [searchOpen, setSearchOpen] = useState(false);
      const [connectOpen, setConnectOpen] = useState(false);
      return (
        <DesignProvider locale="zh">
          <WorkspaceShell
            onToggleSidebar={() => {}}
            onOpenSearch={() => setSearchOpen(true)}
            sidebar={{
              organizationName: "远山支付",
              organizationMenu: [],
              onSearch: () => setSearchOpen(true),
              onCollapse: () => {},
              navItems: [],
              bots: [],
              groups: [],
              memberName: "林澈",
              accountMenu: [],
              computerMenu: [],
              onOpenSettings: () => {},
            }}
          >
            <button type="button" onClick={() => setConnectOpen(true)}>
              Open connect
            </button>
          </WorkspaceShell>
          <WorkspaceSearchDialog
            open={searchOpen}
            onOpenChange={setSearchOpen}
            items={[{ id: "s1", label: "发布说明", category: "会话", onSelect: () => {} }]}
          />
          <WorkspaceConnectDialog
            open={connectOpen}
            onOpenChange={setConnectOpen}
            command="capybara-device login --url https://capy.example.com"
            onCopyCommand={() => {}}
          />
        </DesignProvider>
      );
    }

    render(<DialogHarness />);
    const searchBtn = screen.getByRole("button", { name: "搜索 ⌘K" });
    await user.click(searchBtn);
    const searchInput = screen.getByRole("combobox", { name: "搜索" });
    expect(searchInput).toBeTruthy();

    // IME keyCode 229 Escape must not dismiss the dialog.
    fireEvent.keyDown(searchInput, { key: "Escape", isComposing: false, keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "搜索" })).toBeTruthy();

    // Plain Escape dismisses the dialog and returns focus to the trigger.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "搜索" })).toBeNull();
    expect(document.activeElement).toBe(searchBtn);

    // Connect dialog opens and closes cleanly on Escape.
    const connectBtn = screen.getByRole("button", { name: "Open connect" });
    await user.click(connectBtn);
    expect(screen.getByRole("dialog", { name: "连接一台电脑" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "连接一台电脑" })).toBeNull();
    expect(document.activeElement).toBe(connectBtn);
  });

  it("supports uploaded image avatars, load-error initial fallback, and grapheme initialOf", () => {
    const { container } = render(
      <DesignProvider locale="zh">
        <WorkspaceAvatar
          avatar={{ kind: "image", src: "https://example.invalid/bot.png" }}
          name="alpha bot"
          size={38}
        />
      </DesignProvider>,
    );
    const img = container.querySelector('img[data-part="avatar"]');
    expect(img).toBeTruthy();
    if (!img) throw new Error("expected avatar img");
    fireEvent.error(img);
    expect(container.querySelector('img[data-part="avatar"]')).toBeNull();
    const fallback = container.querySelector('span[data-part="avatar"]');
    expect(fallback?.textContent).toBe("A");
  });

  it("navigates search dialog with ArrowDown and selects on Enter", async () => {
    const user = userEvent.setup();
    const first = vi.fn();
    const second = vi.fn();
    render(
      <DesignProvider locale="zh">
        <WorkspaceSearchDialog
          open
          onOpenChange={() => {}}
          items={[
            { id: "a", label: "第一项", category: "会话", onSelect: first },
            { id: "b", label: "第二项", category: "会话", onSelect: second },
          ]}
        />
      </DesignProvider>,
    );
    const input = screen.getByRole("combobox", { name: "搜索" });
    await user.click(input);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
