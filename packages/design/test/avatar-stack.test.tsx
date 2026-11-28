import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AvatarStack, type AvatarStackItem, DesignProvider } from "../src/index";
import { css, parseCss } from "./css-rules";

// AvatarStack (spec §6.71): people circles and agent squares (presets too), overlapping, folding
// past `max` into one +N tile, named as one image.

afterEach(cleanup);

const PEOPLE: AvatarStackItem[] = [
  { kind: "person", name: "Grant" },
  { kind: "person", name: "林岚" },
  { kind: "agent", name: "构建助手", avatar: { kind: "preset", id: "capybara" } },
  { kind: "agent", name: "评审员", avatar: { kind: "preset", id: "owl" } },
  { kind: "person", name: "周牧" },
  { kind: "agent", name: "测试员", avatar: { kind: "preset", id: "fox" } },
  { kind: "person", name: "陈一" },
];

const draw = (ui: React.ReactNode, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const avatars = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-part="avatar"]')];

describe("AvatarStack", () => {
  it("draws people as circles and agents as squares with their presets", () => {
    draw(<AvatarStack items={PEOPLE.slice(0, 4)} />);
    const stack = screen.getByRole("img");
    const a = avatars(stack);
    expect(a.map((x) => x.dataset.shape)).toEqual(["circle", "circle", "square", "square"]);
    expect(a[2]?.dataset.preset).toBe("capybara");
    expect(a.every((x) => x.dataset.size === "16")).toBe(true);
    expect(stack.querySelector('[data-part="avatar-stack-more"]')).toBeNull();
  });

  it("folds past max into +N and is named by the names and the count", () => {
    draw(<AvatarStack items={PEOPLE} />);
    const stack = screen.getByRole("img", { name: "Grant、林岚、构建助手、评审员，另外 3 位" });
    expect(avatars(stack)).toHaveLength(4);
    expect(stack.querySelector('[data-part="avatar-stack-more"]')?.textContent).toBe("+3");
    expect(stack.getAttribute("title")).toBe(stack.getAttribute("aria-label"));
  });

  it("draws exactly max + 1 members whole (a +1 tile would hide one avatar)", () => {
    draw(<AvatarStack items={PEOPLE.slice(0, 5)} />);
    const stack = screen.getByRole("img");
    expect(avatars(stack)).toHaveLength(5);
    expect(stack.querySelector('[data-part="avatar-stack-more"]')).toBeNull();
  });

  it("takes a size, a max and a label, and names in English", () => {
    draw(<AvatarStack items={PEOPLE.slice(0, 4)} size={24} max={2} />, "en");
    const stack = screen.getByRole("img", { name: "Grant, 林岚 and 2 more" });
    expect(stack.dataset.size).toBe("24");
    expect(avatars(stack).every((x) => x.dataset.size === "24")).toBe(true);
    cleanup();
    draw(<AvatarStack items={PEOPLE} label="项目成员" />);
    expect(screen.getByRole("img", { name: "项目成员" })).toBeTruthy();
  });

  it("draws nothing without members", () => {
    const { container } = draw(<AvatarStack items={[]} />);
    expect(container.querySelector('[data-part="avatar-stack"]')).toBeNull();
  });

  it("overlaps by a quarter of the size, ringed with the ground it lies on", () => {
    const rules = parseCss(css("display.css"));
    const decl = (selector: string) =>
      Object.assign(
        {},
        ...rules.filter((r) => r.selector.split(", ").includes(selector)).map((r) => r.decls),
      );
    expect(decl('.cb-avatar-stack[data-size="16"] > :not(:first-child)')["margin-left"]).toBe(
      "calc(var(--cb-space-1) * -1)",
    );
    expect(decl(".cb-avatar-stack > .cb-avatar")["box-shadow"]).toBe(
      "0 0 0 1px var(--cb-avatar-stack-ground)",
    );
    expect(decl(".cb-avatar-stack")["--cb-avatar-stack-ground"]).toBe("var(--cb-panel)");
  });
});
