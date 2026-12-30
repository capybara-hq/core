import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RestartReviewDialog } from "../src/components/RestartReviewDialog";
import { pageElement, renderPage } from "./support/render";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const review = {
    reviewId: "opaque-review",
    deadline: Date.now() + 60000,
    deviceName: "Test Mac",
    deviceId: "original-device",
    service: "local-agents.agents",
    conversations: [
      { id: "one", title: "Check totals" },
      { id: "two", title: null },
    ],
  };
  return {
    review,
    serviceName: vi.fn(() => "Local agents"),
    onCancel: vi.fn(),
    onConfirm: vi.fn(),
  };
}

const checkbox = () => screen.getByRole<HTMLInputElement>("checkbox");
const confirm = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Confirm and recover" });

it("identifies the computer and every conversation and submits only the review once", () => {
  const props = fixture();
  renderPage(<RestartReviewDialog {...props} />);
  const text = screen.getByRole("dialog").textContent;
  for (const label of [
    "Test Mac",
    "original-device",
    "Local agents",
    "Check totals",
    "Untitled conversation",
    "complete copy",
  ])
    expect(text).toContain(label);
  expect(checkbox().checked).toBe(false);
  expect(confirm().disabled).toBe(true);
  fireEvent.click(checkbox());
  const button = confirm();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(props.onConfirm.mock.calls).toEqual([["opaque-review"]]);
  expect(props.onCancel).not.toHaveBeenCalled();
});

it("clears consent on dismissal and requires a new check after reopening", () => {
  const props = fixture();
  const ui = <RestartReviewDialog {...props} />;
  const { rerender } = renderPage(ui, { locale: "zh" });
  fireEvent.click(checkbox());
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(props.onCancel.mock.calls).toEqual([["opaque-review"]]);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(pageElement(null, { locale: "zh" }));
  rerender(pageElement(ui, { locale: "zh" }));
  expect(checkbox().checked).toBe(false);
  expect(props.onConfirm).not.toHaveBeenCalled();
});

it.each([
  { reviewId: "another" },
  { deviceId: "replacement" },
  { conversations: [{ id: "changed", title: "Different" }] },
])("does not carry consent to a replacement %o", (change) => {
  const props = fixture();
  const { rerender } = renderPage(<RestartReviewDialog {...props} />);
  fireEvent.click(checkbox());
  rerender(pageElement(<RestartReviewDialog {...props} review={{ ...props.review, ...change }} />));
  expect(checkbox().checked).toBe(false);
  expect(confirm().disabled).toBe(true);
});

it("rejects a click at expiry even before the display clock ticks", () => {
  const props = fixture();
  renderPage(<RestartReviewDialog {...props} />);
  fireEvent.click(checkbox());
  vi.spyOn(Date, "now").mockReturnValue(props.review.deadline);
  fireEvent.click(confirm());
  expect(props.onConfirm).not.toHaveBeenCalled();
  expect(props.onCancel.mock.calls).toEqual([["opaque-review"]]);
});

it.each([{ service: "other" }, { conversations: [] }, { deadline: 0 }])(
  "does not offer confirmation for %o",
  (change) => {
    const props = fixture();
    renderPage(<RestartReviewDialog {...props} review={{ ...props.review, ...change }} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(props.onConfirm).not.toHaveBeenCalled();
  },
);

it("distinguishes duplicate titles and untitled conversations without cluttering unique rows", () => {
  const props = fixture();
  const conversations = ["Repeated", " Repeated ", null, "  ", "Unique"].map((title, i) => ({
    id: `conversation-${i}`,
    title,
  }));
  renderPage(<RestartReviewDialog {...props} review={{ ...props.review, conversations }} />);
  for (const { id } of conversations.slice(0, 4)) expect(screen.getByText(id)).toBeTruthy();
  expect(screen.queryByText("conversation-4")).toBeNull();
});

it("dismisses the review with Escape without confirming", () => {
  const props = fixture();
  renderPage(<RestartReviewDialog {...props} />);
  fireEvent.click(checkbox());
  fireEvent.keyDown(checkbox(), { key: "Escape", code: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(props.onCancel.mock.calls).toEqual([["opaque-review"]]);
  expect(props.onConfirm).not.toHaveBeenCalled();
});

it("expires an unattended review once and clears its selection", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const props = fixture();
  renderPage(<RestartReviewDialog {...props} />);
  fireEvent.click(checkbox());
  act(() => {
    vi.advanceTimersByTime(61000);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(props.onCancel.mock.calls).toEqual([["opaque-review"]]);
  expect(props.onConfirm).not.toHaveBeenCalled();
});

it("rechecks consent if the localized service name changes", () => {
  const props = fixture();
  const { rerender } = renderPage(<RestartReviewDialog {...props} />);
  expect(props.serviceName).toHaveBeenCalledWith("local-agents.agents");
  fireEvent.click(checkbox());
  rerender(pageElement(<RestartReviewDialog {...props} serviceName={() => "Updated label"} />));
  expect(screen.getByRole("dialog").textContent).toContain("Updated label");
  expect(checkbox().checked).toBe(false);
  expect(confirm().disabled).toBe(true);
});
