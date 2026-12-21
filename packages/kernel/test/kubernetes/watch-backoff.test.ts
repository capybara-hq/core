// The watch loop's backoff against a scripted source: no server, no real waits (the sleep and
// the clock are injected).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import {
  STABLE_STREAM_MS,
  type WatchEvent,
  type WatchSource,
  type WatchStream,
  watchResource,
} from "../../src/kubernetes/watch.js";

const itemSchema = z.object({
  metadata: z.object({ name: z.string(), resourceVersion: z.string() }),
});
type Item = z.infer<typeof itemSchema>;

const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const streamOf = (chunks: Buffer[], onEnd?: () => void): WatchStream => ({
  chunks: (async function* () {
    for (const chunk of chunks) yield chunk;
    onEnd?.();
  })(),
  close() {},
});

/** A source whose watch behaves as `open` says; it counts lists. */
function scripted(open: (resourceVersion: string) => Promise<WatchStream>) {
  let lists = 0;
  let version = 0;
  const source: WatchSource<Item> = {
    what: "items in test",
    schema: itemSchema,
    maxLineBytes: 1024,
    async list() {
      lists += 1;
      version += 1;
      return { metadata: { resourceVersion: String(version) }, items: [] };
    },
    open: (rv) => open(rv),
  };
  return { source, lists: () => lists };
}

async function take<T>(events: AsyncGenerator<WatchEvent<T>, void>, n: number, type: string) {
  const seen: WatchEvent<T>[] = [];
  while (seen.length < n) {
    const next = await events.next();
    if (next.done) break;
    if (next.value.type === type) seen.push(next.value);
  }
  return seen;
}

const GROWING = [250, 500, 1000, 2000, 4000, 5000, 5000, 5000];

describe("a persistent 410 backs off between relists", () => {
  it.each([
    [
      "HTTP 410",
      async () => {
        throw new KubernetesError("gone", "watch: HTTP 410", { status: 410 });
      },
    ],
    [
      "an ERROR event with code 410",
      async () =>
        streamOf([
          line({ type: "ERROR", object: { kind: "Status", status: "Failure", code: 410 } }),
        ]),
    ],
  ])("%s", async (_name, open) => {
    const { source, lists } = scripted(open);
    const sleeps: number[] = [];
    const stop = new AbortController();
    const events = watchResource(source, {
      signal: stop.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => 0,
    });
    await take(events, 10, "RESET");
    expect(lists()).toBe(10);
    // The first relist is immediate, every later one waits longer, up to the cap.
    expect(sleeps).toEqual(GROWING);
    stop.abort();
    await events.return(undefined);
  });
});

describe("a stream that drops after one event backs off", () => {
  it("grows the wait while streams stay short, and resets after a stable one", async () => {
    let clock = 0;
    let stableNext = false;
    let n = 0;
    const { source } = scripted(async () => {
      n += 1;
      const event = line({
        type: "ADDED",
        object: { metadata: { name: `i${n}`, resourceVersion: String(100 + n) } },
      });
      const stable = stableNext;
      stableNext = false;
      // The stream ends right after its event, unless this one lasts STABLE_STREAM_MS.
      return streamOf([event], () => {
        if (stable) clock += STABLE_STREAM_MS;
      });
    });
    const sleeps: number[] = [];
    const stop = new AbortController();
    const events = watchResource(source, {
      signal: stop.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => clock,
    });
    await take(events, 9, "ADDED");
    expect(sleeps).toEqual(GROWING.slice(0, 7));

    // The ninth short stream still waits the cap; then one stream stays up, which resets the
    // counter: the next two reopens are immediate again and the third waits the first step.
    stableNext = true;
    sleeps.length = 0;
    await take(events, 4, "ADDED");
    expect(sleeps).toEqual([5000, 250]);
    stop.abort();
    await events.return(undefined);
  });
});
