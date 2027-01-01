import {
  DesignProvider,
  type LinkComponent,
  Sidebar,
  type SidebarProps,
} from "@capybara-hq/design";
import {
  onlineManager,
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "../messages/zh.json";
import { noOrgConversations, useConversationGroups } from "../src/components/shell/conversations";
import { hintKeys } from "../src/components/shell/use-invalidation-stream";
import { sidebarProps } from "../src/dev/catalog/shell-fixture";
import type { ConversationGroupsPage } from "../src/lib/conversations";
import { keys } from "../src/lib/query/keys";
import { interruptReadRefresh, refreshReadPositions } from "../src/lib/query/read-refresh";
import { conversationGroupsQuery } from "../src/lib/query/shell";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import { Link, router } from "./support/navigation";
import { testQueryClient } from "./support/query";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

beforeEach(() => {
  localStorage.clear();
  router.push.mockClear();
  onError.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const conv = (id: string, agentId: string, title: string | null = null) => ({
  id,
  orgId: "o1",
  kind: "chat" as const,
  external: null,
  agentId,
  agent: {
    id: agentId,
    name: agentId,
    profile: { avatar: null, updatedAt: "2026-10-20T06:32:00.000Z" },
  },
  title,
  titleSource: null,
  deviceId: null,
  activity: null as "running" | "waiting" | null,
  lastSeq: 1,
  createdAt: "2026-10-20T06:32:00.000Z",
  updatedAt: "2026-10-20T06:32:00.000Z",
});
type Row = ReturnType<typeof conv>;
type Avatar = NonNullable<
  ConversationGroupsPage["groups"][number]["conversations"][number]["agent"]
>["profile"]["avatar"];
const group = (
  key: string,
  name: string,
  convs: Row[],
  more = false,
  avatar: Avatar = { kind: "preset", id: "fox" },
) => ({
  key,
  location: { kind: "device" as const, deviceId: key, deviceName: name, deviceAvailable: true },
  canNew: true,
  total: convs.length + Number(more),
  next: more ? `${convs.at(-1)?.id}.123` : null,
  latestAt: "2026-10-20T06:32:00.000Z",
  conversations: convs.map((c) => ({
    ...c,
    deviceId: key,
    agent: { ...c.agent, name, profile: { ...c.agent.profile, avatar } },
  })),
  more,
});

const base: Omit<SidebarProps, "conversations"> = {
  context: { kind: "work", org: null, primary: [], more: [] },
  newConversation: { href: "/agents" },
  activeNav: "",
  account: { name: "Grant", menu: [] },
  onOpenCommands: () => {},
};
const onError = vi.fn();

function Harness({
  orgId,
  path = "/",
  viewer,
  visible,
}: {
  orgId: string;
  path?: string;
  viewer: string;
  visible: boolean;
}) {
  const conversations = useConversationGroups(orgId, path, viewer, { onError, visible });
  // AppFrame also mounts the disabled drawer observer after this hook.
  useQuery({ ...conversationGroupsQuery(orgId), enabled: false });
  return <Sidebar {...base} conversations={conversations} mode="full" />;
}

/** The query client of the latest `show` (the browser's cache). */
let client: QueryClient = testQueryClient();

const frame = (orgId: string, path?: string, viewer = "viewer", visible = true) => (
  <QueryClientProvider client={client}>
    <NextIntlClientProvider locale="zh" messages={zh} timeZone="UTC">
      <DesignProvider locale="zh" link={Link as LinkComponent}>
        <Harness visible={visible} viewer={viewer} orgId={orgId} {...(path ? { path } : {})} />
      </DesignProvider>
    </NextIntlClientProvider>
  </QueryClientProvider>
);
const show = (orgId: string, path?: string) => {
  client = testQueryClient();
  return render(frame(orgId, path));
};
const section = () => screen.getByRole("region", { name: "会话" });
/** A write elsewhere (a rename, the open conversation's run) invalidates every view. */
const invalidate = (orgId = "o1") =>
  act(async () => {
    await client.invalidateQueries({ queryKey: keys.org(orgId).conversationGroupsAll() });
  });

it("includes the theme control in the account status preview only", () => {
  for (const scheme of ["dark", "light"] as const) {
    expect(sidebarProps({ accountStatusTheme: scheme }, (id) => id).theme?.value).toBe(scheme);
  }
  expect(sidebarProps({}, (id) => id).theme).toBeUndefined();
});

it("counts only waiting conversations in the filtered catalog and hides More", () => {
  const c = sidebarProps({ filter: { state: "waiting", q: "" } }, (id) => id).conversations;
  expect(c?.groups.map((g) => [g.count, g.conversations.length, g.more])).toEqual([
    [1, 1, false],
    [1, 1, false],
  ]);
});

describe("local process evidence", () => {
  const url = "GET /api/v1/orgs/o1/conversations/groups";
  const overflow = "GET /api/v1/orgs/o1/conversations?locationKey=mac&after=Recent.123";
  const local = (id: string, resume?: string) => ({
    ...conv(id, "x", id),
    kind: "external",
    agentId: null,
    agent: null,
    deviceId: "mac",
    external: {
      extension: "local-agents",
      label: "Code",
      icon: { light: "/logo.svg" },
      state: "ended",
    },
    pendingActions: ["question"],
    localProcess: resume ? { state: "stopped", resume } : undefined,
  });
  const mac = group("mac", "Mac", [conv("Recent", "a")], true);
  const marks = () => section().querySelectorAll('[data-icon="power"]');

  const observed = (id: string, state = "running") => ({
    ...local(id),
    pendingActions: [],
    activity: "running",
    localProcess: { state, remainingMs: 1000 },
  });
  const livePage = () => ({
    groups: [{ ...mac, conversations: [observed("Recent")] }],
    next: "mac.123",
  });
  const observedStates = () =>
    Array.from(section().querySelectorAll("[data-observation]"), (e) =>
      e.getAttribute("data-observation"),
    );

  it("merges a local start review into the row and collapsed group without losing questions", async () => {
    let localStartReview: { remainingMs: number } | undefined = { remainingMs: 60000 };
    stubApi({
      [url]: () =>
        json(200, {
          groups: [
            {
              ...mac,
              pendingActions: ["question"],
              localStartReview,
              conversations: [
                { ...local("Recent"), localStartReview },
                { ...local("Elsewhere"), deviceId: "other", localStartReview },
              ],
            },
          ],
          next: null,
        }),
    });
    show("o1");
    const row = await screen.findByRole("link", { name: "Recent" });
    expect(within(row).getByText("待审批")).toBeTruthy();
    expect(
      within(screen.getByRole("link", { name: "Elsewhere" })).getByText("待回答"),
    ).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Mac", expanded: true });
    await userEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Mac", description: /待审批/ })).toBe(toggle);
    localStartReview = undefined;
    await invalidate();
    await screen.findByRole("button", { name: "Mac", description: /待回答/ });
    await userEvent.click(toggle);
    expect(within(screen.getByRole("link", { name: "Recent" })).getByText("待回答")).toBeTruthy();
    expect(within(section()).queryByText("待审批")).toBeNull();
  });

  it("defers expiry while hidden and reopens a still-fresh drawer without reading", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const calls = stubApi({ [url]: () => json(200, livePage()) });
      const { rerender } = show("o1");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(observedStates()).toEqual(["running"]);
      const hide = () => rerender(frame("o1", "/", "viewer", false));
      hide();
      rerender(frame("o1"));
      expect(observedStates()).toEqual(["running"]);
      expect(calls).toHaveLength(1);
      hide();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(observedStates()).toEqual([]);
      expect(calls).toHaveLength(1);
      rerender(frame("o1"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(calls).toHaveLength(2);
      expect(observedStates()).toEqual(["running"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the overflow menu when a read receipt supersedes an in-flight renewal", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const pending: ((r: Response) => void)[] = [];
      const older = () => json(200, { conversations: [observed("Older", "idle")], next: null });
      let initial = true;
      stubApi({
        [url]: () => json(200, livePage()),
        [overflow]: () =>
          initial ? older() : new Promise<Response>((resolve) => pending.push(resolve)),
      });
      show("o1");
      const tick = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await tick(5);
      fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
      await tick(5);
      const region = section();
      const states = () =>
        Array.from(region.querySelectorAll("[data-observation]"), (e) =>
          e.getAttribute("data-observation"),
        );
      region.scrollTop = 325;
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作：Older" }), { key: "Enter" });
      await tick(10);
      const item = screen.getByRole("menuitem", { name: "重命名" });
      item.focus();
      initial = false;
      await tick(1000);
      expect(pending).toHaveLength(1);
      expect(document.activeElement).toBe(item);
      await act(async () => refreshReadPositions(client, "o1"));
      await tick(5);
      expect(pending).toHaveLength(2);
      expect(document.activeElement).toBe(item);
      expect(states()).toEqual([]);
      await act(async () => pending[0]?.(json(200, { conversations: [], next: null })));
      expect(document.activeElement).toBe(item);
      await act(async () => pending[1]?.(older()));
      expect(document.activeElement).toBe(item);
      expect(region.scrollTop).toBe(325);
      expect(states()).toEqual(["running", "idle"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires both overflow kinds with the first page and renews identical samples in one read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const more = `${url}?after=mac.123`;
      let renew: (response: Response) => void = () => {};
      const renewal = new Promise<Response>((resolve) => {
        renew = resolve;
      });
      const older = () => json(200, { conversations: [observed("Older", "idle")], next: null });
      const project = () =>
        json(200, {
          groups: [{ ...mac, key: "project", conversations: [observed("Project")] }],
          next: null,
        });
      let rows: (r: Response) => void = () => {};
      let groups: (r: Response) => void = () => {};
      let initial = true;
      const calls = stubApi({
        [url]: () => (initial ? json(200, livePage()) : renewal),
        [overflow]: () =>
          initial
            ? older()
            : new Promise<Response>((resolve) => {
                rows = resolve;
              }),
        [more]: () =>
          initial
            ? project()
            : new Promise<Response>((resolve) => {
                groups = resolve;
              }),
      });
      show("o1");
      const tick = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await tick(5);
      expect(observedStates()).toEqual(["running"]);
      await act(async () => screen.getByRole("button", { name: "显示更多" }).click());
      await tick(5);
      await act(async () => screen.getByRole("button", { name: "更多分组" }).click());
      await tick(5);
      expect(observedStates()).toEqual(["running", "idle", "running"]);
      const oldRow = screen.getByRole("link", { name: "Older" });
      const projectRow = screen.getByRole("link", { name: "Project" });
      const region = section();
      region.scrollTop = 325;
      fireEvent.keyDown(screen.getByRole("button", { name: "会话操作：Older" }), { key: "Enter" });
      await tick(10);
      const menuItem = screen.getByRole("menuitem", { name: "重命名" });
      menuItem.focus();
      const stable = () => {
        expect(oldRow.isConnected).toBe(true);
        expect(projectRow.isConnected).toBe(true);
        expect(document.activeElement).toBe(menuItem);
        expect(region.scrollTop).toBe(325);
      };
      initial = false;
      await tick(1000);
      expect(
        Array.from(region.querySelectorAll("[data-observation]"), (e) =>
          e.getAttribute("data-observation"),
        ),
      ).toEqual([]);
      expect(calls).toHaveLength(4);
      renew(json(200, livePage()));
      await tick(5);
      stable();
      groups(project());
      await tick(5);
      stable();
      rows(older());
      await tick(5);
      stable();
      expect(
        Array.from(region.querySelectorAll("[data-observation]"), (e) =>
          e.getAttribute("data-observation"),
        ),
      ).toEqual(["running", "idle", "running"]);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        url,
        overflow,
        more,
        url,
        more,
        overflow,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["invalidation", "offline", "hidden", "failure", "network", "changed group"])(
    "drops the held overflow and its actions on %s during renewal",
    async (event) => {
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      try {
        const tick = (ms: number) =>
          act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
          });
        let renewing = false;
        let release: (r: Response) => void = () => {};
        const older = () => json(200, { conversations: [observed("Older", "idle")], next: null });
        const calls = stubApi({
          [url]: () => json(200, livePage()),
          [overflow]: () =>
            renewing
              ? new Promise<Response>((resolve) => {
                  release = resolve;
                })
              : older(),
          [`${url}?after=mac.123`]: () =>
            json(200, {
              groups:
                renewing && event === "changed group"
                  ? []
                  : [{ ...mac, key: "other", conversations: [observed("Project")] }],
              next: null,
            }),
        });
        const { rerender } = show("o1");
        await tick(5);
        fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
        await tick(5);
        fireEvent.click(screen.getByRole("button", { name: "更多分组" }));
        await tick(5);
        if (event === "network") client.setDefaultOptions({ queries: { retry: 1 } });
        const item = screen.getByRole("button", { name: "会话操作：Older" });
        renewing = true;
        await tick(1000);
        expect(calls).toHaveLength(6);
        if (event !== "changed group") expect(item.isConnected).toBe(true);
        if (event === "hidden") rerender(frame("o1", "/", "viewer", false));
        if (event === "offline")
          act(() => {
            window.dispatchEvent(new Event("offline"));
          });
        if (event === "invalidation")
          await act(async () => {
            await client.invalidateQueries({
              queryKey: conversationGroupsQuery("o1").queryKey,
              refetchType: "none",
            });
          });
        if (event === "network") {
          release(json(503, { error: { code: "unavailable", message: "unavailable" } }));
          await tick(5);
        }
        if (event === "failure") {
          release(json(403, { error: { code: "forbidden", message: "forbidden" } }));
          await tick(5);
        }
        expect(item.isConnected).toBe(false);
        if (event === "invalidation" || event === "offline") {
          release(older());
          await tick(5);
          expect(screen.queryByText("Older")).toBeNull();
        }
      } finally {
        onlineManager.setOnline(true);
        vi.useRealTimers();
      }
    },
  );

  it("accepts only a mounted client read, including when a disabled observer owns the loader", async () => {
    const calls = stubApi({ [url]: () => json(200, livePage()) });
    client = testQueryClient();
    await client.prefetchQuery(conversationGroupsQuery("o1"));
    const html = renderToString(frame("o1"));
    expect(html).toContain("Recent");
    expect(html).not.toContain("data-observation");
    const { rerender } = render(frame("o1"));
    expect(observedStates()).toEqual([]);
    await invalidate();
    await vi.waitFor(() => expect(observedStates()).toEqual(["running"]));
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.org("o1").conversationList("recent") });
    });
    expect(observedStates()).toEqual(["running"]);
    rerender(frame("o1", "/", "next-viewer"));
    expect(observedStates()).toEqual([]);
    expect(calls).toHaveLength(2);
    await invalidate();
    await vi.waitFor(() => expect(observedStates()).toEqual(["running"]));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "筛选会话" }));
    await user.click(screen.getByRole("radio", { name: "等待中" }));
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    await user.click(screen.getByRole("radio", { name: "全部" }));
    expect(observedStates()).toEqual([]);
    expect(calls).toHaveLength(4);
  });

  it("does not show positive evidence for pending, waiting, moved or unavailable rows", async () => {
    stubApi({
      [url]: () =>
        json(200, {
          groups: [
            {
              ...mac,
              conversations: [
                { ...observed("Question"), pendingActions: ["question"] },
                { ...observed("Approval"), pendingActions: ["approval"] },
                { ...observed("Waiting"), activity: "waiting" },
                { ...observed("Moved"), deviceId: "elsewhere" },
              ],
            },
            {
              ...mac,
              key: "other",
              location: { ...mac.location, deviceAvailable: false },
              conversations: [observed("Unavailable")],
            },
          ],
          next: null,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "Unavailable" });
    expect(observedStates()).toEqual([]);
    expect(section().querySelector('[data-activity="running"]')).toBeNull();
    expect(within(section()).getByText("待回答")).toBeTruthy();
    expect(within(section()).getByText("待审批")).toBeTruthy();
  });

  it("removes marks offline and on exact invalidation, then rereads on reconnect and foreground", async () => {
    let fresh = true;
    const calls = stubApi({
      [url]: () => (fresh ? json(200, livePage()) : new Promise<Response>(() => {})),
    });
    show("o1");
    await vi.waitFor(() => expect(observedStates()).toEqual(["running"]));
    try {
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      expect(observedStates()).toEqual([]);
      expect(calls).toHaveLength(1);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await vi.waitFor(() => expect(observedStates()).toEqual(["running"]));
      expect(calls).toHaveLength(2);
      fresh = false;
      act(() => {
        void client.invalidateQueries({
          queryKey: conversationGroupsQuery("o1").queryKey,
          exact: true,
        });
      });
      expect(observedStates()).toEqual([]);
      fresh = true;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await vi.waitFor(() => expect(observedStates()).toEqual(["running"]));
      expect(calls).toHaveLength(4);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("retains a stop during a routine poll and clears it if invalidated mid-poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const replies: ((response: Response) => void)[] = [];
      const page = (resume?: string) =>
        json(200, {
          groups: [
            { ...mac, conversations: [{ ...local("Recent", resume), activity: "running" }] },
          ],
          next: null,
        });
      stubApi({ [url]: () => new Promise<Response>((resolve) => replies.push(resolve)) });
      show("o1");
      await act(async () => replies[0]?.(page("attempt")));
      const row = await screen.findByRole("link", { name: "Recent" });
      expect(marks()).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_100);
      });
      expect(replies).toHaveLength(2);
      expect(marks()).toHaveLength(1);
      expect(row.querySelector('[data-activity="running"]')).toBeNull();
      await act(async () => {
        void client.invalidateQueries({ queryKey: keys.org("o1").conversationGroupsAll() });
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(replies).toHaveLength(3);
      expect(marks()).toHaveLength(0);
      expect(row.querySelector('[data-activity="running"]')).toBeNull();
      await act(async () => replies[2]?.(page()));
      await act(async () => replies[1]?.(page("attempt")));
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(marks()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "does not revive an expired stop when returning to a filter (online %s)",
    async (online) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const page = (title: string, resume?: string) =>
          json(200, {
            groups: [
              {
                ...mac,
                conversations: [{ ...local("Recent", resume), title, activity: "waiting" }],
              },
            ],
            next: null,
          });
        let confirmed = true;
        let release: (response: Response) => void = () => {};
        const waitingUrl = `${url}?state=waiting`;
        const calls = stubApi({
          [url]: () => page("All", confirmed ? "attempt" : undefined),
          [waitingUrl]: () =>
            confirmed
              ? page("Filtered", "attempt")
              : new Promise<Response>((resolve) => {
                  release = resolve;
                }),
        });
        show("o1");
        await screen.findByRole("link", { name: "All" });
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        await user.click(screen.getByRole("button", { name: "筛选会话" }));
        const select = (name: string) => user.click(screen.getByRole("radio", { name }));
        await select("等待中");
        await screen.findByRole("link", { name: "Filtered" });
        expect(marks()).toHaveLength(1);
        await select("全部");
        await screen.findByRole("link", { name: "All" });
        confirmed = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_100);
        });
        expect(marks()).toHaveLength(0);
        onlineManager.setOnline(online);
        await select("等待中");
        await screen.findByRole("link", { name: "Filtered" });
        expect(marks()).toHaveLength(0);
        if (!online) {
          expect(calls).toHaveLength(3);
          await act(async () => onlineManager.setOnline(true));
        }
        await vi.waitFor(() => expect(calls).toHaveLength(4));
        expect(marks()).toHaveLength(0);
        await act(async () => release(page("Fresh", "new_conversation")));
        await screen.findByRole("link", { name: "Fresh", description: /请新建会话/ });
        expect(marks()).toHaveLength(1);
      } finally {
        onlineManager.setOnline(true);
        vi.useRealTimers();
      }
    },
  );

  it("uses the turn override without inventing observations for older devices", async () => {
    const rows = ["unknown", "stopped", "waiting", "running"].map((state) => ({
      ...local(state),
      pendingActions: [],
      activity: "running",
      ...(state !== "running" && { localTurn: { state } }),
    }));
    stubApi({
      [url]: () =>
        json(200, { groups: [{ ...mac, total: rows.length, conversations: rows }], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "unknown" });
    expect(observedStates()).toEqual([]);
    expect(section().querySelectorAll('[data-activity="waiting"]')).toHaveLength(1);
    expect(section().textContent).not.toContain("状态未知");
  });

  it("keeps unverified local turns filterable without announcing them as running", async () => {
    const running = { ...local("Local"), activity: "running" };
    const rows = [
      running,
      { ...local("Wait"), activity: "waiting" },
      { ...conv("Native", "a", "Native"), activity: "running" },
      {
        ...running,
        id: "Other",
        title: "Other",
        external: { ...running.external, extension: "other" },
      },
    ];
    stubApi({
      [url]: () =>
        json(200, { groups: [{ ...mac, total: rows.length, conversations: rows }], next: null }),
    });
    show("o1");
    const row = await screen.findByRole("link", { name: "Local" });
    expect(row.querySelector('[data-part="state-dot"]')).toBeNull();
    expect(
      screen.getByRole("link", {
        name: "Local",
        description: (s) => s.includes("待回答") && !s.includes("运行中"),
      }),
    ).toBe(row);
    expect(section().querySelectorAll('[data-activity="running"]')).toHaveLength(2);
    expect(section().querySelectorAll('[data-activity="waiting"]')).toHaveLength(1);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "筛选会话" }));
    await user.click(screen.getByRole("radio", { name: "运行中" }));
    expect(screen.getByRole("link", { name: "Local" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Wait" })).toBeNull();
  });

  it("rechecks a fresh grouped list when the tab returns without a stream event", async () => {
    let confirmed = true;
    const calls = stubApi({
      [url]: () =>
        json(200, {
          groups: [{ ...mac, conversations: [local("Recent", confirmed ? "attempt" : undefined)] }],
          next: null,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "Recent" });
    expect(marks()).toHaveLength(1);
    confirmed = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([url, url]);
  });

  it("refreshes grouped and expanded stops on the account hint without probing a device", async () => {
    let confirmed = true;
    const calls = stubApi({
      [url]: () =>
        json(200, {
          groups: [{ ...mac, conversations: [local("Recent", confirmed ? "attempt" : undefined)] }],
          next: null,
        }),
      [overflow]: () =>
        json(200, {
          conversations: [local("Older", confirmed ? "new_conversation" : undefined)],
          next: null,
        }),
    });
    show("o1");
    const recent = await screen.findByRole("link", { name: "Recent" });
    expect(recent.querySelector("img")?.getAttribute("src")).toBe("/logo.svg");
    expect(within(recent).getByText("待回答")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "Older" });
    expect(marks()).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Recent", description: /尝试恢复/ })).toBe(recent);
    expect(screen.getByRole("link", { name: "Older", description: /请新建会话/ })).toBeTruthy();
    confirmed = false;
    await act(async () => {
      for (const queryKey of hintKeys("o1", "conversation-state")) {
        await client.invalidateQueries({ queryKey });
      }
    });
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
    await screen.findByRole("link", { name: "Older" });
    expect(marks()).toHaveLength(0);
    expect(within(section()).getAllByText("待回答")).toHaveLength(2);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([url, overflow, url, overflow]);
  });

  it("drops invalidated evidence and ignores native, moved and unavailable devices", async () => {
    let available = true;
    const page = () =>
      json(200, {
        groups: [
          {
            ...mac,
            location: { ...mac.location, deviceAvailable: available },
            total: 3,
            conversations: [
              local("Recent", "unknown"),
              { ...local("Moved", "attempt"), deviceId: "other" },
              {
                ...conv("Native", "a", "Native"),
                deviceId: "mac",
                localProcess: { state: "stopped", resume: "attempt" },
              },
            ],
          },
        ],
        next: null,
      });
    let release: (response: Response) => void = () => {};
    stubApi({
      [url]: () =>
        available
          ? page()
          : new Promise<Response>((resolve) => {
              release = resolve;
            }),
    });
    show("o1");
    await screen.findByRole("link", { name: "Recent" });
    expect(marks()).toHaveLength(1);
    available = false;
    await act(async () => {
      void client.invalidateQueries({ queryKey: keys.org("o1").conversationGroupsAll() });
    });
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
    await act(async () => release(page()));
    await screen.findByRole("button", { name: "设备不可用" });
    expect(marks()).toHaveLength(0);
  });

  it("keeps placeholder and archived titles without a previous view's marks", async () => {
    const page = () =>
      json(200, {
        groups: [{ ...mac, conversations: [local("Recent", "unknown")] }],
        next: null,
        archivedCount: 1,
      });
    const calls = stubApi({
      [url]: page,
      [`${url}?q=Rec`]: () => new Promise<Response>(() => {}),
      [`${url}?q=Rec&archived=1`]: page,
    });
    show("o1");
    await screen.findByRole("link", { name: "Recent" });
    expect(marks()).toHaveLength(1);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "筛选会话" }));
    await user.type(screen.getByRole("textbox", { name: "按标题搜索" }), "Rec");
    expect(marks()).toHaveLength(0);
    await vi.waitFor(() => expect(calls.at(-1)?.url).toContain("?q=Rec"));
    expect(screen.getByRole("link", { name: "Recent" })).toBeTruthy();
    expect(marks()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "已归档" }));
    await screen.findByRole("button", { name: "返回会话列表：已归档" });
    await screen.findByRole("link", { name: "Recent" });
    expect(marks()).toHaveLength(0);
  });
});

