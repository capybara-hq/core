// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReplyVisibility } from "../src/components/conversation/useReplyVisibility";

const owner = { accountId: "a", orgId: "o", conversationId: "c" };
const send = vi.fn(async (_seq: number) => {});
function View({
  scope = owner,
  seq = 1,
  enabled = true,
  mount = true,
  receipt = send,
}: {
  scope?: typeof owner;
  seq?: number;
  enabled?: boolean;
  mount?: boolean;
  receipt?: (seq: number) => Promise<void>;
}) {
  const ref = useReplyVisibility(enabled ? scope : undefined, seq, receipt);
  return mount ? (
    <div ref={ref}>
      <span>Reply</span>
    </div>
  ) : null;
}

let observers: Observer[];
class Observer {
  element!: Element;
  constructor(private readonly cb: IntersectionObserverCallback) {
    observers.push(this);
  }
  observe(el: Element) {
    this.element = el;
  }
  disconnect() {}
  emit(isIntersecting = true) {
    this.cb(
      [{ target: this.element, isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}
function latest() {
  return observers.at(-1) as Observer;
}
let frames: Map<number, FrameRequestCallback>;
let bottom: number;
let hit: Element | null;
let visible: boolean;
let focused: boolean;
let painted: boolean;
const initialPath = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/chat/c?x=1");
  observers = [];
  frames = new Map();
  bottom = 240;
  visible = true;
  focused = true;
  painted = true;
  hit = null;
  let n = 0;
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++n, cb);
    return n;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    visible ? "visible" : "hidden",
  );
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: (_x: number, y: number) => (y < 0 || y >= window.innerHeight ? null : hit),
  });
  Object.defineProperty(Element.prototype, "checkVisibility", {
    configurable: true,
    value: () => painted,
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(10, bottom - 3200, 280, 3200),
  );
});
afterEach(() => {
  cleanup();
  history.replaceState(null, "", initialPath);
  Reflect.deleteProperty(document, "elementFromPoint");
  Reflect.deleteProperty(Element.prototype, "checkVisibility");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  send.mockReset();
});
async function frame() {
  await Promise.resolve();
  const run = [...frames.values()];
  frames.clear();
  for (const cb of run) cb(1);
  await Promise.resolve();
}
async function show(observer = latest()) {
  hit = observer.element.firstElementChild;
  observer.emit();
  await frame();
}
function holdFailure() {
  let fail!: () => void;
  send.mockImplementationOnce(
    () =>
      new Promise<void>((_, reject) => {
        fail = () => reject(new Error("late failure"));
      }),
  );
  return () => fail();
}
function hold() {
  let done!: () => void;
  send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        done = resolve;
      }),
  );
  return () => done();
}
describe("visible reply receipts", () => {
  it("requires the bottom of a long answer in the foreground, even while intersection is unchanged", async () => {
    const { container } = render(<View seq={7} />);
    bottom = window.innerHeight + 10;
    await show();
    expect(send).not.toHaveBeenCalled();
    bottom = 300;
    container.dispatchEvent(new Event("scroll"));
    await frame();
    expect(send.mock.calls).toEqual([[7]]);
    await show();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("waits for a real hit through a clipped scrollport and for an open drawer to close", async () => {
    const { container } = render(<View />);
    const drawer = document.createElement("dialog");
    document.body.append(drawer);
    hit = drawer;
    latest().emit();
    await frame();
    expect(send).not.toHaveBeenCalled();
    container.setAttribute("inert", "");
    drawer.remove();
    hit = latest().element;
    await frame();
    expect(send).not.toHaveBeenCalled();
    container.removeAttribute("inert");
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
  });
  it("requires rendered content and a focused visible tab, and rechecks on return", async () => {
    render(<View />);
    visible = false;
    await show();
    visible = true;
    focused = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await frame();
    expect(send).not.toHaveBeenCalled();
    focused = true;
    painted = false;
    window.dispatchEvent(new Event("focus"));
    await frame();
    expect(send).not.toHaveBeenCalled();
    painted = true;
    window.dispatchEvent(new Event("pageshow"));
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
  });
  it("rejects a view on the old route even when its observer still reports an intersection", async () => {
    render(
      <>
        <View scope={{ ...owner, conversationId: "old" }} />
        <View seq={9} />
      </>,
    );
    await show(observers[0]);
    expect(send).not.toHaveBeenCalled();
    await show();
    expect(send.mock.calls).toEqual([[9]]);
  });
  it("requires explicit ownership, a valid sequence and a browser observer", async () => {
    const view = render(<View enabled={false} />);
    view.rerender(<View seq={0} />);
    view.rerender(<View seq={Number.MAX_SAFE_INTEGER + 1} />);
    expect(observers).toHaveLength(0);
    vi.stubGlobal("IntersectionObserver", undefined);
    view.rerender(<View seq={3} />);
    await frame();
    expect(send).not.toHaveBeenCalled();
  });
  it("does not reuse intersection evidence across a new sequence on the same element or a remount", async () => {
    const view = render(<View />);
    const old = latest();
    old.emit();
    view.rerender(<View seq={2} />);
    expect(latest().element).toBe(old.element);
    await show(old);
    expect(send).not.toHaveBeenCalled();
    const detached = latest();
    view.rerender(<View seq={2} mount={false} />);
    await show(detached);
    expect(send).not.toHaveBeenCalled();
    view.rerender(<View seq={2} />);
    await show();
    expect(send.mock.calls).toEqual([[2]]);
  });
  it("serializes visible responses and retains only the highest seen while a write is pending", async () => {
    const release = hold();
    const view = render(<View />);
    await show();
    for (const seq of [2, 3, 4]) {
      view.rerender(<View seq={seq} />);
      await show();
    }
    expect(send.mock.calls).toEqual([[1]]);
    release();
    await frame();
    expect(send.mock.calls).toEqual([[1], [4]]);
  });
  it.each(["accountId", "orgId", "conversationId"])(
    "discards queued receipts on %s replacement",
    async (key) => {
      const release = hold();
      const view = render(<View />);
      await show();
      view.rerender(<View seq={2} />);
      await show();
      const late = latest();
      const scope = { ...owner, [key]: "new" };
      history.replaceState(null, "", `/chat/${scope.conversationId}`);
      view.rerender(<View scope={scope} />);
      release();
      await show(late);
      expect(send.mock.calls).toEqual([[1]]);
      await show();
      expect(send.mock.calls).toEqual([[1], [1]]);
    },
  );
  it("checks navigation again before releasing a queued receipt", async () => {
    const release = hold();
    const view = render(<View />);
    await show();
    view.rerender(<View seq={2} />);
    await show();
    history.replaceState(null, "", "/chat/elsewhere");
    release();
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
  });
  it("leaves a failed receipt eligible on a later visit without looping on rerenders or scrolling", async () => {
    send.mockRejectedValueOnce(new Error("offline"));
    const view = render(<View />);
    await show();
    view.rerender(<View receipt={(seq) => send(seq)} />);
    await show();
    document.dispatchEvent(new Event("scroll"));
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
    latest().emit(false);
    await show();
    expect(send.mock.calls).toEqual([[1], [1]]);
  });

  it("waits for a previously seen queued reply to become visible again when the request drains behind a drawer", async () => {
    const release = hold();
    const view = render(<View />);
    await show();
    view.rerender(<View seq={2} />);
    await show();
    hit = document.body;
    release();
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
    hit = latest().element;
    window.dispatchEvent(new Event("transitionend"));
    await frame();
    expect(send.mock.calls).toEqual([[1], [2]]);
  });
  it("requires the reply and the full bottom row to be uncovered in the active view", async () => {
    render(
      <>
        <View seq={5} />
        <View seq={6} />
      </>,
    );
    const reply = latest().element;
    const drawer = document.createElement("div");
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: (x: number) => (x < 80 ? drawer : reply),
    });
    for (const observer of observers) observer.emit();
    await frame();
    expect(send).not.toHaveBeenCalled();
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => reply });
    window.dispatchEvent(new Event("transitionend"));
    await frame();
    expect(send.mock.calls).toEqual([[6]]);
  });
  it("makes one new attempt after a failed offline receipt on a visible reconnect", async () => {
    send.mockRejectedValueOnce(new Error("offline"));
    render(<View />);
    await show();
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
    window.dispatchEvent(new Event("online"));
    await frame();
    expect(send.mock.calls).toEqual([[1], [1]]);
  });
  it("does not acknowledge a reply hidden behind the software keyboard or on missing hit test evidence", async () => {
    vi.stubGlobal(
      "visualViewport",
      Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 200, width: 320 }),
    );
    render(<View />);
    await show();
    expect(send).not.toHaveBeenCalled();
    bottom = 150;
    Reflect.deleteProperty(document, "elementFromPoint");
    window.visualViewport?.dispatchEvent(new Event("resize"));
    await frame();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["focus", "online"])(
    "retains one visible %s return while a previous attempt is still pending",
    async (event) => {
      const fail = holdFailure();
      send.mockRejectedValueOnce(new Error("still offline"));
      render(<View />);
      await show();
      for (let i = 0; i < 2; i++) {
        window.dispatchEvent(new Event(event === "focus" ? "blur" : "offline"));
        window.dispatchEvent(new Event(event));
        await frame();
      }
      expect(send.mock.calls).toEqual([[1]]);
      fail();
      await frame();
      await frame();
      await show();
      expect(send.mock.calls).toEqual([[1], [1]]);
    },
  );
  it("discards a same-sequence remount when the original receipt succeeds", async () => {
    const release = hold();
    const view = render(<View />);
    await show();
    view.rerender(<View mount={false} />);
    view.rerender(<View />);
    await show();
    release();
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
  });
  it("rechecks a queued return after a late rejection before retrying", async () => {
    const fail = holdFailure();
    render(<View />);
    await show();
    window.dispatchEvent(new Event("online"));
    await frame();
    hit = document.body;
    fail();
    await frame();
    expect(send.mock.calls).toEqual([[1]]);
    await show();
    expect(send.mock.calls).toEqual([[1], [1]]);
  });
});
