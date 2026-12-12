import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DesignProvider, SigningPrompt, type SigningPromptProps } from "../src/index";

afterEach(cleanup);

function prompt(state: SigningPromptProps["state"], onSign = vi.fn()) {
  return (
    <DesignProvider locale="en">
      <SigningPrompt
        device="Notebook"
        context="Release notes"
        title="Sign request"
        statement={"pnpm build\n<output>"}
        exactLabel="Exact text being signed"
        rows={[{ label: "Command", value: "pnpm build" }]}
        command
        status={state}
        state={state}
        action="Sign"
        dismiss="Cancel"
        onSign={onSign}
        onDismiss={vi.fn()}
      />
    </DesignProvider>
  );
}

it("keeps the statement literal and allows keyboard retry after cancellation", async () => {
  const sign = vi.fn();
  render(prompt("cancelled", sign));
  expect(screen.getByText("Command")).toBeTruthy();
  expect(screen.getByText("Exact text being signed")).toBeTruthy();
  expect(document.querySelector('[data-part="signing-statement"]')?.textContent).toBe(
    "pnpm build\n<output>",
  );
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Sign" }).focus();
  await user.keyboard("{Enter}");
  expect(sign).toHaveBeenCalledOnce();
});

it("prevents duplicate signing and announces errors or completion", () => {
  const { rerender } = render(prompt("waiting"));
  expect(screen.getByRole("button", { name: "Sign" }).hasAttribute("disabled")).toBe(true);
  rerender(prompt("error"));
  expect(screen.getByRole("alert").textContent).toBe("error");
  rerender(prompt("signed"));
  expect(screen.getByRole("status").textContent).toBe("signed");
  expect(screen.queryByRole("button")).toBeNull();
});
