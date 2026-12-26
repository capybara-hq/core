import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DesignProvider, EmptyState } from "../src/index";

afterEach(cleanup);

it.each([
  ["no-results", "search"],
  ["forbidden", "lock"],
  ["error", "circle-alert"],
] as const)("uses one decorative icon for %s even with custom branding", (reason, icon) => {
  const { container } = render(
    <DesignProvider
      locale="en"
      brand={{
        markUrl: "/mark.svg",
        illustrationUrl: null,
        productName: null,
        wordmark: null,
        decoration: "none",
      }}
    >
      <EmptyState size="panel" reason={reason} text="No records" />
    </DesignProvider>,
  );
  const art = container.querySelector('[data-part="empty-illustration"]');
  expect(art?.getAttribute("aria-hidden")).toBe("true");
  expect(art?.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(icon);
  expect(art?.querySelector('[data-part="empty-brand-art"]')).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getAllByText("No records")).toHaveLength(1);
});

it("keeps compact feedback text-only and lets the caller retry", async () => {
  const onSelect = vi.fn();
  const user = userEvent.setup();
  const { container } = render(
    <EmptyState
      size="compact"
      reason="error"
      text="Unavailable"
      action={{ label: "Retry", variant: "default", onSelect }}
    />,
  );
  expect(container.querySelector('[data-part="empty-illustration"]')).toBeNull();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(onSelect).toHaveBeenCalledTimes(1);
});
