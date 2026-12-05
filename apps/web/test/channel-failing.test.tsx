import { CardGrid, DesignProvider } from "@capybara-hq/design";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import en from "../messages/en.json";
import { ChannelCard } from "../src/components/ChannelCard";
import { type ChannelConnection, channelFailing } from "../src/lib/channels";

afterEach(cleanup);

const T = "2026-12-01T08:00:00.000Z";
const channel = (over: Partial<ChannelConnection>): ChannelConnection => ({
  id: "c1",
  orgId: "o1",
  plugin: "slack",
  name: "Support bot",
  agentId: "ag1",
  unboundPolicy: "bind",
  status: "active",
  inboundMode: "long_connection",
  processDisplay: null,
  webhookSupported: false,
  webhookUrl: null,
  lastError: null,
  botUserId: null,
  tenantId: null,
  config: {},
  secrets: [],
  createdBy: "a1",
  createdAt: T,
  updatedAt: T,
  hasError: (over.lastError ?? null) !== null,
  ...over,
});

const draw = (c: ChannelConnection) =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <DesignProvider locale="en">
        <CardGrid label="Channels">
          <ChannelCard channel={c} />
        </CardGrid>
      </DesignProvider>
    </NextIntlClientProvider>,
  );

describe("a failing channel connection (the kernel never writes the status error)", () => {
  it("failing = a last error on a connection not switched off", () => {
    expect(channelFailing(channel({ lastError: "invalid_auth" }))).toBe(true);
    expect(channelFailing(channel({ lastError: null }))).toBe(false);
    expect(channelFailing(channel({ status: "disabled", lastError: "invalid_auth" }))).toBe(false);
  });

  it("the card of an active connection with a last error reads failing, the error as its text", () => {
    draw(channel({ lastError: "invalid_auth" }));
    expect(screen.getByText(en.channels.status.error)).toBeTruthy();
    expect(screen.getByText("invalid_auth")).toBeTruthy();
    expect(screen.queryByText(en.channels.status.active)).toBeNull();
  });

  it("another person's failing connection, seen by a member, reads failing without the error text", () => {
    draw(
      channel({ lastError: null, hasError: true, pluginDisplayName: { en: "Slack", zh: "Slack" } }),
    );
    expect(screen.getByText(en.channels.status.error)).toBeTruthy();
    expect(screen.queryByText("invalid_auth")).toBeNull();
  });

  it("a switched-off connection reads off even with a last error; a healthy one running", () => {
    draw(channel({ status: "disabled", lastError: "invalid_auth" }));
    expect(screen.getByText(en.channels.status.disabled)).toBeTruthy();
    expect(screen.queryByText(en.channels.status.error)).toBeNull();
    cleanup();
    draw(channel({}));
    expect(screen.getByText(en.channels.status.active)).toBeTruthy();
  });
});
