import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerUsageButton } from "../src/conversation/context-meter";
import { ContextMeter, DesignProvider, UsageMeter } from "../src/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

describe("ContextMeter", () => {
  it("renders a meter with aria-valuenow 43 and label 上下文已用 43%", () => {
    wrap(<ContextMeter pct={43} />);
    const m = screen.getByRole("meter");
    expect(m.getAttribute("aria-valuenow")).toBe("43");
    expect(m.getAttribute("aria-valuemin")).toBe("0");
    expect(m.getAttribute("aria-valuemax")).toBe("100");
    expect(m.getAttribute("aria-label")).toBe("上下文已用 43%");
    expect(m.getAttribute("data-part")).toBe("composer-context-meter");
    expect(m.getAttribute("data-tone")).toBeNull();
  });

  it("clamps 140 to 100", () => {
    wrap(<ContextMeter pct={140} />);
    expect(screen.getByRole("meter").getAttribute("aria-valuenow")).toBe("100");
  });

  it("over sets data-tone fail", () => {
    wrap(<ContextMeter pct={86} over />);
    expect(screen.getByRole("meter").getAttribute("data-tone")).toBe("fail");
  });
});

describe("UsageMeter", () => {
  it.each([0, 83, 100])(
    "opens quota details for a %s percent ring and closes on Escape",
    async (pct) => {
      wrap(
        <UsageMeter
          label={`Week left ${pct}%`}
          pct={pct}
          remaining
          ringDetails="Week and five hours"
        />,
      );
      const button = screen.getByRole("button", { name: `Week left ${pct}%` });
      expect(button.querySelector("circle[pathLength]")?.getAttribute("stroke-dasharray")).toBe(
        `${pct} ${100 - pct}`,
      );
      fireEvent.click(button);
      expect((await screen.findByRole("tooltip")).textContent).toContain("Week and five hours");
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    },
  );
  it.each([
    [0, 0],
    [57.4, 57],
    [125, 100],
    [-5, 0],
  ])("shows %s as a bounded percent", (pct, expected) => {
    wrap(<UsageMeter label="Account usage" pct={pct} />);
    const meter = screen.getByRole("meter", { name: "Account usage" });
    expect(meter.getAttribute("aria-valuenow")).toBe(String(expected));
    expect((meter.firstElementChild as HTMLElement).style.width).toBe(`${expected}%`);
  });
  it("hides an unknown usage value", () => {
    wrap(<UsageMeter label="Account usage" pct={Number.NaN} />);
    expect(screen.queryByRole("meter")).toBeNull();
  });
});

it.each([
  [70, "ok"],
  [20, "warn"],
  [5, "fail"],
  [0, "fail"],
] as const)("colors %i percent left inclusively", (pct, tone) => {
  wrap(<UsageMeter label="Remaining" pct={pct} remaining />);
  expect(screen.getByRole("meter").getAttribute("data-tone")).toBe(tone);
});
it("accepts custom boundaries without coloring consumed usage", () => {
  wrap(
    <>
      <UsageMeter label="Remaining" remaining={{ warning: 50, danger: 25 }} pct={25} />
      <UsageMeter label="Used" pct={5} />
    </>,
  );
  expect(screen.getByRole("meter", { name: "Remaining" }).getAttribute("data-tone")).toBe("fail");
  expect(screen.getByRole("meter", { name: "Used" }).hasAttribute("data-tone")).toBe(false);
});

