import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignProvider, formatDuration, PersonName, RunRow } from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "en") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

it("opens a warning with a named detail and keeps the action separate from its disclosure", async () => {
  const { container } = wrap(
    <RunRow
      status="warning"
      label="Project · core"
      parts={[]}
      statusText="Context not loaded"
      detailsLabel="Project context"
      defaultOpen
    >
      <p>Project instructions and skills were not loaded.</p>
      <a href="/devices/e1">View device</a>
    </RunRow>,
  );
  const line = container.querySelector('[data-part="run-row"]') as HTMLElement;
  const region = screen.getByRole("region", { name: "Project context" });
  expect(region.textContent).toContain("Project instructions and skills were not loaded.");
  expect(line.contains(screen.getByRole("link", { name: "View device" }))).toBe(false);
  line.focus();
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("region", { name: "Project context" })).toBeNull();
});

describe("RunRow (spec §6.16.23)", () => {
  it("a finished run is one quiet collapsed line: Run · parts, the check and Done", async () => {
    const { container } = wrap(
      <RunRow
        status="ok"
        parts={["deepseek-flash", "3.7s", "1,234 tokens"]}
        facts={["Input 1,000"]}
      />,
    );
    const line = container.querySelector('[data-part="run-row"]') as HTMLElement;
    expect(line.tagName).toBe("BUTTON");
    expect(line.textContent).toContain("Run · deepseek-flash · 3.7s · 1,234 tokens");
    expect(line.getAttribute("aria-expanded")).toBe("false");
    const status = container.querySelector('[data-part="run-status"]');
    expect(status?.textContent).toBe("Done");
    expect(status?.getAttribute("data-status")).toBe("ok");
    expect(container.querySelector('[data-part="run-mark"] svg')).not.toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
    await userEvent.click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    const region = screen.getByRole("region", { name: "Run details" });
    expect(line.getAttribute("aria-controls")).toBe(region.id);
    expect(region.textContent).toContain("Input 1,000");
  });

  it("a label names the row instead of Run (a manual compaction)", () => {
    const { container } = wrap(
      <RunRow status="ok" label="Compaction" parts={["deepseek-flash", "3.7s"]} />,
    );
    expect(container.querySelector('[data-part="run-row"]')?.textContent).toContain(
      "Compaction · deepseek-flash · 3.7s",
    );
  });

  it("without a detail the line is plain text, no disclosure", () => {
    const { container } = wrap(<RunRow status="ok" parts={["m"]} />);
    const line = container.querySelector('[data-part="run-row"]') as HTMLElement;
    expect(line.tagName).toBe("DIV");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a failed run starts open: the error sentence, raw text behind its toggle, Retry and links", async () => {
    const onRetry = vi.fn();
    wrap(
      <RunRow
        status="failed"
        parts={["deepseek-flash", "3.7s"]}
        error={{ summary: "认证失败。", detail: "401 Unauthorized" }}
        onRetry={onRetry}
        links={[
          { label: "查看轨迹", href: "/trajectories/c1" },
          { label: "去配置模型服务", href: "/admin/capabilities/models" },
        ]}
      />,
      "zh",
    );
    const line = screen.getByRole("button", { name: /运行 · deepseek-flash · 3.7s/ });
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(line.textContent).toContain("失败");
    const region = screen.getByRole("region", { name: "运行详情" });
    expect(region.textContent).toContain("认证失败。");
    expect(screen.queryByText("401 Unauthorized")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "原始错误" }));
    expect(screen.getByText("401 Unauthorized")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("link", { name: "查看轨迹" }).getAttribute("href")).toBe(
      "/trajectories/c1",
    );
    expect(screen.getByRole("link", { name: "去配置模型服务" }).getAttribute("href")).toBe(
      "/admin/capabilities/models",
    );
  });

  it("wraps only the stopped status beside its mark and lets the row grow", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../src/styles/conversation.css"),
      "utf8",
    );
    wrap(
      <>
        <style>{css}</style>
        <RunRow status="stopped" parts={["flash", "4.2s"]} statusText="Stopped by Ada at 14:03" />
        <RunRow status="ok" parts={[]} />
      </>,
    );
    const words = screen.getByText("Stopped by Ada at 14:03");
    const status = words.closest('[data-part="run-status"]');
    const line = words.closest('[data-part="run-row"]');
    const mark = status?.querySelector('[data-part="run-mark"]');
    if (!status || !line || !mark) throw new Error("Missing stopped run status or mark");
    expect(getComputedStyle(status).whiteSpace).toBe("normal");
    expect(getComputedStyle(status).flexShrink).toBe("1");
    expect(getComputedStyle(words).overflowWrap).toBe("anywhere");
    expect(getComputedStyle(mark).flexShrink).toBe("0");
    expect(getComputedStyle(line).height).toBe("auto");
    const label = getComputedStyle(screen.getByText("Run · flash · 4.2s"));
    // jsdom resolves the 12em status allowance against its default 16px font.
    expect(label.maxWidth).toBe("max(45%, 100% - 192px)");
    expect(label.flexShrink).toBe("1");
    expect(Number.parseFloat(label.minWidth)).toBeGreaterThan(0);
    expect(label.textOverflow).toBe("ellipsis");
    const done = screen.getByText("Done").closest('[data-part="run-status"]');
    if (!done) throw new Error("Missing completed run status");
    expect(getComputedStyle(done).whiteSpace).toBe("nowrap");
  });

  it("a stopped run uses the page's status words and stays closed", () => {
    const { container } = wrap(
      <RunRow status="stopped" parts={["m"]} statusText="Stopped · you 14:03" facts={["x"]} />,
    );
    expect(container.querySelector('[data-part="run-status"]')?.textContent).toBe(
      "Stopped · you 14:03",
    );
    expect(container.querySelector('[data-part="run-row"]')?.getAttribute("aria-expanded")).toBe(
      "false",
    );
  });
});

