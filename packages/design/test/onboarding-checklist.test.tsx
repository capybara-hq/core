import assert from "node:assert/strict";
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
  progress: "1 / 3",
  summary: "1 of 3 done",
  description: "Set up your workspace.",
  dismissLabel: "Hide checklist",
  closeLabel: "Collapse",
  assistLabel: "Ask an agent",
  selfLabel: "Do it myself",
  onDismiss,
  onOpen: vi.fn(),
  items: [
    { id: "model", label: "Add a model", done: true },
    {
      id: "agent",
      label: "Create an agent",
      selfHref: "/agents/new",
      assistHref: "/?onboarding=create-agent",
      done: false,
    },
    { id: "device", label: "Connect a device", selfHref: "/devices", done: false },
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

    const entry = screen.getByRole("button", { name: "Getting started 1 / 3" });
    const admin = screen.getByRole("link", { name: /Admin console/i });
    expect(entry.compareDocumentPosition(admin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entry.querySelector("progress")?.value).toBe(1);
    expect(data.onOpen).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(entry);
    expect(entry.getAttribute("aria-expanded")).toBe("true");
    expect(data.onOpen).toHaveBeenCalledOnce();
    const dialog = screen.getByRole("dialog", { name: "Getting started" });
    expect(within(dialog).getByText("Set up your workspace.")).toBeTruthy();
    const [completed, paired, selfOnly] = within(dialog).getAllByRole("listitem");
    assert(completed && paired && selfOnly);
    expect(within(completed).getByText("Done").classList.contains("cb-sr-only")).toBe(false);
    expect(within(completed).getByText("Add a model").tagName).toBe("S");
    expect(within(completed).queryByRole("link")).toBeNull();
    expect(within(paired).getByRole("link", { name: "Ask an agent" }).getAttribute("href")).toBe(
      "/?onboarding=create-agent",
    );
    expect(within(paired).getByRole("link", { name: "Do it myself" }).getAttribute("href")).toBe(
      "/agents/new",
    );
    expect(within(selfOnly).queryByRole("link", { name: "Ask an agent" })).toBeNull();
    expect(within(selfOnly).getByRole("link", { name: "Do it myself" }).getAttribute("href")).toBe(
      "/devices",
    );
    await user.click(within(dialog).getByRole("button", { name: "Collapse" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(data.onDismiss).not.toHaveBeenCalled();
    expect(data.onOpen).toHaveBeenCalledOnce();

    await user.click(entry);
    await user.click(screen.getByRole("button", { name: "Hide checklist" }));
    expect(data.onOpen).toHaveBeenCalledTimes(2);
    expect(data.onDismiss).toHaveBeenCalledOnce();
  });

  it("opens the same checklist as a bottom sheet over the compact drawer", async () => {
    const data = checklist();
    render(
      <DesignProvider locale="en">
        <NavDrawer open onOpenChange={() => {}} data={drawer} onboardingChecklist={data} />
      </DesignProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 3" }));
    const sheet = screen.getByRole("dialog", { name: "Getting started" });
    expect(sheet.getAttribute("data-part")).toBe("onboarding-checklist-sheet");
    expect(data.onOpen).toHaveBeenCalledOnce();
    expect(within(sheet).getByText("1 of 3 done")).toBeTruthy();
    const list = within(sheet).getByRole("list");
    expect(list.getAttribute("data-layout")).toBe("stacked");
    const [completed, paired, selfOnly] = within(list).getAllByRole("listitem");
    assert(completed && paired && selfOnly);
    expect(within(completed).getByText("Done").classList.contains("cb-sr-only")).toBe(false);
    expect(within(completed).queryByRole("link")).toBeNull();
    const assist = within(paired).getByRole("link", { name: "Ask an agent" });
    const self = within(paired).getByRole("link", { name: "Do it myself" });
    expect(assist.getAttribute("data-variant")).toBe("secondary");
    expect(self.getAttribute("data-variant")).toBe("default");
    expect(assist.parentElement).toBe(self.parentElement);
    expect(within(selfOnly).getAllByRole("link")).toHaveLength(1);

    await user.click(within(sheet).getByRole("button", { name: "Collapse" }));
    expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull();
    expect(screen.getByRole("button", { name: "Getting started 1 / 3" })).toBeTruthy();
  });

  it.each([
    ["Ask an agent", "/?onboarding=create-agent"],
    ["Do it myself", "/agents/new"],
  ])("pops both compact overlays before following %s", async (action, href) => {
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
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 3" }));
    expect(overlayEntry()).not.toBe(drawerEntry);

    act(() => history.back());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Getting started" })).toBeNull(),
    );
    expect(overlayEntry()).toBe(drawerEntry);
    await user.click(screen.getByRole("button", { name: "Getting started 1 / 3" }));
    const [, paired] = within(screen.getByRole("dialog", { name: "Getting started" })).getAllByRole(
      "listitem",
    );
    assert(paired);
    await user.click(within(paired).getByRole("link", { name: action }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(href));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens from the native strip's account sheet on compact", async () => {
    const data = checklist();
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
          onboardingChecklist={data}
          nativeNav={nativeNav}
        />
      </DesignProvider>,
    );

    act(() => accountTap?.());
    const account = screen.getByRole("dialog", { name: "Account" });
    const user = userEvent.setup();
    expect(data.onOpen).not.toHaveBeenCalled();
    await user.click(within(account).getByRole("button", { name: "Getting started 1 / 3" }));
    expect(data.onOpen).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog", { name: "Getting started" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Collapse" }));
    expect(screen.getByRole("dialog", { name: "Account" })).toBeTruthy();
  });
});
