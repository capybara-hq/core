import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DesignProvider, Markdown } from "../src/index";

const load = vi.hoisted(() => vi.fn());
vi.mock("katex", () => {
  load();
  throw new Error("chunk missing");
});
it("loads math only for formulas and preserves delimiters on load failure", async () => {
  const view = (text: string) => (
    <DesignProvider locale="en">
      <Markdown text={text} />
    </DesignProvider>
  );
  const { container, rerender } = render(view("price $5 to $10"));
  expect(load).not.toHaveBeenCalled();
  rerender(view("看$x^2$。"));
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(container.textContent).toBe("看$x^2$。");
});