describe("ComposerUsageButton", () => {
  it("labels the last response on hover and keyboard activation without offering compaction", async () => {
    const user = userEvent.setup();
    const onCompact = vi.fn();
    wrap(
      <ComposerUsageButton
        usage={{ context: { used: 1200, total: 1000, lastResponse: true }, onCompact }}
      />,
    );
    const label = "上次回复时上下文已用 120%";
    const trigger = screen.getByRole("button", { name: label });
    expect(trigger.querySelector('[data-tone="fail"]')?.getAttribute("aria-valuenow")).toBe("100");
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(screen.getByRole("tooltip").textContent).toBe(label);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    await user.tab();
    await user.keyboard("{Enter}");
    const panel = await screen.findByRole("dialog");
    expect(panel.textContent).toContain(label);
    expect(panel.textContent).toContain("1,200 / 1,000");
    expect(screen.getByRole("meter", { name: label }).getAttribute("aria-valuetext")).toBe(label);
    expect(screen.queryByRole("button", { name: "立即压缩" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("opens confirmed zero last-response usage on touch", async () => {
    render(
      <DesignProvider locale="en">
        <ComposerUsageButton usage={{ context: { used: 0, total: 100, lastResponse: true } }} />
      </DesignProvider>,
    );
    const label = "Context 0% used at last response";
    const trigger = screen.getByRole("button", { name: label });
    await userEvent.pointer({ keys: "[TouchA]", target: trigger });
    const panel = await screen.findByRole("dialog");
    expect(panel.textContent).toContain(label);
    expect(panel.textContent).toContain("0 / 100");
    expect(screen.getByRole("meter", { name: label }).getAttribute("aria-valuenow")).toBe("0");
  });

  it("omits missing or invalid measurements and never invents context", () => {
    wrap(
      <ComposerUsageButton
        usage={{
          context: { used: -1, total: 0 },
          accountWindows: [
            { id: "bad", label: "Daily", remainingRatio: 1.2 },
            { id: "bad2", label: "Daily", remainingRatio: Number.NaN },
          ],
        }}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("separates a depleted quota from a later reset and omits unknown reset dates", async () => {
    wrap(
      <ComposerUsageButton
        usage={{
          accountWindows: [
            { id: "daily", label: "每天", remainingRatio: 0, resetsAt: "2027-01-01T00:00:00" },
            { id: "weekly", label: "每周", remainingRatio: 0.55, resetsAt: "2027-01-01T00:00:00Z" },
          ],
        }}
      />,
    );
    const trigger = screen.getByRole("button");
    expect(trigger.getAttribute("aria-label")).toContain("剩余 0%");
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog");
    expect(panel.textContent).toContain("剩余 55%");
    expect(panel.querySelectorAll("time")).toHaveLength(1);
    expect(panel.querySelector("time")?.dateTime).toBe("2027-01-01T00:00:00Z");
    expect(panel.textContent).not.toContain("上下文");
    expect(screen.queryByRole("button", { name: "立即压缩" })).toBeNull();
  });

  it("keeps the cloud threshold and quota independent without offering unavailable compaction", async () => {
    wrap(
      <ComposerUsageButton
        usage={{
          context: { pct: 86, over: true },
          accountWindows: [{ id: "x", label: "每小时", remainingRatio: 0.2 }],
        }}
      />,
    );
    const trigger = screen.getByRole("button");
    expect(trigger.querySelector('[data-tone="fail"]')).not.toBeNull();
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog");
    expect(panel.textContent).toContain("上下文已用 86%");
    expect(panel.textContent).toContain("剩余 20%");
    expect(screen.queryByRole("button", { name: "立即压缩" })).toBeNull();
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("previews without acting and allows only one pending manual compression", async () => {
    let finish!: () => void;
    const onCompact = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    wrap(<ComposerUsageButton usage={{ context: { used: 120, total: 100 }, onCompact }} />);
    const trigger = screen.getByRole("button");
    expect(trigger.getAttribute("aria-label")).toContain("120%");
    fireEvent.focus(trigger);
    expect(onCompact).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);
    const button = await screen.findByRole("button", { name: "立即压缩" });
    expect(screen.getByRole("dialog").textContent).toContain("120 / 100");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onCompact).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the in-flight button when the host withdraws the busy action", async () => {
    let reject!: () => void;
    const request = new Promise<void>((_, fail) => {
      reject = fail;
    });
    const onCompact = vi.fn(() => request);
    const view = (available: boolean) => (
      <DesignProvider locale="zh">
        <ComposerUsageButton
          usage={{ context: { pct: 43, over: false }, ...(available ? { onCompact } : {}) }}
        />
      </DesignProvider>
    );
    const { rerender } = render(view(true));
    fireEvent.click(screen.getByRole("button"));
    const action = await screen.findByRole("button", { name: "立即压缩" });
    action.focus();
    fireEvent.click(action);
    rerender(view(false));
    expect(action.isConnected).toBe(true);
    expect(action.hasAttribute("disabled")).toBe(true);
    expect(action.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(action);
    expect(onCompact).toHaveBeenCalledTimes(1);
    const panel = screen.getByRole("dialog");
    panel.focus();
    panel.blur();
    expect(document.activeElement).toBe(document.body);
    reject();
    await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement === panel).toBe(true));
    expect(screen.queryByRole("button", { name: "立即压缩" })).toBeNull();
    rerender(view(true));
    expect(document.activeElement).toBe(panel);
    expect(screen.getByRole("button", { name: "立即压缩" }).hasAttribute("disabled")).toBe(false);
  });

  it.each([false, true])("restores lost retry focus unless moved (moved: %s)", async (moved) => {
    let fail!: () => void;
    const request = new Promise<void>((_, reject) => {
      fail = () => reject(new Error("failed"));
    });
    wrap(
      <ComposerUsageButton
        usage={{ context: { pct: 43, over: false }, onCompact: () => request }}
      />,
    );
    const trigger = screen.getByRole("button");
    fireEvent.click(trigger);
    const action = await screen.findByRole("button", { name: "立即压缩" });
    action.focus();
    fireEvent.click(action);
    // Chromium blurs a native button when it becomes disabled. jsdom does not.
    const panel = screen.getByRole("dialog");
    panel.tabIndex = -1;
    panel.focus();
    if (!moved) panel.blur();
    expect(document.activeElement).toBe(moved ? panel : document.body);
    fail();
    await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement === (moved ? panel : action)).toBe(true));
  });

  it("keeps an unsuccessful compression actionable without exposing host error details", async () => {
    const onCompact = vi
      .fn()
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValueOnce(undefined);
    wrap(<ComposerUsageButton usage={{ context: { pct: 0, over: false }, onCompact }} />);
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(await screen.findByRole("button", { name: "立即压缩" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("压缩失败");
    const panel = screen.getByRole("dialog", { name: "用量详情" });
    expect(alert.parentElement).toBe(screen.getByText("用量详情").parentElement);
    expect(panel.textContent).not.toContain("private");
    fireEvent.click(screen.getByRole("button", { name: "立即压缩" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onCompact).toHaveBeenCalledTimes(2);
  });

  it("previews on keyboard focus without treating a small balance as depleted", async () => {
    render(
      <DesignProvider locale="en">
        <ComposerUsageButton
          usage={{ accountWindows: [{ id: "day", label: "Daily", remainingRatio: 0.001 }] }}
        />
      </DesignProvider>,
    );
    const button = screen.getByRole("button");
    fireEvent.focus(button);
    expect((await screen.findByRole("tooltip")).textContent).toContain("Daily <1% remaining");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(button);
    const meter = await screen.findByRole("meter");
    expect(meter.getAttribute("aria-valuenow")).toBe("0.1");
    expect(meter.getAttribute("aria-valuetext")).toBe("<1% remaining");
  });

  it("drops impossible or malformed resets while preserving the balances", async () => {
    wrap(
      <ComposerUsageButton
        usage={{
          accountWindows: ["2027-02-30T12:00:00Z", "1Z", "2028-02-29T08:30:00+08:00"].map(
            (resetsAt, i) => ({ id: String(i), label: String(i), remainingRatio: 1, resetsAt }),
          ),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelectorAll("time")).toHaveLength(1);
    expect(dialog.querySelector("time")?.dateTime).toBe("2028-02-29T08:30:00+08:00");
    expect(screen.getAllByRole("meter")).toHaveLength(3);
  });

  it("does not reopen when usage disappears and returns within one scope", async () => {
    const view = (show: boolean) => (
      <DesignProvider locale="en">
        <ComposerUsageButton usage={show ? { context: { used: 11, total: 10 } } : {}} />
      </DesignProvider>
    );
    const { rerender } = render(view(true));
    fireEvent.click(screen.getByRole("button"));
    const meter = await screen.findByRole("meter");
    expect(meter.getAttribute("aria-valuetext")).toBe("Context 110% used");
    rerender(view(false));
    rerender(view(true));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
