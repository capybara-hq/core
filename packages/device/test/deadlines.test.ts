import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DeliveryProofs } from "../src/deadlines.js";

afterEach(() => {
  vi.useRealTimers();
});
const ping = (id: string) => Buffer.from("cp10:" + createHash("sha256").update(id).digest("hex"));
it("keeps a single-use delivery sample on its own socket for network leases", () => {
  vi.useFakeTimers();
  const socket = new DeliveryProofs();
  socket.ping(ping("id"));
  expect(() => new DeliveryProofs().consume("id", 5000)).toThrow();
  vi.advanceTimersByTime(5000);
  const timing = socket.consume("id", 5000);
  expect(() => socket.consume("id", 5000)).toThrow();
  expect(timing.transportBoundMs).toBe(5000);
});
it("rejects stale, mismatched and uncertain samples and refuses a clock rollback", () => {
  vi.useFakeTimers();
  const socket = new DeliveryProofs();
  socket.ping(ping("late"));
  vi.advanceTimersByTime(5001);
  expect(() => socket.consume("late", 5000)).toThrow();
  socket.ping(ping("bad"));
  expect(() => socket.consume("bad", 1)).toThrow();
  expect(() => socket.consume("bad", 5000)).toThrow();
  socket.ping(ping("ok"));
  vi.setSystemTime(Date.now() - 10000);
  expect(() => socket.consume("ok", 5000)).toThrow();
});
it("does not accept a protocol 9 proof", () => {
  const socket = new DeliveryProofs();
  socket.ping(Buffer.from(ping("old").toString().replace("cp10:", "cp9:")));
  expect(() => socket.consume("old", 5000)).toThrow();
});
