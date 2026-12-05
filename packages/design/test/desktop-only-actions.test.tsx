// Desktop-only actions (spec §6.72, workspace nav decision 2026-12-05: on a touch device the admins'
// configuration actions are absent, not disabled): DesktopOnly, and the `desktopOnly` flag of the
// head's actions, the card's and row's actions, menu items and the empty state's action. The pointer
// decides, never the width: a narrow desktop window keeps them.
import { cleanup, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CardGrid,
  DesignProvider,
  DesktopOnly,
  EmptyState,
  ListPage,
  ObjectCard,
  ObjectList,
  ObjectRow,
  TOUCH_QUERY,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { matchMediaFor } from "./width";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A window of `width` whose pointer is coarse (a phone or tablet) or fine (a desktop). */
function pointer(coarse: boolean, width: number) {
  const sized = matchMediaFor(width).matchMedia;
  vi.stubGlobal("matchMedia", (q: string) => {
    const t = q.trim();
    if (/pointer/.test(t)) {
      const matches = t.includes("not (any-pointer: fine)")
        ? coarse
        : t === "(any-pointer: fine)"
          ? !coarse
          : coarse;
      return { matches, media: q, addEventListener() {}, removeEventListener() {} };
    }
    return sized(q);
  });
}

const draw = (ui: React.ReactNode) => render(<DesignProvider locale="en">{ui}</DesignProvider>);

const page = () => (
  <ListPage
    header={{
      path: [{ label: "Acme" }, { label: "Plugins" }],
      title: "Plugins",
      actions: [
        { label: "Upload plugin", variant: "primary", onSelect() {}, desktopOnly: true },
        { label: "Export", variant: "default", onSelect() {} },
        { label: "Refresh sources", variant: "default", onSelect() {}, desktopOnly: true },
      ],
    }}
    listLabel="Plugins"
  >
    {null}
  </ListPage>
);

const card = () => (
  <CardGrid label="Connectors">
    <ObjectCard
      title="GitHub"
      primary={{ label: "Configure", onSelect() {}, desktopOnly: true }}
      menu={[
        { label: "Connect my account", onSelect() {} },
        { label: "Turn off", onSelect() {}, danger: true, desktopOnly: true },
      ]}
    />
  </CardGrid>
);

const row = () => (
  <ObjectList label="Skills">
    <ObjectRow
      mark={{ text: "pdf" }}
      name="pdf"
      action={{ label: "Turn off", onSelect() {}, desktopOnly: true }}
      menu={[
        { label: "Open", href: "/skills/pdf" },
        { label: "Delete", onSelect() {}, danger: true, desktopOnly: true },
      ]}
    />
  </ObjectList>
);

describe("DesktopOnly", () => {
  it("is absent on a touch device and draws its fallback there", () => {
    pointer(true, 1024);
    draw(
      <DesktopOnly fallback={<span>On</span>}>
        {<button type="button">Turn off</button>}
      </DesktopOnly>,
    );
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(screen.getByText("On")).toBeTruthy();
  });

  it("is there with a fine pointer, also in a narrow window", () => {
    pointer(false, 390);
    draw(
      <DesktopOnly fallback={<span>On</span>}>
        {<button type="button">Turn off</button>}
      </DesktopOnly>,
    );
    expect(screen.getByRole("button", { name: "Turn off" })).toBeTruthy();
    expect(screen.queryByText("On")).toBeNull();
  });

  it("the server render holds both forms, each marked for the touch query", () => {
    const html = renderToString(
      <DesignProvider locale="en">
        <DesktopOnly fallback={<span>On</span>}>
          <button type="button">Turn off</button>
        </DesktopOnly>
      </DesignProvider>,
    );
    expect(html).toMatch(/data-desktop-only=""[^>]*>.*Turn off/);
    expect(html).toMatch(/data-touch-only=""[^>]*>.*On/);
  });

  it("the touch query hides desktop-only content and shows the fallback; neither draws a box", () => {
    const rules = parseCss(css("touch.css"));
    const at = (sel: string, query: string | null) =>
      rules.filter(
        (r) =>
          r.selector
            .split(",")
            .map((s) => s.trim())
            .includes(sel) && r.at === query,
      );
    expect(at("[data-desktop-only]", TOUCH_QUERY).at(-1)?.decls.display).toBe("none");
    expect(at("[data-touch-only]", TOUCH_QUERY).at(-1)?.decls.display).toBe("contents");
    expect(at("[data-touch-only]", null).at(-1)?.decls.display).toBe("none");
    expect(at(".cb-desktop-only", null).at(-1)?.decls.display).toBe("contents");
  });
});

describe("desktop-only actions", () => {
  it("the head's desktop-only actions are absent on touch, the others stay", () => {
    pointer(true, 1024);
    draw(page());
    expect(screen.queryByRole("button", { name: /Upload plugin/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh sources" })).toBeNull();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
  });

  it("the head draws them all with a fine pointer", () => {
    pointer(false, 1280);
    draw(page());
    expect(screen.getByRole("button", { name: /Upload plugin/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh sources" })).toBeTruthy();
  });

  it("before hydration the head's desktop-only actions are marked for the touch query", () => {
    const html = renderToString(<DesignProvider locale="en">{page()}</DesignProvider>);
    expect(html).toMatch(/data-desktop-only=""[^>]*>(?:(?!data-desktop-only).)*Upload plugin/);
    expect(html).toMatch(/data-desktop-only=""[^>]*>(?:(?!data-desktop-only).)*Refresh sources/);
  });

  it("a card's desktop-only primary and menu items are absent on touch", () => {
    pointer(true, 1024);
    draw(card());
    expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
    expect(screen.queryByText("Turn off")).toBeNull();
    // the member's own action stays (the lone safe item, drawn as a button)
    expect(screen.getByRole("button", { name: "Connect my account" })).toBeTruthy();
  });

  it("a card draws them with a fine pointer", () => {
    pointer(false, 1280);
    draw(card());
    expect(screen.getByRole("button", { name: "Configure" })).toBeTruthy();
  });

  it("a row's desktop-only action and menu items are absent on touch", () => {
    pointer(true, 1024);
    draw(row());
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(screen.queryByText("Delete")).toBeNull();
    expect(screen.getByRole("link", { name: "Open" })).toBeTruthy();
  });

  it("a row draws them with a fine pointer", () => {
    pointer(false, 1280);
    draw(row());
    expect(screen.getByRole("button", { name: "Turn off" })).toBeTruthy();
  });

  it("the empty state's desktop-only action is absent on touch, there with a fine pointer", () => {
    const empty = (
      <EmptyState
        text="No connections yet"
        action={{
          label: "New connection",
          variant: "primary",
          href: "/channels/new",
          desktopOnly: true,
        }}
      />
    );
    pointer(true, 1024);
    const { unmount } = draw(empty);
    expect(screen.queryByRole("link", { name: "New connection" })).toBeNull();
    unmount();
    pointer(false, 1280);
    draw(empty);
    expect(screen.getByRole("link", { name: "New connection" })).toBeTruthy();
  });
});
