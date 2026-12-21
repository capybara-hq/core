import { expect, it, vi } from "vitest";
import {
  type ServiceTransport,
  serviceRelay,
} from "../../src/extensions/isolated/agent-services.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";

function fixture() {
  const generation = "allocation";
  const incarnation = "opening";
  const bound = {
    generation,
    provider: "device-docker",
    parentDeadline: performance.now() + 30000,
    signal: new AbortController().signal,
  } as BoundDeviceCall;
  let current = incarnation;
  let lost = false;
  const closeRelay = vi.fn(async (id: string) => ({ id, incarnation, generation, closed: true }));
  const vm: ServiceTransport = {
    get incarnation() {
      return current;
    },
    closeRelay,
    async renew() {},
    async check() {
      if (lost) throw new Error("device hold lost");
    },
    async agent(verb, fields, ids) {
      const identity = { id: ids?.[0], incarnation, generation };
      if (verb === "service.open") return { ...identity, ready: true };
      if (verb !== "service.poll") throw new Error("unexpected verb");
      if (fields.incarnation !== incarnation) throw new Error("wrong incarnation");
      onPoll();
      return { ...identity, seq: 0, chunk: { bytes: "QQ==", end: true } };
    },
  };
  let onPoll = () => {};
  return {
    open: () =>
      serviceRelay((s) => Buffer.from(String(s), "base64"), vm, bound, "demo.echo", 10000),
    rotate: () => {
      onPoll = () => {
        current = "successor";
      };
    },
    revoke: () => {
      onPoll = () => {
        lost = true;
      };
    },
    closeRelay,
  };
}

it.each(["rotate", "revoke"] as const)(
  "discards a poll crossing a Docker authority change: %s",
  async (change) => {
    const f = fixture();
    const stream = await f.open();
    f[change]();
    try {
      await expect(stream.messages[Symbol.asyncIterator]().next()).rejects.toThrow();
      await stream.closed;
      expect(f.closeRelay).toHaveBeenCalledOnce();
    } finally {
      stream.close();
    }
  },
);
