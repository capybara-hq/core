import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentType, type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { PLUGIN_CLIENT } from "../src/components/client-ext/host-api";
import { ComponentHost } from "../src/components/extension-ui/ClientComponentBlock";
import { OwnerSections } from "../src/components/OwnerSections";
import type { Device } from "../src/lib/devices";
import { deviceQuery } from "../src/lib/query/devices";
import { hostDecisionsQuery, machineQuery } from "../src/lib/query/owner";
import { meQuery } from "../src/lib/query/shell";
import { bodyOf, json, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { machine, ownerRoutes } from "./support/owner";
import { ME, pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const browser = vi.hoisted(() => ({ trusted: true }));
vi.mock("../src/lib/review-click", () => ({
  trustedButtonClick: (event: Event) => browser.trusted && event.type === "click",
}));
const setup = "/p/fake-local/agents?view=setup&deviceId=e1";
const base = "/api/v1/orgs/o1/devices/e1";
const device = {
  id: "e1",
  name: "Laptop",
  available: true,
  machine: { id: "m1" },
  provider: { declarations: { owner: true, hostServices: true } },
} as Device;
const review = {
  intentId: "exact",
  deviceId: "e1",
  service: "fake-local.agents",
  digest: "sha256:abc",
};
const received = vi.fn();
function Setup() {
  const useAction = PLUGIN_CLIENT.useAction as () => (
    id: string,
    input: unknown,
  ) => Promise<unknown>;
  const action = useAction();
  const Button = PLUGIN_CLIENT.Button as ComponentType<{ onClick(): void; children: ReactNode }>;
  return (
    <Button onClick={() => void action("setup", { payload: { deviceId: "e1" } }).then(received)}>
      Start and detect
    </Button>
  );
}
beforeEach(() => {
  browser.trusted = true;
  received.mockClear();
  resetNavigation(setup.split("?")[0]);
  window.history.replaceState(null, "", setup);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});
function run() {
  const client = testQueryClient();
  client.setQueryData(meQuery().queryKey, ME);
  const exact = { ...review, expiresAt: Date.now() + 60000 };
  const state = {
    pending: [{ ...exact, intentId: "another" }, exact],
    result: review,
    status: 201,
  };
  const calls = stubApi({
    "POST /api/v1/orgs/o1/ui/actions/fake-local/agents": () =>
      json(200, {
        hostReview: state.result,
        toast: { en: "Manual review", zh: "查看设备" },
        tone: "error",
        invalidate: ["status"],
      }),
    "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    "GET /api/v1/me": () => json(200, ME),
    [`GET ${base}`]: () => json(200, { device }),
    ...ownerRoutes(base),
    [`GET ${base}/host-decisions`]: () => json(200, { pending: state.pending }),
    [`POST ${base}/host-decisions`]: () =>
      json(
        state.status,
        state.status === 201 ? {} : { error: { code: "conflict", message: "conflict" } },
      ),
  });
  const r = renderPage(
    <ComponentHost
      c={{
        plugin: "fake-local",
        id: "agents",
        slot: "org.page",
        frame: "page",
        kind: "component",
        title: { en: "Tools", zh: "工具" },
        icon: "puzzle",
        compact: "kept",
      }}
      args={{ orgId: "o1", params: { view: "setup", deviceId: "e1" } }}
      hostProps={{}}
      render={Setup}
    />,
    { client },
  );
  const enter = async () => {
    await waitFor(() => expect(router.replace).toHaveBeenCalledTimes(1));
    const url = router.replace.mock.calls[0]?.[0];
    expect(url).toMatch(/^\/devices\/e1\?/);
    expect(url).not.toContain(review.intentId);
    window.history.replaceState(null, "", url);
    r.rerender(
      pageElement(
        <StrictMode>
          <OwnerSections orgId="o1" device={device} />
        </StrictMode>,
        { client },
      ),
    );
  };
  const posts = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/host-decisions"));
  return { ...r, client, state, enter, posts };
}
const click = () => fireEvent.click(screen.getByRole("button", { name: "Start and detect" }));
it.each(["escape", "allow", "cancel", "conflict"])(
  "hands off the exact intent once, then handles %s",
  async (mode) => {
    const page = run();
    click();
    await page.enter();
    expect(received).toHaveBeenCalledWith({ invalidate: ["status"] });
    expect(screen.queryByText("Manual review")).toBeNull();
    const dialog = await screen.findByRole("dialog");
    const user = userEvent.setup();
    const cancel = within(dialog).getByRole("button", { name: en.owner.cancel });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(dialog.textContent).toContain("Laptop");
    expect(dialog.textContent).toContain(en.owner.serviceRisk);
    expect(dialog.textContent).toContain(en.owner.serviceScope);
    await user.click(within(dialog).getByText(en.owner.serviceDetails));
    expect(dialog.textContent).toContain(review.digest);
    expect(dialog.textContent).toContain(review.service);
    expect(page.posts()).toHaveLength(0);
    if (mode === "escape") await user.keyboard("{Escape}");
    else if (mode === "cancel") await user.click(cancel);
    else {
      if (mode === "conflict") page.state.status = 409;
      await user.click(within(dialog).getByRole("button", { name: en.owner.allow }));
      await waitFor(() => expect(page.posts()).toHaveLength(1));
      expect(bodyOf(page.posts()[0])).toEqual({ intentId: "exact", allow: true });
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    if (mode === "conflict") expect(router.replace).toHaveBeenCalledTimes(1);
    else expect(router.replace).toHaveBeenLastCalledWith(setup);
    if (mode === "escape" || mode === "cancel") expect(page.posts()).toHaveLength(0);
    page.unmount();
    renderPage(<OwnerSections orgId="o1" device={device} />, { client: page.client });
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);
it.each(["replaced", "expired", "digest", "owner"])(
  "does not trust a cached request after %s",
  async (mode) => {
    const page = run();
    page.client.setQueryData(machineQuery("o1", "e1").queryKey, machine);
    page.client.setQueryData(hostDecisionsQuery("o1", "e1", machine).queryKey, {
      pending: page.state.pending,
    });
    click();
    page.state.pending = page.state.pending.map((row) => ({
      ...row,
      intentId: mode === "replaced" ? "new" : row.intentId,
      digest: mode === "digest" ? "changed" : row.digest,
      expiresAt: mode === "expired" ? 1 : row.expiresAt,
    }));
    if (mode === "owner")
      page.client.setQueryData(meQuery().queryKey, {
        ...ME,
        account: { ...ME.account, id: "other" },
      });
    if (mode === "owner") {
      await waitFor(() => expect(received).toHaveBeenCalled());
      expect(router.replace).not.toHaveBeenCalled();
      return;
    }
    await page.enter();
    await waitFor(() => expect(page.client.isFetching()).toBe(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(page.posts()).toHaveLength(0);
  },
);
it.each(["untrusted", "different-device", "unmounted", "navigated"])(
  "preserves the manual path for %s",
  async (mode) => {
    const page = run();
    browser.trusted = mode !== "untrusted";
    if (mode === "different-device") page.state.result = { ...review, deviceId: "wrong" };
    click();
    if (mode === "unmounted") page.unmount();
    if (mode === "navigated") window.history.replaceState(null, "", "/devices");
    await waitFor(() => expect(received).toHaveBeenCalled());
    expect(router.replace).not.toHaveBeenCalled();
    expect(received.mock.calls[0]?.[0]).not.toHaveProperty("hostReview");
  },
);

it.each(["cancel", "back", "approve", "rewritten"])(
  "returns after the touch dialog's entry is popped by %s",
  async (mode) => {
    vi.stubGlobal("matchMedia", (q: string) => ({
      media: q,
      matches: q.includes("pointer: coarse") || q.startsWith("not all and (min-width: 600px)"),
      addEventListener() {},
      removeEventListener() {},
    }));
    const page = run();
    click();
    await page.enter();
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(window.history.state?.cbOverlay).toBeTruthy());
    let duringPop = false;
    if (mode === "rewritten") {
      window.history.replaceState({ router: true }, "");
      router.replace.mockImplementationOnce(() => {
        duringPop = window.history.state?.router === true;
      });
    }
    if (mode === "back") act(() => window.history.back());
    else
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: mode === "approve" ? en.owner.allow : en.owner.cancel,
        }),
      );
    await waitFor(() => expect(router.replace).toHaveBeenLastCalledWith(setup));
    expect(window.history.state?.cbOverlay).toBeFalsy();
    expect(duringPop).toBe(false);
    expect(page.posts()).toHaveLength(mode === "approve" ? 1 : 0);
  },
);

it.each([
  "changed owner",
  "changed device",
  "stale enrollment",
  "replaced device",
  "rapid approval",
])("rechecks setup identity and prevents duplicate writes for %s", async (mode) => {
  const page = run();
  click();
  await page.enter();
  const dialog = await screen.findByRole("dialog");
  const button = within(dialog).getByRole("button", { name: en.owner.allow });
  act(() => {
    if (mode === "changed owner")
      page.client.setQueryData(meQuery().queryKey, {
        ...ME,
        account: { ...ME.account, id: "other" },
      });
    if (mode === "stale enrollment")
      page.client.setQueryData(machineQuery("o1", "e1").queryKey, {
        ...machine,
        ceiling: { ...machine.ceiling, revision: 2 },
      });
    if (mode === "changed device")
      page.client.setQueryData(deviceQuery("o1", "e1").queryKey, {
        device: { ...device, machine: { id: "m2" } },
      });
    if (mode === "replaced device") window.history.replaceState(null, "", "/devices/another");
    button.click();
    button.click();
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(page.posts()).toHaveLength(mode === "rapid approval" ? 1 : 0);
});

it.each(["sign-in", "machine", "unavailable", "provider"])(
  "withdraws the setup dialog without another click on a change to %s",
  async (mode) => {
    const page = run();
    click();
    await page.enter();
    await screen.findByRole("dialog");
    act(() => {
      if (mode === "sign-in")
        page.client.setQueryData(meQuery().queryKey, {
          ...ME,
          account: { ...ME.account, id: "other" },
        });
      else
        page.client.setQueryData(deviceQuery("o1", "e1").queryKey, {
          device: {
            ...device,
            ...(mode === "machine" && { machine: { id: "m2" } }),
            ...(mode === "unavailable" && { available: false }),
            ...(mode === "provider" && { provider: null }),
          },
        });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(page.posts()).toHaveLength(0);
    expect(router.replace).toHaveBeenCalledTimes(1);
  },
);

it("returns immediately when a stale overlay marker has no actual entry", async () => {
  const page = run();
  click();
  await page.enter();
  const dialog = await screen.findByRole("dialog");
  window.history.replaceState({ cbOverlay: "stale" }, "");
  fireEvent.click(within(dialog).getByRole("button", { name: en.owner.cancel }));
  expect(router.replace).toHaveBeenLastCalledWith(setup);
});

it.each(["popstate", "pagehide"])(
  "forgets a pending handoff on %s while the device is still loading",
  async (event) => {
    const page = run();
    click();
    await waitFor(() => expect(router.replace).toHaveBeenCalledTimes(1));
    const url = router.replace.mock.calls[0]?.[0];
    window.history.replaceState(null, "", url);
    page.rerender(pageElement(<p>Loading device</p>, { client: page.client }));
    if (event === "popstate") {
      window.history.pushState(null, "", "/devices");
      window.history.replaceState(null, "", url);
    }
    act(() => {
      window.dispatchEvent(new Event(event));
    });
    await page.enter();
    await screen.findAllByRole("button", { name: en.owner.allow });
    await waitFor(() => expect(page.client.isFetching()).toBe(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(page.posts()).toHaveLength(0);
  },
);