describe("revalidating expanded locations", () => {
  const extra = () => json(200, { conversations: [conv("x", "a", "Earlier")], next: null });
  const fail = () => json(500, { error: { code: "internal", message: "x" } });
  async function editing() {
    let next: () => Promise<Response> | Response = extra;
    let firstFailed = false;
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        firstFailed
          ? fail()
          : json(200, {
              groups: [group("abc", "Mac", [conv("c", "a", "First")], true)],
              next: null,
            }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123": () => next(),
    });
    show("o1");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "显示更多" }));
    await user.click(await screen.findByRole("button", { name: "会话操作：Earlier" }));
    await user.click(await screen.findByRole("menuitem", { name: "重命名" }));
    const input = (await screen.findByRole("textbox", { name: "会话标题" })) as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "Unsaved");
    input.setSelectionRange(2, 4);
    return {
      async refresh(first = false) {
        firstFailed = first;
        let release: (r: Response) => void = () => {};
        const held = new Promise<Response>((resolve) => {
          release = resolve;
        });
        next = () => held;
        await invalidate();
        await vi.waitFor(() =>
          expect(screen.queryByRole("textbox", { name: "会话标题" })).toBeNull(),
        );
        expect(screen.queryByText("Earlier")).toBeNull();
        return (r: Response) => act(async () => release(r));
      },
    };
  }
  it("restores the editor, selection and focus only after the same row returns", async () => {
    const e = await editing();
    const list = section().querySelector<HTMLElement>('[data-part="conversation-list"]');
    if (!list) throw new Error("Missing sidebar list");
    const measured = vi
      .spyOn(list, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 240, 640));
    section().scrollTop = 322;
    const release = await e.refresh();
    expect(list.style.minHeight).toBe("640px");
    await release(extra());
    measured.mockRestore();
    expect(list.style.minHeight).toBe("");
    expect(section().scrollTop).toBe(322);
    const input = (await screen.findByRole("textbox", { name: "会话标题" })) as HTMLInputElement;
    expect(input.value).toBe("Unsaved");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
  });
  it("keeps focus where the viewer moved it during the refresh", async () => {
    const e = await editing();
    const release = await e.refresh();
    const link = screen.getByRole("link", { name: "First" });
    link.focus();
    await release(extra());
    await screen.findByRole("textbox", { name: "会话标题" });
    expect(document.activeElement).toBe(link);
  });

  it("does not restore the draft on a different row or later reappearance", async () => {
    const e = await editing();
    const release = await e.refresh();
    await release(json(200, { conversations: [conv("y", "b", "Other")], next: null }));
    await screen.findByRole("link", { name: "Other" });
    await (await e.refresh())(extra());
    await screen.findByRole("link", { name: "Earlier" });
    expect(screen.queryByRole("textbox", { name: "会话标题" })).toBeNull();
  });
  it.each([true, false])(
    "clears overflow on failed revalidation (first page failure %s)",
    async (first) => {
      const e = await editing();
      const release = await e.refresh(first);
      if (!first) {
        await release(fail());
        await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      }
      expect(screen.queryByRole("textbox", { name: "会话标题" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
    },
  );
});

describe("useConversationGroups", () => {
  it("renders my groups; untitled rows read 未命名会话; the row under /chat/<id> is current", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "整理要点"), conv("c2", "a1")])],
          next: null,
        }),
    });
    show("o1", "/chat/c1");
    const row = await screen.findByRole("link", { name: "整理要点" });
    expect(row.getAttribute("href")).toBe("/chat/c1");
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(within(section()).getByText(/^未命名会话 · /)).toBeTruthy();
    expect(screen.getByRole("button", { name: "研究助手" })).toBeTruthy();
  });

  it("conversation rows show the avatars the groups carry, with no agents list cached or read", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [
            group("a1", "研究助手", [conv("c1", "a1", "一")], false, { kind: "preset", id: "owl" }),
            group("a2", "客服分流", [conv("c2", "a2", "二")], false, {
              kind: "upload",
              uploadId: "u1",
            }),
            group("a3", "echo agent", [conv("c3", "a3", "三")], false, null),
          ],
          next: null,
        }),
    });
    // a page that reads no agents: the cache has none when the sidebar paints
    show("o1", "/connectors");
    await screen.findByRole("link", { name: "一" });
    const head = (name: string) =>
      screen.getByRole("link", { name }).querySelector('[data-part="avatar"]');
    expect(head("一")?.getAttribute("data-preset")).toBe("owl");
    expect(head("二")?.getAttribute("data-kind")).toBe("image");
    expect(head("二")?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/orgs/o1/agents/a2/avatar?v=2026-10-20T06%3A32%3A00.000Z",
    );
    expect(head("三")?.getAttribute("data-kind")).toBe("initial");
    expect(head("三")?.textContent).toBe("E");
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/conversations/groups"]);
  });

  it("More loads the group's next conversations after the last one", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")], true)],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
        json(200, { conversations: [conv("c0", "a1", "二")], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(within(section()).getByRole("button", { name: "显示更多" }));
    expect(await screen.findByRole("link", { name: "二" })).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/conversations?locationKey=a1&after=c1.123"))).toBe(
      true,
    );
    expect(within(section()).queryByRole("button", { name: "显示更多" })).toBeNull();
  });

  it("More groups appends the next page, de-duplicating groups by location key", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])], next: "a1" }),
      "GET /api/v1/orgs/o1/conversations/groups?after=a1": () =>
        json(200, {
          groups: [
            group("a1", "研究助手", [conv("c1", "a1", "一")]),
            group("a2", "客服分流", [conv("c9", "a2", "九")]),
          ],
          next: null,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(screen.getByRole("button", { name: "更多分组" }));
    expect(await screen.findByRole("link", { name: "九" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "研究助手" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "更多分组" })).toBeNull();
  });

  it("a failed load shows Retry, which loads again", async () => {
    let fail = true;
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        fail
          ? json(500, { error: { code: "internal", message: "x" } })
          : json(200, { groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])], next: null }),
    });
    show("o1");
    expect(await within(section()).findByText("会话列表加载失败")).toBeTruthy();
    fail = false;
    await userEvent.click(within(section()).getByRole("button", { name: /重试/ }));
    expect(await screen.findByRole("link", { name: "一" })).toBeTruthy();
  });

  it("switching org reloads and never shows org A's conversations under org B", async () => {
    let releaseB: (r: Response) => void = () => {};
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "A 的会话")])],
          next: null,
        }),
      "GET /api/v1/orgs/o2/conversations/groups": () =>
        new Promise<Response>((r) => {
          releaseB = r;
        }),
    });
    const r = show("o1");
    await screen.findByRole("link", { name: "A 的会话" });
    r.rerender(frame("o2"));
    expect(screen.queryByRole("link", { name: "A 的会话" })).toBeNull();
    expect(section().getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      releaseB(
        json(200, {
          groups: [group("b1", "客服分流", [conv("d1", "b1", "B 的会话")])],
          next: null,
        }),
      );
    });
    expect(await screen.findByRole("link", { name: "B 的会话" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "A 的会话" })).toBeNull();
  });

  it("the group ＋ opens a new conversation at this location without choosing an agent", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(screen.getByRole("button", { name: "在 研究助手 新建会话" }));
    expect(router.push).toHaveBeenCalledWith("/?locationKey=a1&conversationId=c1");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("mixes local and native agents, disambiguates same-name projects and keeps paths out of links", async () => {
    const project = (key: string, path: string) => ({
      ...group(key, "Mac", [conv(key, "a", key)]),
      location: {
        kind: "project",
        deviceName: "Mac",
        deviceId: "d",
        deviceAvailable: true,
        project: { name: "core", path },
      },
    });
    const first = project("abc", "/one/core");
    const external = {
      ...conv("e", "x", "Build"),
      agent: null,
      agentId: null,
      kind: "external",
      external: { label: "Code", icon: { light: "/logo.svg" } },
    };
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [
            { ...first, total: 2, conversations: [external, ...first.conversations] },
            project("def", "/two/core"),
          ],
          next: null,
        }),
    });
    show("o1", "/chat/e");
    const row = await screen.findByRole("link", { name: "Build" });
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.querySelector("img")?.getAttribute("src")).toBe("/logo.svg");
    const headers = screen.getAllByRole("button", { name: /^Mac · core/ });
    expect(new Set(headers.map((h) => h.title)).size).toBe(2);
    for (const header of headers) {
      expect(header.textContent).toBe(header.title);
      expect(within(header).getByText("· core")).toBeTruthy();
      expect(within(header).getByText(/^· \/(one|two)\/core$/)).toBeTruthy();
    }
    await userEvent.click(screen.getByRole("button", { name: /^在 Mac .*one/ }));
    expect(router.push).toHaveBeenCalledWith("/?locationKey=abc&conversationId=e");
    expect(calls).toHaveLength(1);
  });

  it("keeps separators inside both names and retains the directory on deleted devices", async () => {
    const project = (key: string, available: boolean) => ({
      ...group(key, "Mac", [conv(key, "a", key)]),
      canNew: available,
      location: {
        kind: "project",
        deviceName: available ? "Mac · Pro" : null,
        deviceId: key,
        deviceAvailable: available,
        project: { name: "core · ui", path: "/src/core · ui" },
      },
    });
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [project("abc", true), project("def", false)], next: null }),
    });
    show("o1");
    for (const device of ["Mac · Pro", "设备不可用"]) {
      const name = `${device} · core · ui`;
      const toggle = await screen.findByRole("button", { name });
      expect(toggle.title).toBe(name);
      expect(within(toggle).getByText(device)).toBeTruthy();
      expect(within(toggle).getByText("· core · ui")).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: /^在 设备不可用/ })).toBeNull();
  });

  it("keeps deleted devices separate from Unbound and offers no plus", async () => {
    const old = group("abc", "Mac", [conv("c", "a", "History")]);
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [
            {
              ...old,
              location: { ...old.location, deviceAvailable: false, deviceName: null },
              canNew: false,
            },
            {
              ...group("def", "", [conv("d", "a", "Free")]),
              location: { kind: "unbound" },
              canNew: false,
            },
          ],
          next: null,
        }),
    });
    show("o1");
    await screen.findByRole("button", { name: "未绑定设备" });
    expect(screen.getByRole("button", { name: "设备不可用" })).toBeTruthy();
    expect(within(section()).queryByRole("button", { name: /新建会话/ })).toBeNull();
  });

  it("refreshes a missing archived row cursor once in the same filter", async () => {
    const url = "GET /api/v1/orgs/o1/conversations/groups";
    let reads = 0;
    stubApi({
      [url]: () => json(200, { groups: [], next: null, archivedCount: 2 }),
      [`${url}?archived=1`]: () => json(200, { groups: [], next: null, archivedCount: 2 }),
      [`${url}?state=waiting&archived=1`]: () =>
        json(200, {
          groups: [
            group(
              "abc",
              "Mac",
              [{ ...conv("c", "a", ++reads === 1 ? "Before" : "After"), activity: "waiting" }],
              true,
            ),
          ],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123&state=waiting&archived=1":
        () => json(200, { conversations: [], next: null, cursorMissing: true }),
    });
    show("o1");
    await userEvent.click(await screen.findByRole("button", { name: "已归档" }));
    await userEvent.click(screen.getByRole("button", { name: "筛选会话" }));
    await userEvent.click(screen.getByRole("radio", { name: "等待中" }));
    await userEvent.click(await screen.findByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "After" });
    expect(reads).toBe(2);
  });

  it("rechecks later pages on refresh even when the same location and cursor survive", async () => {
    let revoked = false;
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [group("abc", "Mac", [conv("c", "a", "First")], true)],
          next: "abc.123",
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123": () =>
        json(200, {
          conversations: revoked ? [conv("z", "a", "Allowed")] : [conv("x", "b", "Restricted")],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations/groups?after=abc.123": () =>
        json(200, {
          groups: [group("def", "PC", [conv("d", "d", revoked ? "New" : "Old")])],
          next: null,
        }),
    });
    show("o1");
    await userEvent.click(await screen.findByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "Restricted" });
    await userEvent.click(screen.getByRole("button", { name: "更多分组" }));
    await screen.findByRole("link", { name: "Old" });
    revoked = true;
    await invalidate();
    await screen.findByRole("link", { name: "Allowed" });
    await screen.findByRole("link", { name: "New" });
    expect(screen.queryByRole("link", { name: /Restricted|Old/ })).toBeNull();
  });

  it("a refresh rechecks an in-flight page before revealing any older rows", async () => {
    let release: (response: Response) => void = () => {};
    let calls = 0;
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [group("abc", "Mac", [conv("c", "a", "First")], true)], next: null }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123": () =>
        ++calls === 1
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json(200, { conversations: [conv("z", "a", "Allowed")], next: null }),
    });
    show("o1");
    await userEvent.click(await screen.findByRole("button", { name: "显示更多" }));
    await vi.waitFor(() => expect(calls).toBe(1));
    await invalidate();
    await screen.findByRole("link", { name: "Allowed" });
    await act(async () =>
      release(json(200, { conversations: [conv("x", "b", "Revoked")], next: null })),
    );
    expect(screen.queryByRole("link", { name: "Revoked" })).toBeNull();
  });

  it("moves the active row between locations after a reorder and ignores duplicate rows", async () => {
    let moved = false;
    const current = conv("x", "a", "Current");
    const mac = group("abc", "Mac", [current]);
    const pc = group("def", "PC", [conv("c", "a", "Other")]);
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: moved
            ? [group("def", "PC", [current]), group("abc", "Mac", [conv("m", "b", "Home")])]
            : [mac],
          next: moved ? null : "abc.123",
        }),
      "GET /api/v1/orgs/o1/conversations/groups?after=abc.123": () =>
        json(200, {
          groups: [{ ...pc, conversations: [current, ...pc.conversations] }],
          next: null,
        }),
    });
    show("o1", "/chat/x");
    await userEvent.click(await screen.findByRole("button", { name: "更多分组" }));
    await screen.findByRole("link", { name: "Other" });
    const active = () => screen.getByRole("link", { name: "Current", current: "page" });
    expect(active().closest(".cb-sidebar-group")?.textContent).toContain("Mac");
    moved = true;
    await invalidate();
    await screen.findByRole("link", { name: "Home" });
    expect(active().closest(".cb-sidebar-group")?.textContent).toContain("PC");
  });

  it("reloads when its query is invalidated (a conversation's title changed)", async () => {
    let title = "一";
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [group("a1", "研究助手", [conv("c1", "a1", title)])], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    title = "新的标题";
    await invalidate();
    expect(await screen.findByRole("link", { name: "新的标题" })).toBeTruthy();
  });

  it("updates pending actions independently of a waiting phase and clears expired actions", async () => {
    let pendingActions: string[] | undefined = ["question", "approval"];
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () => {
        const row = { ...conv("c1", "a1", "Draft"), activity: "waiting" as const, pendingActions };
        return json(200, {
          groups: [{ ...group("a1", "Mac", [row]), pendingActions }],
          next: null,
        });
      },
    });
    show("o1");
    const row = await screen.findByRole("link", { name: "Draft" });
    expect(within(row).getByText("待审批")).toBeTruthy();
    pendingActions = ["question"];
    await invalidate();
    await within(row).findByText("待回答");
    pendingActions = undefined;
    await userEvent.click(screen.getByRole("button", { name: "刷新会话" }));
    await vi.waitFor(() => expect(within(row).queryByText("待回答")).toBeNull());
    expect(row.closest('[data-part="conversation-row"]')?.querySelector("time")).toBeTruthy();
    expect(calls.map((call) => call.url)).toEqual(
      Array(3).fill("/api/v1/orgs/o1/conversations/groups"),
    );
  });

  it("uses the server summary for unloaded actions and rechecks expanded rows", async () => {
    let pending = true;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [
            {
              ...group("a1", "Mac", [conv("c1", "a1", "Recent")], true),
              pendingActions: pending ? ["unknown"] : undefined,
            },
          ],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
        json(200, {
          conversations: [
            { ...conv("c0", "a1", "Earlier"), pendingActions: pending ? ["unknown"] : undefined },
          ],
          next: null,
        }),
    });
    show("o1");
    const toggle = await screen.findByRole("button", { name: "Mac", expanded: true });
    await userEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Mac", description: /待处理/ })).toBe(toggle);
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole("button", { name: "显示更多" }));
    expect(
      within(await screen.findByRole("link", { name: "Earlier" })).getByText("待处理"),
    ).toBeTruthy();
    pending = false;
    await invalidate();
    await screen.findByRole("link", { name: "Earlier" });
    expect(within(section()).queryByText("待处理")).toBeNull();
    await userEvent.click(toggle);
    expect(within(toggle).queryByText("待处理")).toBeNull();
    expect(calls.filter((call) => call.url.includes("locationKey="))).toHaveLength(2);
  });

  it("reloads every 30 s, so a background conversation's state dot follows its runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let activity: "running" | null = null;
      const calls = stubApi({
        "GET /api/v1/orgs/o1/conversations/groups": () =>
          json(200, {
            groups: [group("a1", "研究助手", [{ ...conv("c1", "a1", "一"), activity }])],
            next: null,
          }),
      });
      show("o1");
      await screen.findByRole("link", { name: "一" });
      const loads = () => calls.filter((c) => c.url.includes("/conversations/groups")).length;
      const before = loads();
      activity = "running";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(loads()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapsed groups are remembered per org (m4)", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(screen.getByRole("button", { name: "研究助手" }));
    expect(
      JSON.parse(localStorage.getItem("cap.sidebar.collapsed.o1.viewer.live.all") ?? "[]"),
    ).toEqual(["a1"]);
  });

  it("no current org: an empty ready list, no request", () => {
    const calls = stubApi({});
    render(
      <NextIntlClientProvider locale="zh" messages={zh} timeZone="UTC">
        <DesignProvider locale="zh" link={Link as LinkComponent}>
          <Sidebar {...base} conversations={noOrgConversations("/")} mode="full" />
        </DesignProvider>
      </NextIntlClientProvider>,
    );
    expect(within(section()).getByText("还没有会话")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe("useConversationGroups from the cache the layout filled (web query cache §3.1)", () => {
  const page = (title: string): ConversationGroupsPage => ({
    groups: [group("a1", "研究助手", [conv("c1", "a1", title)])],
    next: null,
    archivedCount: 3,
    recentAgentIds: ["a1"],
  });
  /** `show` with the default view already cached (`data`), as the layout's prefetch leaves it. */
  const seeded = (orgId: string, data: ConversationGroupsPage) => {
    client = testQueryClient();
    client.setQueryData(conversationGroupsQuery(orgId).queryKey, data);
    return render(frame(orgId));
  };

  it("the cached page paints at once, with no browser read", async () => {
    const calls = stubApi({});
    seeded("o1", page("一"));
    expect(screen.getByRole("link", { name: "一" })).toBeTruthy();
    expect(within(section()).getByRole("button", { name: /已归档/ })).toBeTruthy();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(calls).toEqual([]);
  });

  it("a failed read without data: the error state, and 重试 loads", async () => {
    let fail = true;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        fail ? json(500, { error: { code: "internal", message: "x" } }) : json(200, page("重试后")),
    });
    show("o1");
    expect(await within(section()).findByText("会话列表加载失败")).toBeTruthy();
    const failed = calls.length;
    fail = false;
    await userEvent.click(within(section()).getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("link", { name: "重试后" })).toBeTruthy();
    expect(calls.length).toBe(failed + 1);
  });

  it("new data in the cache replaces the rows; another org's list never shows the old rows", async () => {
    stubApi({
      "GET /api/v1/orgs/o2/conversations/groups": () => new Promise<Response>(() => {}),
    });
    const r = seeded("o1", page("一"));
    await act(async () => {
      client.setQueryData(conversationGroupsQuery("o1").queryKey, page("刷新后"));
    });
    expect(await screen.findByRole("link", { name: "刷新后" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "一" })).toBeNull();
    r.rerender(frame("o2"));
    expect(screen.queryByRole("link", { name: "刷新后" })).toBeNull();
    expect(section().getAttribute("aria-busy")).toBe("true");
  });

  it("window focus reads nothing (the next path change or the poll does)", async () => {
    const calls = stubApi({});
    seeded("o1", page("一"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(calls).toEqual([]);
  });
});

describe("useConversationGroups refresh (I1)", () => {
  /** Page 1 has c1 with More; the More page has c0; a later page 1 may bring a new c2. */
  function api(opts: { fresh?: boolean; groupsNext?: string | null } = {}) {
    let pageOne = 0;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () => {
        pageOne += 1;
        const rows =
          opts.fresh && pageOne > 1
            ? [conv("c2", "a1", "新的"), conv("c1", "a1", "一")]
            : [conv("c1", "a1", "一")];
        return json(200, {
          groups: [group("a1", "研究助手", rows, true)],
          next: opts.groupsNext ?? null,
        });
      },
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
        json(200, { conversations: [conv("c0", "a1", "二")], next: null }),
      // a later page: an older latest activity than page 1's groups (the kernel's order)
      "GET /api/v1/orgs/o1/conversations/groups?after=a1": () =>
        json(200, {
          groups: [
            {
              ...group("a2", "客服分流", [conv("c9", "a2", "九")]),
              latestAt: "2026-10-19T00:00:00.000Z",
            },
          ],
          next: null,
        }),
    });
    return { calls, pageOneCalls: () => pageOne };
  }

  it("More, then a route into the older conversation and a refresh: the row stays listed and current", async () => {
    const { pageOneCalls } = api();
    const r = show("o1", "/agents");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(within(section()).getByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "二" });
    r.rerender(frame("o1", "/chat/c0"));
    await invalidate();
    await vi.waitFor(() => expect(pageOneCalls()).toBe(2));
    // let the refresh's answer apply
    await act(async () => {});
    const row = await screen.findByRole("link", { name: "二" });
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(within(section()).queryByRole("button", { name: "显示更多" })).toBeNull();
  });

  it("More, then a refresh: the loaded rows stay; a new conversation shows first", async () => {
    const { pageOneCalls } = api({ fresh: true });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(within(section()).getByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "二" });
    await invalidate();
    expect(pageOneCalls()).toBe(2);
    await screen.findByRole("link", { name: "新的" });
    await screen.findByRole("link", { name: "二" });
    const names = within(section())
      .getAllByRole("link")
      .filter((link) => link.matches('[data-part="conversation"]'))
      .map((a) => a.getAttribute("aria-label"));
    expect(names).toEqual(["新的", "一", "二"]);
  });

  it("More groups survive a refresh, and the groups cursor stays the loaded one", async () => {
    const { calls } = api({ groupsNext: "a1" });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(screen.getByRole("button", { name: "更多分组" }));
    await screen.findByRole("link", { name: "九" });
    await invalidate();
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith("/conversations/groups"))).toHaveLength(2),
    );
    await act(async () => {});
    expect(await screen.findByRole("link", { name: "九" })).toBeTruthy();
    // a2 was the last page: no More groups row comes back
    expect(screen.queryByRole("button", { name: "更多分组" })).toBeNull();
  });

  it("an older refresh answering last does not overwrite a newer one (m5)", async () => {
    const answers: ((r: Response) => void)[] = [];
    let n = 0;
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () => {
        n += 1;
        if (n === 1)
          return json(200, {
            groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])],
            next: null,
          });
        return new Promise<Response>((r) => {
          answers.push(r);
        });
      },
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await act(async () => {
      const queryKey = keys.org("o1").conversationGroupsAll();
      void client.invalidateQueries({ queryKey });
      void client.invalidateQueries({ queryKey });
    });
    expect(answers).toHaveLength(2);
    await act(async () => {
      answers[1]?.(
        json(200, { groups: [group("a1", "研究助手", [conv("c3", "a1", "最新")])], next: null }),
      );
    });
    await screen.findByRole("link", { name: "最新" });
    await act(async () => {
      answers[0]?.(
        json(200, { groups: [group("b9", "旧答复", [conv("c8", "b9", "过期")])], next: null }),
      );
    });
    expect(screen.queryByRole("button", { name: "旧答复" })).toBeNull();
    expect(screen.getByRole("link", { name: "最新" })).toBeTruthy();
  });
});

