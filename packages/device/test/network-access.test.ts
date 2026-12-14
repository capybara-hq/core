import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceNetworkAccess } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { NetworkAccessQueue } from "../src/services/network-access.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  roots.push(dir);
  let epoch = "enrolled";
  const warn = vi.fn();
  const make = () => new NetworkAccessQueue(dir, () => epoch, warn, 2);
  const identity = {
    epoch,
    service: "browser.browser",
    revision: 42,
    scopeId: randomUUID(),
    hostIndex: 1,
  };
  const sent: ServiceNetworkAccess[] = [];
  const sink = (body: ServiceNetworkAccess) => {
    sent.push(body);
    return true;
  };
  return {
    make,
    dir,
    identity,
    sent,
    sink,
    warn,
    unlink: () => {
      epoch = "new";
    },
  };
}
it("durably reserves before dial, never replays a reservation and fails closed at capacity", () => {
  const { make, dir, identity, sink, sent, warn } = fixture();
  const q = make();
  const a = q.reserve(identity);
  expect(readdirSync(dir)).toHaveLength(1);
  const b = q.reserve(identity);
  expect(() => q.reserve(identity)).toThrow();
  a.cancel();
  q.reserve(identity);
  b.connected();
  expect(sent).toEqual([]);
  const next = make();
  next.attach(sink);
  vi.advanceTimersByTime(500);
  expect(warn).toHaveBeenCalled();
  expect(sent).toEqual([
    { ...identity, type: "service.network.access", operationId: expect.any(String) },
  ]);
  expect(() => next.reserve(identity)).toThrow();
  const file = readdirSync(dir).find((f) => f.includes(sent[0]?.operationId ?? "missing"));
  expect(file).toBeDefined();
  expect(JSON.parse(readFileSync(join(dir, file ?? ""), "utf8")).body).toEqual(sent[0]);
});
it("retries unchanged after reconnect and accepts only exact current-socket receipts", () => {
  const { make, identity, sink, sent } = fixture();
  const q = make();
  q.attach(sink);
  q.reserve(identity).connected();
  vi.advanceTimersByTime(500);
  expect(sent).toHaveLength(1);
  const body = sent[0];
  if (!body) throw Error();
  const ack = { ...body, type: "service.network.access.ack" as const };
  const replacement = (event: ServiceNetworkAccess) => sink(event);
  q.attach(replacement);
  q.detach(sink);
  q.ack(sink, ack);
  q.ack(replacement, { ...ack, hostIndex: 0 });
  vi.advanceTimersByTime(500);
  expect(sent).toEqual([body, body]);
  q.ack(replacement, ack);
  q.ack(replacement, ack);
  vi.advanceTimersByTime(30000);
  make().attach(sink);
  vi.advanceTimersByTime(500);
  expect(sent).toEqual([body, body]);
});
it("retains undelivered records visibly without retry after 24h or across enrollment", () => {
  const { make, identity, sink, sent, warn, unlink } = fixture();
  const q = make();
  q.reserve(identity).connected();
  unlink();
  q.attach(sink);
  vi.advanceTimersByTime(500);
  expect(sent).toEqual([]);
  q.detach(sink);
  vi.setSystemTime(Date.now() + 86400000);
  make().attach(sink);
  vi.advanceTimersByTime(500);
  expect(sent).toEqual([]);
  expect(warn).toHaveBeenCalled();
});

it("replays the same UUID from disk, independently expires retries and retains failed evidence", () => {
  const { make, identity, sink, sent, warn, dir } = fixture();
  const q = make();
  q.attach(sink);
  q.reserve(identity).connected();
  q.reserve(identity).connected();
  vi.advanceTimersByTime(250);
  expect(sent).toHaveLength(2);
  expect(sent[0]?.operationId).not.toBe(sent[1]?.operationId);
  q.detach(sink);
  const next = make();
  next.attach(sink);
  vi.advanceTimersByTime(250);
  expect(sent.slice(2)).toEqual(expect.arrayContaining(sent.slice(0, 2)));
  vi.setSystemTime(Date.now() + 86400000);
  vi.advanceTimersByTime(31000);
  expect(sent).toHaveLength(4);
  expect(warn).toHaveBeenCalled();
  expect(readdirSync(dir)).toHaveLength(2);
  expect(() => next.reserve(identity)).toThrow();
});
