import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { DesignProvider, PersonName } from "../src/index";
import { findNestedBoxes } from "../src/reference/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement) => render(<DesignProvider locale="en">{ui}</DesignProvider>);

describe("PersonName (spec §6.50)", () => {
  it("reveals the supplied name and email and restores keyboard focus on Escape", async () => {
    const user = userEvent.setup();
    const name = "Alexandra Montgomery Wellington IV";
    const email = "alexandra.montgomery-wellington+platform@example.org";
    wrap(<PersonName name={name} size={24} avatarUrl={null} details={{ email }} />);
    const trigger = screen.getByRole("button", { name });
    expect(screen.queryByText(email)).toBeNull();
    trigger.focus();
    await user.keyboard("{Enter}");
    const panel = screen.getByRole("dialog", { name });
    expect(panel.textContent).toContain(email);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps names without details as ordinary text", () => {
    wrap(<PersonName name="Alex" size={24} avatarUrl={null} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("draws the initial of the name when there is no avatar url", () => {
    const { container } = wrap(<PersonName name="Grant" avatarUrl={null} size={16} />);
    const avatar = container.querySelector('[data-part="avatar"]') as HTMLElement;
    expect(avatar.getAttribute("data-shape")).toBe("circle");
    expect(avatar.getAttribute("data-size")).toBe("16");
    expect(avatar.getAttribute("data-kind")).toBe("initial");
    expect(avatar.textContent).toBe("G");
    expect(container.querySelector("img")).toBeNull();
  });

  it("draws an image, and a load error falls back to the initial without a second img", () => {
    const { container } = wrap(<PersonName name="Grant" avatarUrl="/a.png" size={24} />);
    const img = container.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/a.png");
    fireEvent.error(img);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector('[data-part="avatar"]')?.getAttribute("data-kind")).toBe(
      "initial",
    );
  });

  it("the name carries a title and is one ellipsized span", () => {
    const { container } = wrap(
      <PersonName name="A very long member display name" avatarUrl={null} size={24} />,
    );
    const text = container.querySelector('[data-part="person-name-text"]') as HTMLElement;
    expect(text.getAttribute("title")).toBe("A very long member display name");
    expect(text.textContent).toBe("A very long member display name");
  });

  it("renders the secondary text after the name", () => {
    const { container } = wrap(
      <PersonName name="Grant" avatarUrl={null} size={24} secondary="grant@example.com" />,
    );
    const text = container.querySelector('[data-part="person-name-text"]') as HTMLElement;
    const secondary = container.querySelector('[data-part="person-name-secondary"]') as HTMLElement;
    expect(secondary.textContent).toBe("grant@example.com");
    expect(text.compareDocumentPosition(secondary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("draws the initial from initialFrom when the name is a replacement word", () => {
    const { container } = wrap(
      <PersonName name="You" avatarUrl={null} size={16} initialFrom="Grant" />,
    );
    expect(container.querySelector('[data-part="avatar"]')?.textContent).toBe("G");
    expect(container.querySelector('[data-part="person-name-text"]')?.textContent).toBe("You");
  });

  it("draws no secondary part without secondary", () => {
    const { container } = wrap(<PersonName name="Grant" avatarUrl={null} size={16} />);
    expect(container.querySelector('[data-part="person-name-secondary"]')).toBeNull();
  });

  it("draws no nested box", () => {
    const { container } = wrap(
      <PersonName name="Grant" avatarUrl="/a.png" size={24} secondary="grant@example.com" />,
    );
    expect(findNestedBoxes(container)).toEqual([]);
  });
});