describe("useConversationGroups errors (I3)", () => {
  it("failing More and More groups report the error", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")], true)],
          next: "a1",
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
        json(500, { error: { code: "internal", message: "x" } }),
      "GET /api/v1/orgs/o1/conversations/groups?after=a1": () =>
        json(500, { error: { code: "internal", message: "x" } }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(within(section()).getByRole("button", { name: "显示更多" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("button", { name: "更多分组" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    // the rows stay, so the viewer can try again
    expect(within(section()).getByRole("button", { name: "显示更多" })).toBeTruthy();
  });
});

describe("useConversationGroups filter, archived list and row actions (web order §2.1)", () => {
  const groupsUrl = "GET /api/v1/orgs/o1/conversations/groups";

  it("links all conversations and refreshes only the current archived groups", async () => {
    const page = () =>
      json(200, {
        groups: [group("a1", "Studio Mac", [conv("c1", "a1", "整理要点")])],
        next: null,
        archivedCount: 1,
        recentAgentIds: [],
      });
    const calls = stubApi({ [groupsUrl]: page, [`${groupsUrl}?archived=1`]: page });
    show("o1");
    await screen.findByRole("link", { name: "整理要点" });
    const region = within(section());
    expect(region.getByRole("link", { name: "全部会话" }).getAttribute("href")).toBe(
      "/conversations",
    );
    const user = userEvent.setup();
    await user.click(region.getByRole("button", { name: "已归档" }));
    await region.findByRole("button", { name: "返回会话列表：已归档" });
    await region.findByRole("link", { name: "整理要点" });
    const before = calls.length;
    await user.click(region.getByRole("button", { name: "刷新会话" }));
    await vi.waitFor(() =>
      expect(calls.slice(before).map((c) => c.url)).toEqual([
        "/api/v1/orgs/o1/conversations/groups?archived=1",
      ]),
    );
    expect(region.getByRole("button", { name: "返回会话列表：已归档" })).toBeTruthy();
  });

  it("the filter asks the kernel with q and state; an empty q is omitted", async () => {
    const calls = stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "整理要点")])],
          next: null,
          archivedCount: 0,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "整理要点" });
    const user = userEvent.setup();
    await user.click(within(section()).getByRole("button", { name: "筛选会话" }));
    await user.type(screen.getByRole("textbox", { name: "按标题搜索" }), "要点");
    await vi.waitFor(() =>
      expect(calls.at(-1)?.url).toBe("/api/v1/orgs/o1/conversations/groups?q=%E8%A6%81%E7%82%B9"),
    );
    await user.clear(screen.getByRole("textbox", { name: "按标题搜索" }));
    await user.click(screen.getByRole("radio", { name: "运行中" }));
    await vi.waitFor(() =>
      expect(calls.at(-1)?.url).toBe("/api/v1/orgs/o1/conversations/groups?state=running"),
    );
    expect(calls.some((c) => c.url.includes("q=&") || c.url.endsWith("q="))).toBe(false);
  });

  it("archive refreshes the groups and reveals the archive action", async () => {
    let archived = false;
    const calls = stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: archived ? [] : [group("a1", "研究助手", [conv("c1", "a1", "一")])],
          next: null,
          archivedCount: archived ? 1 : 0,
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1": () => {
        archived = true;
        return json(200, { conversation: conv("c1", "a1", "一") });
      },
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    expect(within(section()).queryByRole("button", { name: /已归档/ })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "会话操作：一" }));
    await user.click(await screen.findByRole("menuitem", { name: "归档" }));
    expect(await within(section()).findByRole("button", { name: "已归档" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "一" })).toBeNull();
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ archived: true });
  });

  it("the archived list loads ?archived=1 groups in place; unarchive returns the row", async () => {
    let archived = true;
    const calls = stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: archived ? [] : [group("a1", "研究助手", [conv("c1", "a1", "旧的")])],
          next: null,
          archivedCount: archived ? 1 : 0,
        }),
      "GET /api/v1/orgs/o1/conversations/groups?archived=1": () =>
        json(200, {
          groups: archived ? [group("a1", "研究助手", [conv("c1", "a1", "旧的")])] : [],
          next: null,
          archivedCount: archived ? 1 : 0,
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1": () => {
        archived = false;
        return json(200, { conversation: conv("c1", "a1", "旧的") });
      },
    });
    show("o1");
    const rowKey = keys.org("o1").conversation("c1").row();
    client.setQueryData(rowKey, conv("c1", "a1", "旧的"));
    const user = userEvent.setup();
    await user.click(await within(section()).findByRole("button", { name: "已归档" }));
    expect(await screen.findByRole("link", { name: "旧的" })).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/groups?archived=1"))).toBe(true);
    await user.click(screen.getByRole("button", { name: "会话操作：旧的" }));
    await user.click(await screen.findByRole("menuitem", { name: "取消归档" }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ archived: false }),
    );
    expect(client.getQueryState(rowKey)?.isInvalidated).toBe(true);
    // The archived view stays open with a way back even after the last row leaves.
    expect(await within(section()).findByText("没有已归档的会话")).toBeTruthy();
    expect(within(section()).getByRole("button", { name: "返回会话列表：已归档" })).toBeTruthy();
  });

  it("deleting the open conversation navigates to / (a new conversation)", async () => {
    let deleted = false;
    const calls = stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: deleted ? [] : [group("a1", "研究助手", [conv("c1", "a1", "当前的")])],
          next: null,
          archivedCount: 0,
        }),
      "DELETE /api/v1/orgs/o1/conversations/c1": () => {
        deleted = true;
        return noContent();
      },
    });
    show("o1", "/chat/c1");
    await screen.findByRole("link", { name: "当前的" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "会话操作：当前的" }));
    await user.click(await screen.findByRole("menuitem", { name: "删除" }));
    const dialog = await screen.findByRole("dialog", { name: "删除会话？" });
    await user.click(within(dialog).getByRole("button", { name: "删除" }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("deleting another conversation stays on the page", async () => {
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "当前的"), conv("c2", "a1", "别的")])],
          next: null,
          archivedCount: 0,
        }),
      "DELETE /api/v1/orgs/o1/conversations/c2": () => noContent(),
    });
    show("o1", "/chat/c1");
    await screen.findByRole("link", { name: "别的" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "会话操作：别的" }));
    await user.click(await screen.findByRole("menuitem", { name: "删除" }));
    const dialog = await screen.findByRole("dialog", { name: "删除会话？" });
    await user.click(within(dialog).getByRole("button", { name: "删除" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.push).not.toHaveBeenCalled();
  });

  it("a failed action reports the error", async () => {
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])],
          next: null,
          archivedCount: 0,
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1": () =>
        json(500, { error: { code: "internal", message: "x" } }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "会话操作：一" }));
    await user.click(await screen.findByRole("menuitem", { name: "归档" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("link", { name: "一" })).toBeTruthy();
  });
});

