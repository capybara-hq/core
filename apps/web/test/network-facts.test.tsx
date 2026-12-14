import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { NetworkFacts } from "../src/components/conversation/NetworkFacts";
import { bodyOf, json, stubApi } from "./support/api";
import { ME, renderPage } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const ORG = "/api/v1/orgs/o1";
const N = en.networkAsk;
const MEMBER = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};
// `off` is the platform's kill switch (`sandbox.limits.egress: none`, egress ceiling spec §D4);
// otherwise the org's own list is what blocks the command.
const settings = (platformOff: boolean) => ({
  settings: { toolSearch: "on" },
  deployment: {
    outsideSandbox: { permission: "allowed", source: "default" },
    deviceNetwork: {
      default: "open",
      ceiling: "open",
      sources: { default: "default", ceiling: "default" },
      allowHosts: [],
      orgHosts: "extend",
      off: platformOff,
    },
  },
  effectiveNetwork: { mode: platformOff ? "allowlist" : "open", hosts: [] },
});
const facts = [
  { host: "files.slack.com", layer: "org" as const },
  { host: "10.0.0.2", layer: "address" as const },
];
const renderFacts = (me = MEMBER) =>
  renderPage(<NetworkFacts orgId="o1" conversationId="c1" hosts={facts} />, { me });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("org-layer network facts (network ask spec §5.3)", () => {
  it("a member asks the admins with a note: the request carries the conversation and agent", async () => {
    const calls = stubApi({
      [`GET ${ORG}/settings`]: () => json(200, settings(false)),
      [`GET ${ORG}/conversations/c1`]: () =>
        json(200, { conversation: { id: "c1", agentId: "ag1" } }),
      [`POST ${ORG}/catalog-requests/network`]: () =>
        json(201, { request: { id: "r1", kind: "network_allowlist" } }),
    });
    renderFacts();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: N.ask }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("files.slack.com");
    await user.type(
      within(dialog).getByRole("textbox", { name: new RegExp(`^${N.note}`) }),
      "for the export",
    );
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.endsWith("/conversations/c1"))).toBe(true),
    );
    await user.click(within(dialog).getByRole("button", { name: N.send }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      hosts: ["files.slack.com"],
      conversationId: "c1",
      agentId: "ag1",
      note: "for the export",
    });
    expect(await screen.findByText(N.sent)).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a refused request shows the kernel's reason and keeps the dialog open", async () => {
    stubApi({
      [`GET ${ORG}/settings`]: () => json(200, settings(false)),
      [`GET ${ORG}/conversations/c1`]: () =>
        json(200, { conversation: { id: "c1", agentId: "ag1" } }),
      [`POST ${ORG}/catalog-requests/network`]: () =>
        json(409, {
          error: {
            code: "catalog.request_invalid",
            message: "This organization's sandbox network already allows these hosts",
          },
        }),
    });
    renderFacts();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: N.ask }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: N.send }));
    expect(await within(dialog).findByText(N.refused)).toBeTruthy();
    expect(within(dialog).getByText(/already allows these hosts/)).toBeTruthy();
  });

  it("an org admin gets a link to the org settings with the host prefilled", async () => {
    stubApi({ [`GET ${ORG}/settings`]: () => json(200, settings(false)) });
    renderFacts(ME);
    const link = await screen.findByRole("link", { name: N.openSettings });
    expect(link.getAttribute("href")).toBe("/settings/sandbox?allowHost=files.slack.com");
    expect(screen.queryByRole("button", { name: N.ask })).toBeNull();
  });

  it("with the platform's sandbox network off, only a super admin can turn it on: no request", async () => {
    stubApi({ [`GET ${ORG}/settings`]: () => json(200, settings(true)) });
    renderFacts();
    expect(await screen.findByText(N.platformOff)).toBeTruthy();
    expect(screen.queryByRole("button", { name: N.ask })).toBeNull();
  });
});

describe("devices with an owner (device model simplification §6.8)", () => {
  it("omits the org layer and settings read when the provider declares an owner", async () => {
    const calls = stubApi({
      [`GET ${ORG}/conversations/c1/device`]: () =>
        json(200, {
          device: {
            id: "d1",
            name: "MacBook",
            dialIn: true,
            provider: { declarations: { owner: true } },
          },
        }),
      [`GET ${ORG}/settings`]: () => json(200, settings(false)),
    });
    const { container } = renderFacts();
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.endsWith("/conversations/c1/device"))).toBe(true),
    );
    // the address fact stays; the org host, its request and its settings link are gone
    await vi.waitFor(() => expect(container.textContent).toContain("10.0.0.2"));
    expect(container.textContent).not.toContain("files.slack.com");
    expect(screen.queryByRole("button", { name: N.ask })).toBeNull();
    expect(screen.queryByRole("link", { name: N.openSettings })).toBeNull();
    expect(calls.some((c) => c.url.endsWith(`${ORG}/settings`))).toBe(false);
  });

  it.each([false, true])(
    "the org layer remains when the provider declares no owner (dial-in %s)",
    async (dialIn) => {
      stubApi({
        [`GET ${ORG}/conversations/c1/device`]: () =>
          json(200, {
            device: {
              id: "d1",
              name: "Build box",
              dialIn,
              provider: { declarations: { owner: false } },
            },
          }),
        [`GET ${ORG}/settings`]: () => json(200, settings(false)),
      });
      const { container } = renderFacts();
      expect(await screen.findByRole("button", { name: N.ask })).toBeTruthy();
      expect(container.textContent).toContain("files.slack.com");
      expect(container.textContent).toContain("10.0.0.2");
    },
  );

  it("while the device read is pending it shows a loading line, never either form", async () => {
    stubApi({
      [`GET ${ORG}/conversations/c1/device`]: () => new Promise<Response>(() => {}),
      [`GET ${ORG}/settings`]: () => json(200, settings(false)),
    });
    const { container } = renderFacts();
    expect(await screen.findByRole("status", { name: en.common.loading })).toBeTruthy();
    expect(container.textContent).not.toContain("files.slack.com");
    expect(container.textContent).not.toContain("10.0.0.2");
    expect(screen.queryByRole("button", { name: N.ask })).toBeNull();
  });
});
