import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RestartPreparation } from "../src/components/RestartPreparation";
import { pageElement, renderPage } from "./support/render";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const saved = { snapshotId: "snapshot", expiresAt: Date.now() + 7200000 };
  return {
    deviceId: "device",
    deviceName: "Test Mac",
    serviceLabel: "Local agents",
    progress: { state: "preparationRecorded" as const, ...saved },
    busy: false,
    onPrepare: vi.fn(),
    onCheck: vi.fn(async (_id: string) => ({
      state: "ready" as const,
      checkedAt: Date.now(),
      ...saved,
    })),
    onAbandon: vi.fn(),
  };
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const box = () => screen.getByRole("checkbox") as HTMLInputElement;

it("only offers preparation for an explicit candidate, without probing on mount", () => {
  const props = fixture();
  renderPage(<RestartPreparation {...props} progress={{ state: "eligible", count: 3 }} />, {
    locale: "zh",
  });
  expect(screen.getByText(/3 条会话/)).toBeTruthy();
  expect(props.onPrepare).not.toHaveBeenCalled();
  fireEvent.click(button("准备恢复"));
  expect(props.onPrepare).toHaveBeenCalledTimes(1);
  expect(props.onCheck).not.toHaveBeenCalled();
});

it("does not inherit a reboot recommendation on return or after hiding the page", async () => {
  const props = fixture();
  const ui = <RestartPreparation {...props} />;
  const view = renderPage(ui);
  expect(props.onCheck).not.toHaveBeenCalled();
  fireEvent.click(button("Check restart conditions"));
  expect(await screen.findByText(/Apple menu/)).toBeTruthy();
  act(() => window.dispatchEvent(new Event("pagehide")));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  view.rerender(pageElement(null));
  view.rerender(pageElement(ui));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  expect(props.onCheck.mock.calls).toEqual([["snapshot"]]);
});

it("automatically checks only the matching first save once", async () => {
  const props = fixture();
  const view = renderPage(<RestartPreparation {...props} firstSave="other" />);
  expect(props.onCheck).not.toHaveBeenCalled();
  view.rerender(pageElement(<RestartPreparation {...props} firstSave="snapshot" />));
  await screen.findByText(/Apple menu/);
  view.rerender(pageElement(<RestartPreparation {...props} firstSave="snapshot" />));
  expect(props.onCheck.mock.calls).toEqual([["snapshot"]]);
});

it("ignores a mismatched result and a delayed check from a replaced device", async () => {
  const props = fixture();
  props.onCheck.mockResolvedValueOnce({
    ...props.progress,
    state: "ready",
    checkedAt: Date.now(),
    snapshotId: "other",
  });
  const view = renderPage(<RestartPreparation {...props} />);
  fireEvent.click(button("Check restart conditions"));
  await waitFor(() => expect(button("Check restart conditions").disabled).toBe(false));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  fireEvent.click(button("Check restart conditions"));
  view.rerender(pageElement(<RestartPreparation {...props} deviceId="new" />));
  await act(async () => {});
  expect(screen.queryByText(/Apple menu/)).toBeNull();
});

it("drops the reboot instruction before the last hour begins", async () => {
  const props = fixture();
  props.progress.expiresAt = Date.now() + 3605000;
  props.onCheck.mockResolvedValueOnce({ ...props.progress, state: "ready", checkedAt: Date.now() });
  vi.useFakeTimers();
  renderPage(<RestartPreparation {...props} />);
  await act(async () => {
    fireEvent.click(button("Check restart conditions"));
  });
  expect(screen.getByText(/Apple menu/)).toBeTruthy();
  act(() => vi.advanceTimersByTime(7000));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
});

it("keeps the record on dismissal, clears acknowledgment and abandons the exact snapshot once", () => {
  const props = fixture();
  const view = renderPage(<RestartPreparation {...props} />);
  fireEvent.click(button("Abandon preparation"));
  expect(box().checked).toBe(false);
  expect(button("Confirm abandonment").disabled).toBe(true);
  fireEvent.click(box());
  fireEvent.click(button("Keep record"));
  expect(props.onAbandon).not.toHaveBeenCalled();
  fireEvent.click(button("Abandon preparation"));
  expect(box().checked).toBe(false);
  fireEvent.click(box());
  view.rerender(
    pageElement(
      <RestartPreparation {...props} progress={{ ...props.progress, snapshotId: "next" }} />,
    ),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("Abandon preparation"));
  fireEvent.click(box());
  const confirm = button("Confirm abandonment");
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(props.onAbandon.mock.calls).toEqual([["next"]]);
});

it("does not promote a future-dated response after the browser clock catches up", async () => {
  const props = fixture();
  const now = Date.now();
  props.progress.expiresAt = now + 3660000;
  props.onCheck.mockResolvedValueOnce({
    ...props.progress,
    state: "ready",
    checkedAt: now + 300000,
  });
  vi.useFakeTimers();
  renderPage(<RestartPreparation {...props} />);
  await act(async () => {
    fireEvent.click(button("Check restart conditions"));
  });
  act(() => vi.advanceTimersByTime(300000));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  expect(screen.getByText(/Could not verify/)).toBeTruthy();
});

it("does not recheck after a label change while returning to the same record", async () => {
  const props = fixture();
  const view = renderPage(<RestartPreparation {...props} firstSave="snapshot" />);
  await screen.findByText(/Apple menu on Test Mac/);
  expect(screen.getByText("device")).toBeTruthy();
  act(() => window.dispatchEvent(new Event("pagehide")));
  view.rerender(
    pageElement(<RestartPreparation {...props} deviceName="Renamed" firstSave="snapshot" />),
  );
  await act(async () => {});
  expect(props.onCheck).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/Apple menu/)).toBeNull();
});

it("retires the reboot instruction after a minute even if the local clock moves back", async () => {
  vi.useFakeTimers();
  const props = fixture();
  renderPage(<RestartPreparation {...props} />);
  await act(async () => {
    fireEvent.click(button("Check restart conditions"));
  });
  expect(screen.getByText(/Apple menu/).textContent).toContain(props.deviceName);
  expect(screen.getByText(props.deviceId)).toBeTruthy();
  vi.setSystemTime(Date.now() - 300000);
  act(() => vi.advanceTimersByTime(61000));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  expect(button("Check restart conditions").disabled).toBe(false);
  expect(props.onCheck).toHaveBeenCalledTimes(1);
});

it("counts response age during clock rollback and announces withdrawal without including actions", async () => {
  vi.useFakeTimers();
  const props = fixture();
  props.onCheck.mockResolvedValueOnce({
    ...props.progress,
    state: "ready",
    checkedAt: Date.now() - 50000,
  });
  renderPage(<RestartPreparation {...props} />);
  await act(async () => {
    fireEvent.click(button("Check restart conditions"));
  });
  expect(screen.getByText(/Apple menu/)).toBeTruthy();
  vi.setSystemTime(Date.now() - 300000);
  act(() => vi.advanceTimersByTime(11000));
  expect(screen.queryByText(/Apple menu/)).toBeNull();
  const status = screen.getByRole("status", { name: props.serviceLabel });
  expect(status.textContent).toContain("Recovery record saved");
  expect(status.querySelector("button")).toBeNull();
});