describe("useConversationGroups refresh drops rows that left the view (review r1)", () => {
  const groupsUrl = "GET /api/v1/orgs/o1/conversations/groups";
  const at = (id: string, agentId: string, title: string, updatedAt: string) => ({
    ...conv(id, agentId, title),
    updatedAt,
  });

  it("an external archive disappears after the refresh; an older More row stays", async () => {
    // pages of two rows: c4 c3 | c2 c1; c3 is archived elsewhere, so page 1 becomes c4 c2
    const c4 = at("c4", "a1", "四", "2026-10-20T10:00:00.000Z");
    const c3 = at("c3", "a1", "三", "2026-10-20T09:00:00.000Z");
    const c2 = at("c2", "a1", "二", "2026-10-20T08:00:00.000Z");
    const c1 = at("c1", "a1", "一", "2026-10-20T07:00:00.000Z");
    let archivedElsewhere = false;
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", archivedElsewhere ? [c4, c2] : [c4, c3], true)],
          next: null,
          archivedCount: archivedElsewhere ? 1 : 0,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c2.123": () =>
        json(200, { conversations: [c1], next: null }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c3.123": () =>
        json(200, { conversations: [c2, c1], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "三" });
    await userEvent.click(within(section()).getByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "一" });
    archivedElsewhere = true;
    await invalidate();
    await vi.waitFor(() => expect(screen.queryByRole("link", { name: "三" })).toBeNull());
    await screen.findByRole("link", { name: "一" });
    const names = within(section())
      .getAllByRole("link")
      .filter((link) => link.matches('[data-part="conversation"]'))
      .map((l) => l.getAttribute("aria-label"));
    expect(names).toEqual(["四", "二", "一"]);
  });

  it("a fresh page that is complete (no more) drops every row it lacks", async () => {
    let stopped = false;
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [
            group(
              "a1",
              "研究助手",
              stopped
                ? [at("c3", "a1", "三", "2026-10-20T09:00:00.000Z")]
                : [
                    at("c3", "a1", "三", "2026-10-20T09:00:00.000Z"),
                    at("c1", "a1", "一", "2026-10-20T07:00:00.000Z"),
                  ],
            ),
          ],
          next: null,
          archivedCount: 0,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    stopped = true;
    await invalidate();
    await vi.waitFor(() => expect(screen.queryByRole("link", { name: "一" })).toBeNull());
  });

  it("a group loaded with More groups that the server no longer returns goes", async () => {
    let gone = false;
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])],
          next: gone ? null : "a1",
          archivedCount: 0,
        }),
      "GET /api/v1/orgs/o1/conversations/groups?after=a1": () =>
        json(200, { groups: [group("a2", "客服分流", [conv("c9", "a2", "九")])], next: null }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    await userEvent.click(screen.getByRole("button", { name: "更多分组" }));
    await screen.findByRole("link", { name: "九" });
    gone = true;
    await invalidate();
    await vi.waitFor(() => expect(screen.queryByRole("link", { name: "九" })).toBeNull());
  });

  it("archiving the only row of a group with more drops the group header at once", async () => {
    let n = 0;
    stubApi({
      [groupsUrl]: () => {
        n += 1;
        if (n > 1) return new Promise<Response>(() => {});
        return json(200, {
          groups: [
            group("a1", "研究助手", [conv("c1", "a1", "一")]),
            group("a2", "客服分流", [conv("c9", "a2", "九")], true),
          ],
          next: null,
          archivedCount: 0,
        });
      },
      "PATCH /api/v1/orgs/o1/conversations/c9": () =>
        json(200, { conversation: conv("c9", "a2", "九") }),
    });
    show("o1");
    await screen.findByRole("link", { name: "九" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "会话操作：九" }));
    await user.click(await screen.findByRole("menuitem", { name: "归档" }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "客服分流" })).toBeNull());
    expect(screen.getByRole("button", { name: "研究助手" })).toBeTruthy();
  });
});

