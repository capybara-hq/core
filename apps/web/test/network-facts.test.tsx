import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { NetworkFacts } from "../src/components/conversation/NetworkFacts";
import { json, stubApi } from "./support/api";
import { ME, renderPage } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const ORG = "/api/v1/orgs/o1";
const N = en.networkAsk;
const MEMBER = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};
const deviceRoute = {
  [`GET ${ORG}/conversations/c1/device`]: () =>
    json(200, {
      device: { id: "d1", available: true, provider: { declarations: { owner: false } } },
    }),
};
const settings = (platformOff: boolean) => ({
  settings: { toolSearch: "on" },
  deployment: {
    deviceNetwork: {
      mode: platformOff ? "allowlist" : "open",
      hosts: [],
      sources: { mode: "default", hosts: "default" },
      locked: { mode: false, hosts: false },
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
  it("shows blocked hosts to a member without a filing action", async () => {
    const calls = stubApi({
      ...deviceRoute,
      [`GET ${ORG}/settings`]: () => json(200, settings(false)),
    });
    const { container } = renderFacts();
    await vi.waitFor(() => expect(container.textContent).toContain("files.slack.com"));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("an org admin gets a link to the org settings without host parameters", async () => {
    stubApi({ ...deviceRoute, [`GET ${ORG}/settings`]: () => json(200, settings(false)) });
    renderFacts(ME);
    const link = await screen.findByRole("link", { name: N.openSettings });
    expect(link.getAttribute("href")).toBe("/settings/sandbox");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("with the platform's sandbox network off, only a super admin can turn it on: no request", async () => {
    stubApi({ ...deviceRoute, [`GET ${ORG}/settings`]: () => json(200, settings(true)) });
    renderFacts();
    expect(await screen.findByText(N.platformOff)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

it("does not offer a policy action when a provider is unavailable", async () => {
  const calls = stubApi({
    [`GET ${ORG}/conversations/c1/device`]: () =>
      json(200, {
        device: { id: "d", available: false, provider: { declarations: { owner: false } } },
      }),
  });
  const { container } = renderFacts(ME);
  await vi.waitFor(() => expect(container.textContent).toContain("10.0.0.2"));
  expect(screen.queryByRole("link")).toBeNull();
  expect(calls.some((c) => c.url.endsWith(`${ORG}/settings`))).toBe(false);
});
describe("devices with an owner (device model simplification §6.8)", () => {
  it("omits the org layer and settings read when the provider declares an owner", async () => {
    const calls = stubApi({
      [`GET ${ORG}/conversations/c1/device`]: () =>
        json(200, {
          device: {
            id: "d1",
            name: "MacBook",
            available: true,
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
    expect(screen.queryByRole("button")).toBeNull();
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
              available: true,
              dialIn,
              provider: { declarations: { owner: false } },
            },
          }),
        [`GET ${ORG}/settings`]: () => json(200, settings(false)),
      });
      const { container } = renderFacts();
      await vi.waitFor(() => expect(container.textContent).toContain("files.slack.com"));
      expect(screen.queryByRole("button")).toBeNull();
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
    expect(screen.queryByRole("button")).toBeNull();
  });
});
