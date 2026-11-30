import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppShell,
  DesignProvider,
  type DrawerNavData,
  type NativeNavHandle,
  NavDrawer,
  type OnboardingChecklistProps,
  OVERLAY_HISTORY_MARKER,
} from "../src/index";
import { matchMediaFor } from "./width";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-native-nav");
  vi.unstubAllGlobals();
});

const sidebar = {
  context: { kind: "work" as const, org: null, primary: [], more: [], adminHref: "/admin" },
  activeNav: "new",
  account: { name: "Grant", menu: [] },
};

function compactTouch() {
  const { matchMedia } = matchMediaFor(390);
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...matchMedia(query),
    matches: query.includes("pointer: coarse") || matchMedia(query).matches,
  }));
}

const overlayEntry = () => history.state?.[OVERLAY_HISTORY_MARKER];

const checklist = (onDismiss = vi.fn()): OnboardingChecklistProps => ({
  title: "Getting started",
  progress: "1 / 2",
  summary: "1 of 2 done",
  description: "Set up your workspace.",
  dismissLabel: "Hide checklist",
  closeLabel: "Collapse",
  onDismiss,
  items: [
    { id: "model", label: "Add a model", href: "/models", done: true },
    { id: "agent", label: "Create an agent", href: "/agents/new", done: false },
  ],
});

const drawer: DrawerNavData = {
  sections: [],
  more: [],
  moreLabel: "More",
  recent: { state: "ready", items: [], onRetry() {} },
  allConversations: { label: "All conversations", href: "/conversations" },
  newConversation: { label: "New conversation", href: "/" },
  account: {
    name: "Grant",
    orgName: "Meta1",
    personalSettingsHref: "/account/profile",
    theme: null,
    status: null,
    onSignOut() {},
  },
};

describe("Workspace onboarding checklist", () => {
  it("shows the progress above admin and opens the task links without dismissing on close", async () => {
    vi.stubGlobal("matchMedia", matchMediaFor(1440).matchMedia);
    const data = checklist();
    render(
      <DesignProvider locale="en">
        <AppShell sidebar={sidebar} onboardingChecklist={data} />
      </DesignProvider>,
    );

    const entry = screen.getByRole("button", { name: "Getting started 1 / 2" });
    const admin = screen.getByRole("link", { name: /Admin console/i });
    expect(entry.compareDocumentPosition(admin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entry.querySelector("progress")?.value).toBe(1);

    const user = userEvent.setup();
    await user.click(entry);
    expect(entry.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "Getting started" });
    expect(within(dialog).getByText("Set up your workspace.")).toBeTruthy();
    const done = within(dialog).getByRole("link", { name: /Add a model/ });
    expect(done.querySelector("s")?.textContent).toBe("Add a model");
    expect(
      within(dialog)
        .getByRole("link", { name: /Create an agent/ })
        .getAttribute("href"),
    ).toBe("/agents/new");
    await user.click(within(dialog).getByRole("button", { name: "Collapse" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(data.onDismiss).not.toHaveBeenCalled();

    await user.click(entry);
    await user.click(screen.getByRole("button", { name: "Hide checklist" }));
    expect(data.onDismiss).toHaveBeenCalledOnce();
  });

  it("opens the same checklist as a bottom sheet over the compact drawer", async () => {
    render(
      <DesignProvider locale="en">
        <NavDrawer open onOpenChange={() => {}} data={drawer} onboardingChecklist={checklist()} />
      </DesignProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 2" }));
    const sheet = screen.getByRole("dialog", { name: "Getting started" });
    expect(sheet.getAttribute("data-part")).toBe("onboarding-checklist-sheet");
    expect(within(sheet).getByText("1 of 2 done")).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Collapse" }));
    expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull();
    expect(screen.getByRole("button", { name: "Getting started 1 / 2" })).toBeTruthy();
  });

  it("pops just the checklist on Back, then pops both overlays before following an item", async () => {
    compactTouch();
    history.replaceState(null, "", "/");
    const navigate = vi.fn(() => {
      expect(overlayEntry()).toBeUndefined();
    });
    render(
      <DesignProvider locale="en">
        <AppShell
          sidebar={sidebar}
          chatSurface
          drawer={drawer}
          onboardingChecklist={checklist()}
          onNavigate={navigate}
        />
      </DesignProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open menu" }));
    const drawerEntry = overlayEntry();
    expect(typeof drawerEntry).toBe("string");
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 2" }));
    expect(overlayEntry()).not.toBe(drawerEntry);

    act(() => history.back());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull(),
    );
    expect(overlayEntry()).toBe(drawerEntry);
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 2" }));
    await user.click(screen.getByRole("link", { name: "Create an agent" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/agents/new"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens from the native strip's account sheet on compact", async () => {
    vi.stubGlobal("matchMedia", matchMediaFor(390).matchMedia);
    let accountTap: (() => void) | undefined;
    const nativeNav: NativeNavHandle = {
      set() {},
      onAction: () => () => {},
      onSelect: () => () => {},
      onAccount: (tap) => {
        accountTap = tap;
        return () => {
          accountTap = undefined;
        };
      },
    };
    render(
      <DesignProvider locale="en">
        <AppShell
          sidebar={sidebar}
          chatSurface
          drawer={drawer}
          onboardingChecklist={checklist()}
          nativeNav={nativeNav}
        />
      </DesignProvider>,
    );

    act(() => accountTap?.());
    const account = screen.getByRole("dialog", { name: "Account" });
    const user = userEvent.setup();
    await user.click(within(account).getByRole("button", { name: "Getting started 1 / 2" }));
    expect(screen.getByRole("dialog", { name: "Getting started" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Collapse" }));
    expect(screen.getByRole("dialog", { name: "Account" })).toBeTruthy();
  });
});
