import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientKill, openUiStream, type UiRefresh } from "../src/lib/ui";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  private listeners = new Map<string, Set<(e: Event) => void>>();

  constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  emit(type: string, data?: unknown) {
    const ev =
      data === undefined
        ? new Event(type)
        : new MessageEvent(type, { data: typeof data === "string" ? data : JSON.stringify(data) });
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const activeClosers: (() => void)[] = [];

function subscribe(orgId: string | null, handlers: Parameters<typeof openUiStream>[1]): () => void {
  const close = openUiStream(orgId, handlers);
  activeClosers.push(close);
  return close;
}

describe("openUiStream (shared ref-counted stream)", () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  afterEach(() => {
    while (activeClosers.length > 0) activeClosers.pop()?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("delivers event: client-kill frames to the kill handlers, never to the refresh handlers", () => {
    const kills: ClientKill[] = [];
    const refreshes: UiRefresh[] = [];
    subscribe("org-1", { onUi: (r) => refreshes.push(r), onClientKill: (k) => kills.push(k) });
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frame = { plugin: "p", sha512: "f".repeat(128), generation: 2, builds: ["a".repeat(64)] };
    es.emit("client-kill", frame);
    es.emit("client-kill", { ...frame, builds: [1] });
    es.emit("client-kill", "not json");
    expect(kills).toEqual([frame]);
    expect(refreshes).toEqual([]);
  });

  it("shares one EventSource across subscribers of the same org and closes when the last unsubscribes", () => {
    const a: UiRefresh[] = [];
    const b: UiRefresh[] = [];
    const closeA = subscribe("org-1", { onUi: (r) => a.push(r) });
    const closeB = subscribe("org-1", { onUi: (r) => b.push(r) });

    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    expect(es.url).toBe("/api/v1/orgs/org-1/ui/stream");

    es.emit("ui", { plugin: "collab", contribution: "board", queries: true });
    expect(a).toEqual([{ plugin: "collab", contribution: "board", queries: true }]);
    expect(b).toEqual([{ plugin: "collab", contribution: "board", queries: true }]);

    // Unsubscribing the first keeps the shared EventSource open for the second.
    closeA();
    expect(es.closed).toBe(false);
    es.emit("ui", { plugin: "collab", contribution: "list" });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);

    // Unsubscribing the last closes the EventSource; a later subscriber opens a fresh one.
    closeB();
    expect(es.closed).toBe(true);

    const c: UiRefresh[] = [];
    subscribe("org-1", { onUi: (r) => c.push(r) });
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]?.closed).toBe(false);
  });

  it("keeps different orgs and the platform stream separate", () => {
    subscribe("org-1", { onUi: vi.fn() });
    subscribe("org-2", { onUi: vi.fn() });
    subscribe(null, { onUi: vi.fn() });

    expect(FakeEventSource.instances.map((s) => s.url)).toEqual([
      "/api/v1/orgs/org-1/ui/stream",
      "/api/v1/orgs/org-2/ui/stream",
      "/api/v1/admin/ui/stream",
    ]);
  });

  it("delivers onOpen on first open, onOpen via microtask for late joiners, and onReconnect to all", async () => {
    const onOpenA = vi.fn();
    const onReconnectA = vi.fn();
    subscribe("org-1", { onUi: vi.fn(), onOpen: onOpenA, onReconnect: onReconnectA });

    const es = FakeEventSource.instances[0] as FakeEventSource;
    es.emit("open");
    expect(onOpenA).toHaveBeenCalledTimes(1);
    expect(onReconnectA).not.toHaveBeenCalled();

    const onOpenB = vi.fn();
    const onReconnectB = vi.fn();
    subscribe("org-1", { onUi: vi.fn(), onOpen: onOpenB, onReconnect: onReconnectB });
    expect(onOpenB).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onOpenB).toHaveBeenCalledTimes(1);
    expect(onReconnectB).not.toHaveBeenCalled();

    // Reconnect notifies every active subscriber.
    es.emit("open");
    expect(onReconnectA).toHaveBeenCalledTimes(1);
    expect(onReconnectB).toHaveBeenCalledTimes(1);
    expect(onOpenA).toHaveBeenCalledTimes(1);
    expect(onOpenB).toHaveBeenCalledTimes(1);
  });

  it("does not fire late-joiner onOpen if unsubscribed before the microtask runs", async () => {
    subscribe("org-1", { onUi: vi.fn() });
    (FakeEventSource.instances[0] as FakeEventSource).emit("open");

    const onOpenB = vi.fn();
    const closeB = subscribe("org-1", { onUi: vi.fn(), onOpen: onOpenB });
    closeB();
    await Promise.resolve();
    expect(onOpenB).not.toHaveBeenCalled();
  });

  it.each(["org-1", null])(
    "pauses superseded stream %s until visible, keeping its subscribers",
    (orgId) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      const onReconnect = vi.fn();
      const onError = vi.fn();
      subscribe(orgId, { onUi: vi.fn(), onReconnect, onError });
      const first = FakeEventSource.instances[0] as FakeEventSource;
      first.emit("open");
      first.emit("closed", { reason: "superseded" });
      first.emit("error");

      expect(first.closed).toBe(true);
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();

      const onUi = vi.fn();
      const off = subscribe(orgId, { onUi });
      expect(FakeEventSource.instances).toHaveLength(1);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(FakeEventSource.instances).toHaveLength(2);
      const resumed = FakeEventSource.instances[1] as FakeEventSource;
      resumed.emit("open");
      resumed.emit("ui", { plugin: "collab", contribution: "board" });
      expect(onReconnect).toHaveBeenCalledOnce();
      expect(onUi).toHaveBeenCalledOnce();
      off();
      visibility.mockRestore();
    },
  );

  it("removes the foreground listener when a paused stream loses its last subscriber", () => {
    const close = subscribe("org-1", { onUi: vi.fn() });
    FakeEventSource.instances[0]?.emit("closed", { reason: "superseded" });
    close();
    window.dispatchEvent(new Event("pageshow"));
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("fans out terminal server error frames to all subscribers and removes the closed stream", () => {
    const onErrorA = vi.fn();
    const onErrorB = vi.fn();
    subscribe("org-1", { onUi: vi.fn(), onError: onErrorA });
    subscribe("org-1", { onUi: vi.fn(), onError: onErrorB });

    const es = FakeEventSource.instances[0] as FakeEventSource;
    es.emit("error", { code: "auth.session_revoked" });

    expect(es.closed).toBe(true);
    expect(onErrorA).toHaveBeenCalledWith({ code: "auth.session_revoked" });
    expect(onErrorB).toHaveBeenCalledWith({ code: "auth.session_revoked" });

    // A subsequent subscriber opens a new EventSource rather than reusing the dead one.
    subscribe("org-1", { onUi: vi.fn() });
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("shares bounded retries through brief opens, then re-arms on return", () => {
    vi.useFakeTimers();
    const onInterrupted = vi.fn();
    const onReconnect = vi.fn();
    const onError = vi.fn();
    const onUi = vi.fn();
    subscribe("org", { onInterrupted, onReconnect, onUi });
    subscribe("org", { onError, onUi });
    const sources = FakeEventSource.instances;
    const first = sources[0] as FakeEventSource;
    first.readyState = 0;
    first.emit("error");
    vi.advanceTimersByTime(5000);
    expect(sources).toHaveLength(1);
    expect(onInterrupted).not.toHaveBeenCalled();
    first.close();
    first.emit("error");
    expect(onInterrupted).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    const joined = vi.fn();
    subscribe("org", { onInterrupted: joined });
    expect(joined).toHaveBeenCalledOnce();
    for (const [i, delay] of [1000, 2000, 4000].entries()) {
      vi.advanceTimersByTime(delay - 1);
      expect(sources).toHaveLength(i + 1);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(i + 2);
      const replacement = sources.at(-1) as FakeEventSource;
      replacement.emit("open");
      expect(onReconnect).toHaveBeenCalledTimes(i + 1);
      replacement.close();
      replacement.emit("error");
    }
    vi.advanceTimersByTime(60000);
    expect(sources).toHaveLength(4);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sources).toHaveLength(5);
    first.emit("ui", { plugin: "p", contribution: "a" });
    first.emit("error", "invalid");
    sources.at(-1)?.emit("ui", { plugin: "p", contribution: "a" });
    expect(onUi).toHaveBeenCalledOnce();
    sources.at(-1)?.close();
    sources.at(-1)?.emit("error");
    vi.advanceTimersByTime(1000);
    expect(sources).toHaveLength(6);
  });

  it("renews the budget after a stable connection even if native retry fails", () => {
    vi.useFakeTimers();
    subscribe("org", { onInterrupted: vi.fn() });
    const sources = FakeEventSource.instances;
    sources[0]?.close();
    sources[0]?.emit("error");
    vi.advanceTimersByTime(1000);
    const recovered = sources[1] as FakeEventSource;
    recovered.emit("open");
    vi.advanceTimersByTime(30000);
    recovered.readyState = 0;
    recovered.emit("error");
    recovered.close();
    recovered.emit("error");
    vi.advanceTimersByTime(1000);
    expect(sources).toHaveLength(3);
  });

  it("waits while offline or hidden and cancels pending retries on release", () => {
    vi.useFakeTimers();
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const close = subscribe(null, { onInterrupted: vi.fn() });
    const sources = FakeEventSource.instances;
    sources[0]?.close();
    sources[0]?.emit("error");
    visible.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(10000);
    visible.mockReturnValue("hidden");
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(10000);
    expect(sources).toHaveLength(1);
    visible.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sources).toHaveLength(2);
    sources[1]?.close();
    sources[1]?.emit("error");
    close();
    window.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(10000);
    expect(sources).toHaveLength(2);
  });

  it.each(["invalid", { code: "auth.session_revoked" }])(
    "never retries explicit errors %j",
    (frame) => {
      vi.useFakeTimers();
      const onError = vi.fn();
      subscribe(null, { onInterrupted: vi.fn(), onError });
      const es = FakeEventSource.instances[0];
      es?.close();
      es?.emit("error", frame);
      window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(10000);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  it("fans out transport CLOSED errors and ignores CONNECTING errors", () => {
    const onErrorA = vi.fn();
    const onErrorB = vi.fn();
    subscribe("org-1", { onUi: vi.fn(), onError: onErrorA });
    subscribe("org-1", { onUi: vi.fn(), onError: onErrorB });

    const es = FakeEventSource.instances[0] as FakeEventSource;
    es.readyState = 0;
    es.emit("error");
    expect(onErrorA).not.toHaveBeenCalled();
    expect(onErrorB).not.toHaveBeenCalled();
    expect(es.closed).toBe(false);

    es.readyState = 2;
    es.emit("error");
    expect(es.closed).toBe(true);
    expect(onErrorA).toHaveBeenCalledWith({});
    expect(onErrorB).toHaveBeenCalledWith({});
  });
});