describe("useConversationGroups filter races (review r1)", () => {
  const groupsUrl = "GET /api/v1/orgs/o1/conversations/groups";

  it("a filter change keeps the rows shown while the new answer loads", async () => {
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])],
          next: null,
          archivedCount: 0,
        }),
      "GET /api/v1/orgs/o1/conversations/groups?state=running": () =>
        new Promise<Response>(() => {}),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    const user = userEvent.setup();
    await user.click(within(section()).getByRole("button", { name: "筛选会话" }));
    await user.click(screen.getByRole("radio", { name: "全部" }));
    await user.click(screen.getByRole("radio", { name: "运行中" }));
    expect(section().getAttribute("aria-busy")).not.toBe("true");
    // the rows narrow locally (c1 has no activity) but the section is not a skeleton
    expect(within(section()).getByText("没有匹配的会话")).toBeTruthy();
  });

  it("an answer for the previous filter arriving last is dropped", async () => {
    let releaseOld: (r: Response) => void = () => {};
    let first = true;
    stubApi({
      [groupsUrl]: () => {
        if (first) {
          first = false;
          return json(200, {
            groups: [group("a1", "研究助手", [conv("c1", "a1", "一")])],
            next: null,
            archivedCount: 0,
          });
        }
        return new Promise<Response>((r) => {
          releaseOld = r;
        });
      },
      "GET /api/v1/orgs/o1/conversations/groups?state=waiting": () =>
        json(200, {
          groups: [group("a1", "研究助手", [{ ...conv("c5", "a1", "等我"), activity: "waiting" }])],
          next: null,
          archivedCount: 0,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    // a refresh of the unfiltered list is in flight
    await act(async () => {
      void client.invalidateQueries({ queryKey: keys.org("o1").conversationGroupsAll() });
    });
    const user = userEvent.setup();
    await user.click(within(section()).getByRole("button", { name: "筛选会话" }));
    await user.click(screen.getByRole("radio", { name: "等待中" }));
    await screen.findByRole("link", { name: "等我" });
    await act(async () => {
      releaseOld(
        json(200, {
          groups: [group("b9", "旧答复", [{ ...conv("c8", "b9", "过期"), activity: "waiting" }])],
          next: null,
          archivedCount: 0,
        }),
      );
    });
    expect(screen.queryByRole("link", { name: "过期" })).toBeNull();
    expect(screen.getByRole("link", { name: "等我" })).toBeTruthy();
  });

  it("an org switch resets the filter and the archived view", async () => {
    const calls = stubApi({
      [groupsUrl]: () => json(200, { groups: [], next: null, archivedCount: 2 }),
      "GET /api/v1/orgs/o1/conversations/groups?archived=1": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "旧的")])],
          next: null,
          archivedCount: 2,
        }),
      "GET /api/v1/orgs/o2/conversations/groups": () =>
        json(200, {
          groups: [group("b1", "客服分流", [conv("d1", "b1", "B 的会话")])],
          next: null,
          archivedCount: 0,
        }),
    });
    const r = show("o1");
    const user = userEvent.setup();
    await user.click(await within(section()).findByRole("button", { name: "已归档" }));
    await screen.findByRole("link", { name: "旧的" });
    r.rerender(frame("o2"));
    expect(await screen.findByRole("link", { name: "B 的会话" })).toBeTruthy();
    expect(within(section()).queryByRole("button", { name: /返回会话列表/ })).toBeNull();
    expect(calls.some((c) => c.url.includes("/orgs/o2/") && c.url.includes("archived"))).toBe(
      false,
    );
  });

  it("a More answer arriving after a view change is ignored", async () => {
    let releaseMore: (r: Response) => void = () => {};
    stubApi({
      [groupsUrl]: () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c1", "a1", "一")], true)],
          next: null,
          archivedCount: 1,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
        new Promise<Response>((r) => {
          releaseMore = r;
        }),
      "GET /api/v1/orgs/o1/conversations/groups?archived=1": () =>
        json(200, {
          groups: [group("a1", "研究助手", [conv("c7", "a1", "归档的")])],
          next: null,
          archivedCount: 1,
        }),
    });
    show("o1");
    await screen.findByRole("link", { name: "一" });
    const user = userEvent.setup();
    await user.click(within(section()).getByRole("button", { name: "显示更多" }));
    await user.click(within(section()).getByRole("button", { name: "已归档" }));
    await screen.findByRole("link", { name: "归档的" });
    await act(async () => {
      releaseMore(json(200, { conversations: [conv("c0", "a1", "迟到的")], next: null }));
    });
    expect(screen.queryByRole("link", { name: "迟到的" })).toBeNull();
  });
});

