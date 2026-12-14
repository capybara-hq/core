import { describe, expect, it } from "vitest";
import { mergeServiceHosts, strongerLayer } from "../../src/tools/call-scope.js";

describe("refused-host layers of a device service's call", () => {
  it("strongerLayer keeps the more restrictive layer", () => {
    expect(strongerLayer("device", "address")).toBe("address");
    expect(strongerLayer("address", "device")).toBe("address");
    expect(strongerLayer("device", "org")).toBe("org");
    expect(strongerLayer("org", "address")).toBe("address");
    expect(strongerLayer("unknown", "device")).toBe("device");
    expect(strongerLayer("device", "unknown")).toBe("device");
  });

  it("mergeServiceHosts dedupes by host in first-seen order, never loosening a layer", () => {
    expect(
      mergeServiceHosts(
        [
          { host: "intranet.example.org", layer: "address" },
          { host: "example.org", layer: "device" },
        ],
        [
          { host: "Intranet.Example.org.", layer: "device" },
          { host: "cdn.example.org", layer: "device" },
          { host: "example.org", layer: "org" },
        ],
      ),
    ).toEqual([
      { host: "intranet.example.org", layer: "address" },
      { host: "example.org", layer: "org" },
      { host: "cdn.example.org", layer: "device" },
    ]);
  });
});

import type { ToolCallContext } from "@capybara-hq/plugin-sdk";
import {
  attachCallScope,
  endCall,
  liveCallIdentity,
  markCallLive,
} from "../../src/tools/call-scope.js";

it("binds a watcher to its original kernel identity, never a copy or later mutation", () => {
  const call = {
    orgId: "o",
    accountId: "a",
    ownerAccountId: "a",
    conversationId: "c",
  } as ToolCallContext;
  attachCallScope(
    call,
    { unattended: true, rootConversationId: "c", runId: "r", step: 1, agentVersion: 1 },
    { watch: true },
  );
  markCallLive(call);
  expect(liveCallIdentity(call)).toMatchObject({
    conversationId: "c",
    attended: false,
    watch: true,
  });
  expect(liveCallIdentity({ ...call })).toBeUndefined();
  Object.assign(call, { conversationId: "other" });
  expect(liveCallIdentity(call)).toBeUndefined();
  Object.assign(call, { conversationId: "c" });
  endCall(call);
  expect(liveCallIdentity(call)).toBeUndefined();
});
