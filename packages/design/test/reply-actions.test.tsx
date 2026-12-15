import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignProvider, formatClockTime, Prose, Reply } from "../src/index";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const css = readFileSync(resolve(import.meta.dirname, "../src/styles/conversation.css"), "utf8");
const AT = Date.UTC(2026, 11, 15, 6, 15, 0);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

describe("Reply actions (§6.16.4a)", () => {
  const reply = () => (
    <Reply markdown={"**收到**\n\n- a"} at={AT}>
      <Prose markdown={"**收到**\n\n- a"} />
    </Reply>
  );

  it("the reply holds its prose, a copy button and the time, HH:mm with the full date as tooltip", () => {
    const { container } = wrap(reply());
    const bar = container.querySelector('[data-part="reply-actions"]') as HTMLElement;
    expect(container.querySelector('[data-part="reply"]')?.contains(bar)).toBe(true);
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    const time = bar.querySelector("time") as HTMLElement;
    expect(time.textContent).toBe(formatClockTime(new Date(AT)));
    expect(time.textContent).toMatch(/^\d\d:\d\d$/);
    expect(time.getAttribute("title")).toMatch(/^2026-12-1[56] \d\d:\d\d$/);
  });

  it("copy writes the Markdown source and confirms for two seconds", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    wrap(reply());
    await userEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledWith("**收到**\n\n- a");
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
  });

  it("a refused clipboard says so instead of confirming", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    wrap(reply());
    await userEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
    expect(screen.getByRole("button", { name: /无法自动复制/ })).toBeTruthy();
  });

  it("speaks English", () => {
    wrap(reply(), "en");
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  });

  it("the bar is hidden until the reply is hovered or has focus within; touch always shows it", () => {
    expect(css).toMatch(/\.cb-reply-actions \{[^}]*opacity: 0;/);
    expect(css).toMatch(
      /\.cb-reply:hover > \.cb-reply-actions,\s*\.cb-reply:focus-within > \.cb-reply-actions \{\s*opacity: 1;/,
    );
    expect(css).toMatch(/@media \(hover: none\) \{\s*\.cb-reply-actions \{\s*opacity: 1;/);
  });

  it("the copy button is a tab stop (keyboard focus reveals the bar)", async () => {
    wrap(reply());
    await userEvent.tab();
    expect(document.activeElement?.getAttribute("data-part")).toBe("reply-copy");
  });
});
