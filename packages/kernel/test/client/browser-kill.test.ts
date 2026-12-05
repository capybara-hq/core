import { describe, expect, it } from "vitest";
import {
  BROWSER_FULL_ACCESS_KEY,
  browserKilledBy,
  clientKillFrame,
  clientKillJobId,
  isClientKillBusMessage,
} from "../../src/client/browser-kill.js";
import type { RevisionGrant } from "../../src/extensions/revision-grants.js";
import { isUiBusMessage } from "../../src/ui/registry.js";

/** The browser kill switch's pure parts (plan task 1.5b): what counts as a kill, the frame. */

const grant = (over: Partial<RevisionGrant> = {}): RevisionGrant =>
  ({
    revision: { plugin: "p", version: "1.0.0", sha512: "f".repeat(128) },
    generation: 1,
    keys: ["permissions.client", "permissions.kv", BROWSER_FULL_ACCESS_KEY],
    state: "approved",
    disabledKeys: [],
    retiredKeys: [],
    ...over,
  }) as RevisionGrant;

describe("browserKilledBy", () => {
  it("is a kill when browser full access stops serving: the key revoked or the whole grant", () => {
    const killed = grant({ state: "partially_revoked", disabledKeys: [BROWSER_FULL_ACCESS_KEY] });
    expect(browserKilledBy(grant(), killed)).toBe(true);
    expect(browserKilledBy(grant(), grant({ state: "revoked" }))).toBe(true);
  });

  it("is no kill when browser full access keeps serving, was never granted or was already gone", () => {
    const kvOnly = grant({ state: "partially_revoked", disabledKeys: ["permissions.kv"] });
    expect(browserKilledBy(grant(), kvOnly)).toBe(false);
    const server = grant({ keys: ["permissions.kv"] });
    expect(browserKilledBy(server, grant({ ...server, state: "revoked" }))).toBe(false);
    const gone = grant({ state: "partially_revoked", disabledKeys: [BROWSER_FULL_ACCESS_KEY] });
    expect(browserKilledBy(gone, grant({ state: "revoked" }))).toBe(false);
  });
});

describe("the kill message", () => {
  const message = {
    kind: "client-kill" as const,
    plugin: "p",
    sha512: "f".repeat(128),
    generation: 2,
    builds: ["a".repeat(64)],
  };

  it("is told apart from a refresh by its shape", () => {
    expect(isClientKillBusMessage(message)).toBe(true);
    expect(isUiBusMessage(message)).toBe(false);
    expect(isClientKillBusMessage({ ...message, builds: [1] })).toBe(false);
    expect(isClientKillBusMessage({ kind: "ui", plugin: "p", contribution: "c" })).toBe(false);
  });

  it("becomes the event: client-kill frame and a job id without colons", () => {
    expect(clientKillFrame(message)).toBe(
      `event: client-kill\ndata: ${JSON.stringify({
        plugin: "p",
        sha512: message.sha512,
        generation: 2,
        builds: message.builds,
      })}\n\n`,
    );
    const id = clientKillJobId({
      plugin: "p",
      version: "1.0.0",
      sha512: message.sha512,
      generation: 2,
    });
    expect(id).toBe(`client-kill-p-${"f".repeat(32)}-2`);
    expect(id).not.toContain(":");
  });
});