describe("formatDuration (the one duration format, F29)", () => {
  it("reads one decimal below 10 s, then whole seconds, minutes, hours", () => {
    expect(formatDuration(850, "en")).toBe("0.9s");
    expect(formatDuration(3_700, "en")).toBe("3.7s");
    expect(formatDuration(9_949, "en")).toBe("9.9s");
    expect(formatDuration(9_950, "en")).toBe("10s");
    expect(formatDuration(42_400, "en")).toBe("42s");
    expect(formatDuration(108_600, "en")).toBe("1m 49s");
    expect(formatDuration(125_000, "en")).toBe("2m 05s");
    expect(formatDuration(3_725_000, "en")).toBe("1h 02m");
  });

  it("is localized", () => {
    expect(formatDuration(2_100, "zh")).toBe("2.1 秒");
    expect(formatDuration(41_000, "zh")).toBe("41 秒");
    expect(formatDuration(108_600, "zh")).toBe("1 分 49 秒");
    expect(formatDuration(72_000, "zh")).toBe("1 分 12 秒");
    expect(formatDuration(3_725_000, "zh")).toBe("1 小时 02 分");
  });

  it("a live timer counts whole seconds rounded down, never ahead of the clock", () => {
    expect(formatDuration(3_400, "zh", { live: true })).toBe("3 秒");
    expect(formatDuration(108_600, "zh", { live: true })).toBe("1 分 48 秒");
    expect(formatDuration(59_999, "en", { live: true })).toBe("59s");
  });

  it("the status bar and the run row agree once the run has ended", () => {
    // the same span through both: the run row and the status bar's 已用 (not live after the end)
    expect(formatDuration(108_600, "zh")).toBe(formatDuration(108_600, "zh", { live: false }));
  });

  it("clamps negative and non-finite input to zero", () => {
    expect(formatDuration(-5, "en")).toBe("0.0s");
    expect(formatDuration(Number.NaN, "zh")).toBe("0.0 秒");
  });
});

it("takes a node in statusText, such as a person", () => {
  const { container } = wrap(
    <RunRow
      status="stopped"
      parts={["4.2s"]}
      statusText={
        <span>
          Stopped by <PersonName name="Ada" avatarUrl={null} size={16} />
        </span>
      }
    />,
  );
  const status = container.querySelector('[data-part="run-status"]') as HTMLElement;
  expect(status.querySelector('[data-part="person-name-text"]')?.textContent).toBe("Ada");
  expect(status.textContent).toContain("Stopped by");
  expect(status.querySelector('[data-part="run-mark"]')).not.toBeNull();
  expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
});

describe("successful run usage", () => {
  const usage = { input: 1320, cacheRead: 980, cacheWrite: 0, output: 412, total: 2712 };
  const trajectory = { href: "/trajectories/c", label: "查看轨迹" };

  it("opens only from the total and closes back to it without moving the reply", async () => {
    const { container } = wrap(
      <RunRow status="ok" parts={["flash", "14 秒"]} completion={{ usage, trajectory }} />,
      "zh",
    );
    const trigger = screen.getByRole("button", { name: "本次运行用量 2,712 token" });
    expect(container.querySelector('[data-part="run-row"]')?.tagName).toBe("DIV");
    expect(screen.queryByRole("link")).toBeNull();
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "本次运行用量" });
    expect(dialog.textContent).toContain("缓存读取980");
    expect(dialog.textContent).not.toContain("缓存写入");
    expect(dialog.textContent).toContain("合计2,712 token");
    expect(screen.getByRole("link", { name: "查看轨迹" }).getAttribute("href")).toBe(
      trajectory.href,
    );
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps a permitted trajectory reachable without inventing missing usage", () => {
    wrap(<RunRow status="ok" parts={[]} completion={{ trajectory }} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link").getAttribute("href")).toBe(trajectory.href);
    expect(screen.queryByText(/tokens/)).toBeNull();
  });

  it("keeps a known zero visible without an empty disclosure", () => {
    wrap(
      <RunRow
        status="ok"
        parts={[]}
        completion={{ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }}
      />,
    );
    expect(screen.getByText("0 tokens")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