it("rechecks unread replies across the first and expanded pages on foreground return", async () => {
  let fresh = false;
  const calls = stubApi({
    "GET /api/v1/orgs/o1/conversations/groups": () =>
      json(200, {
        groups: [group("a1", "Mac", [Object.assign(conv("c1", "a1"), { unread: !fresh })], true)],
        next: null,
      }),
    "GET /api/v1/orgs/o1/conversations?locationKey=a1&after=c1.123": () =>
      json(200, {
        conversations: [
          {
            ...conv("c0", "a1"),
            kind: "external",
            agent: null,
            agentId: null,
            external: { extension: "local-agents", targetKey: "codex", label: "Codex" },
            unread: fresh,
          },
        ],
        next: null,
      }),
  });
  client = testQueryClient();
  const { result } = renderHook(() => useConversationGroups("o1", "/", "viewer"), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="zh" messages={zh} timeZone="UTC">
          <DesignProvider locale="zh" link={Link as LinkComponent}>
            {children}
          </DesignProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>
    ),
  });
  const unread = () =>
    result.current.groups.flatMap((g) =>
      g.conversations.filter((c) => "unread" in c && c.unread).map((c) => c.id),
    );
  await vi.waitFor(() => expect(unread()).toEqual(["c1"]));
  act(() => result.current.groups[0]?.onMore());
  await vi.waitFor(() => expect(result.current.groups[0]?.conversations).toHaveLength(2));
  expect(unread()).toEqual(["c1"]);
  fresh = true;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(unread()).toEqual(["c0"]));
  expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
});

