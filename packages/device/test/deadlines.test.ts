import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DeliveryProofs, forwarded, installDeadline, remaining } from "../src/deadlines.js";

afterEach(() => {
  vi.useRealTimers();
});
const ping = (id: string) => Buffer.from("cp9:" + createHash("sha256").update(id).digest("hex"));
it("keeps a single-use delivery sample on its own socket, debits transit and the local queue", () => {
  vi.useFakeTimers();
  const socket = new DeliveryProofs();
  socket.ping(ping("id"));
  expect(() => new DeliveryProofs().consume("id", 5000)).toThrow();
  vi.advanceTimersByTime(5000);
  const timing = socket.consume("id", 5000);
  expect(() => socket.consume("id", 5000)).toThrow();
  const grant = installDeadline(
    { expiresAt: Date.now() + 20000, lineageId: "g", revision: 1, remainingMs: 6000 },
    timing,
  );
  vi.advanceTimersByTime(400);
  expect(forwarded(grant).remainingMs).toBe(600);
  vi.advanceTimersByTime(600);
  expect(() => remaining(grant)).toThrow();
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
  const timing = socket.consume("ok", 5000);
  const deadline = {
    expiresAt: Date.now() + 10000,
    lineageId: "g",
    revision: 1,
    remainingMs: 6000,
  };
  expect(() => installDeadline(deadline)).toThrow();
  expect(() => installDeadline({ ...deadline, remainingMs: 5000 }, timing)).toThrow();
  const grant = installDeadline(deadline, timing);
  vi.setSystemTime(Date.now() - 10000);
  expect(() => remaining(grant)).toThrow();
});