describe("owner read refresh of an expanded location", () => {
  async function expanded(useClock = false) {
    let read = false;
    const more: ((r: Response) => void)[] = [];
    const list = () =>
      json(200, {
        conversations: [{ ...conv("earlier", "a", "Earlier"), unread: !read }],
        next: null,
      });
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [
            group("abc", "Mac", [Object.assign(conv("c", "a", "First"), { unread: !read })], true),
          ],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123": () =>
        read ? new Promise<Response>((resolve) => more.push(resolve)) : list(),
    });
    show("o1");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "显示更多" }));
    await user.click(await screen.findByRole("button", { name: "会话操作：Earlier" }));
    const item = await screen.findByRole("menuitem", { name: "重命名" });
    item.focus();
    if (useClock) vi.useFakeTimers({ shouldAdvanceTime: true });
    read = true;
    const refresh = () => act(() => refreshReadPositions(client, "o1"));
    refresh();
    await vi.waitFor(() => expect(more).toHaveLength(1));
    return { item, more, list, refresh };
  }

  it("keeps the same focused menu during overlapping receipt checks", async () => {
    const { item, more, list, refresh } = await expanded();
    expect(document.activeElement).toBe(item);
    refresh();
    await vi.waitFor(() => expect(more).toHaveLength(2));
    expect(document.activeElement).toBe(item);
    await act(async () => more[1]?.(list()));
    await act(async () => more[0]?.(json(200, { conversations: [], next: null })));
    expect(document.activeElement).toBe(item);
  });

  it("retires held rows on a stronger invalidation before a late receipt can restore them", async () => {
    const { item, more, list } = await expanded();
    expect(item.isConnected).toBe(true);
    await invalidate();
    await vi.waitFor(() => expect(more).toHaveLength(2));
    expect(item.isConnected).toBe(false);
    await act(async () => more[1]?.(json(200, { conversations: [], next: null })));
    await act(async () => more[0]?.(list()));
    expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
  });

  it("discards the held continuation and ignores a late reply when its stream disconnects", async () => {
    const { item, more, list } = await expanded();
    expect(item.isConnected).toBe(true);
    act(() => interruptReadRefresh(client, "o1"));
    await vi.waitFor(() => expect(item.isConnected).toBe(false));
    await act(async () => more[0]?.(list()));
    expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
  });

  it("bounds a delayed continuation even if another receipt arrives", async () => {
    try {
      const { item, more, refresh, list } = await expanded(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(item.isConnected).toBe(true);
      refresh();
      await vi.waitFor(() => expect(more).toHaveLength(2));
      expect(item.isConnected).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(item.isConnected).toBe(false);
      await act(async () => more[1]?.(list()));
      expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
      expect(screen.getByRole("button", { name: "显示更多" }).hasAttribute("disabled")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the original receipt deadline after a changed intermediate page drops the held tree", async () => {
    const more: ((r: Response) => void)[] = [];
    const middle = (title: string) =>
      json(200, { conversations: [conv("middle", "a", title)], next: "middle.123" });
    const last = (title: string) =>
      json(200, { conversations: [conv("last", "a", title)], next: null });
    let checking = false;
    const pending = () => new Promise<Response>((resolve) => more.push(resolve));
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [{ ...group("abc", "Mac", [conv("c", "a", "First")], true), total: 3 }],
          next: null,
        }),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=c.123": () =>
        checking ? pending() : middle("Middle"),
      "GET /api/v1/orgs/o1/conversations?locationKey=abc&after=middle.123": () =>
        checking ? pending() : last("Last"),
    });
    show("o1");
    const expand = () => userEvent.click(screen.getByRole("button", { name: "显示更多" }));
    await screen.findByRole("link", { name: "First" });
    await expand();
    await screen.findByRole("link", { name: "Middle" });
    await expand();
    const old = await screen.findByRole("link", { name: "Last" });
    checking = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => refreshReadPositions(client, "o1"));
      await vi.waitFor(() => expect(more).toHaveLength(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(old.isConnected).toBe(true);
      await act(async () => more[0]?.(middle("Changed")));
      await vi.waitFor(() => expect(more).toHaveLength(2));
      expect(old.isConnected).toBe(false);
      expect(screen.queryByText("Middle")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }
    await expand();
    await vi.waitFor(() => expect(more).toHaveLength(3));
    await act(async () => more[2]?.(middle("Current")));
    await screen.findByRole("link", { name: "Current" });
    await expand();
    await vi.waitFor(() => expect(more).toHaveLength(4));
    await act(async () => more[1]?.(last("Obsolete")));
    expect(screen.queryByText("Obsolete")).toBeNull();
    await act(async () => more[3]?.(last("Fresh")));
    expect(await screen.findByRole("link", { name: "Fresh" })).toBeTruthy();
  });

  it("rechecks the expanded depth on a visible return and ignores a deleted row arriving late", async () => {
    const { item, more, list } = await expanded();
    expect(document.visibilityState).toBe("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(more).toHaveLength(2));
    expect(item.isConnected).toBe(false);
    await act(async () => more[1]?.(json(200, { conversations: [], next: null })));
    await act(async () => more[0]?.(list()));
    expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
  });

  it("restores the requested depth with a fresh read after a hidden and visible cycle", async () => {
    const { item, more, list } = await expanded();
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(item.isConnected).toBe(false);
      expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
      expect(more).toHaveLength(1);
    } finally {
      hidden.mockRestore();
    }
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(more).toHaveLength(2));
    await act(async () => more[0]?.(list()));
    expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
    await act(async () =>
      more[1]?.(json(200, { conversations: [conv("new", "a", "Current")], next: null })),
    );
    expect(await screen.findByRole("link", { name: "Current" })).toBeTruthy();
  });

  it.each(["offline", "pagehide", "visibilitychange"])(
    "retires the previous request on %s and accepts a new expansion",
    async (event) => {
      const { item, more, list } = await expanded();
      const hidden =
        event === "visibilitychange"
          ? vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
          : undefined;
      try {
        act(() => {
          const target = event === "visibilitychange" ? document : window;
          target.dispatchEvent(new Event(event));
        });
      } finally {
        hidden?.mockRestore();
      }
      expect(item.isConnected).toBe(false);
      if (event === "offline")
        act(() => {
          window.dispatchEvent(new Event("online"));
        });
      await userEvent.setup().click(await screen.findByRole("button", { name: "显示更多" }));
      await vi.waitFor(() => expect(more).toHaveLength(2));
      await act(async () => more[0]?.(list()));
      expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
      await act(async () => more[1]?.(list()));
      expect(await screen.findByRole("link", { name: "Earlier" })).toBeTruthy();
    },
  );

  it("drops held rows on a failed continuation", async () => {
    const { item, more } = await expanded();
    expect(item.isConnected).toBe(true);
    await act(async () => more[0]?.(json(403, {})));
    await vi.waitFor(() => expect(item.isConnected).toBe(false));
    expect(screen.queryByRole("link", { name: "Earlier" })).toBeNull();
  });
});
