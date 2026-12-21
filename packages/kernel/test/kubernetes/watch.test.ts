import { type FakeKubernetes, startFakeKubernetes } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import type { Pod } from "../../src/kubernetes/types.js";
import type { WatchEvent } from "../../src/kubernetes/watch.js";
import { clientFor, podManifest } from "./helpers.js";

let fake: FakeKubernetes;
let client: KubernetesClient;

beforeAll(async () => {
  fake = await startFakeKubernetes();
  client = await clientFor(fake);
});
afterAll(async () => {
  await client.close();
  await fake.close();
});

const lists = (ns: string) =>
  fake.requests.filter(
    (r) => r.method === "GET" && r.path.endsWith(`/namespaces/${ns}/pods`) && !r.query.has("watch"),
  ).length;

const names = (event: WatchEvent<Pod>) =>
  event.type === "RESET"
    ? event.items.map((p) => p.metadata.name)
    : event.type === "BOOKMARK"
      ? []
      : [event.object.metadata.name];

it("resumes from the last resourceVersion after a dropped stream and relists on 410", async () => {
  const ns = "watch-resume";
  const stop = new AbortController();
  const events = client.pods.watch(ns, {
    labelSelector: "capybara.dev/sandbox=1",
    signal: stop.signal,
    // The backoff itself is watch-backoff.test.ts's subject: no waits here.
    retryDelayMs: () => 0,
  });

  const reset = await events.next();
  expect(reset.value).toMatchObject({ type: "RESET", items: [] });

  // A live event on the first stream.
  const opened = fake.nextWatch((w) => w.namespace === ns);
  const first = events.next();
  const watch1 = await opened;
  expect(watch1.allowWatchBookmarks).toBe(true);
  expect(watch1.resourceVersion).toBe((reset.value as { resourceVersion: string }).resourceVersion);
  const a = await client.pods.create(ns, podManifest("a"));
  const added = (await first).value as WatchEvent<Pod>;
  expect(added).toMatchObject({ type: "ADDED" });
  expect(names(added)).toEqual(["a"]);

  // The stream drops; an event happens while nobody watches; the resumed watch replays it.
  expect(fake.dropWatches()).toBe(1);
  await client.pods.create(ns, podManifest("b"));
  const resumed = fake.nextWatch((w) => w.namespace === ns);
  const second = events.next();
  expect((await resumed).resourceVersion).toBe(a.metadata.resourceVersion);
  const replayed = (await second).value as WatchEvent<Pod>;
  expect(replayed.type).toBe("ADDED");
  expect(names(replayed)).toEqual(["b"]);
  expect(lists(ns)).toBe(1);

  // History compacted past B: the next resume gets an ERROR 410 event and the watch relists.
  await client.leases.create(ns, { metadata: { name: "moves-the-version" }, spec: {} });
  fake.expireWatchHistory();
  fake.dropWatches();
  const relisted = (await events.next()).value as WatchEvent<Pod>;
  expect(relisted.type).toBe("RESET");
  expect(names(relisted).sort()).toEqual(["a", "b"]);
  expect(lists(ns)).toBe(2);

  // A watch refused with HTTP 410 relists too.
  const reopened = fake.nextWatch((w) => w.namespace === ns);
  const pending = events.next();
  await reopened;
  fake.goneNextWatch("http");
  fake.dropWatches();
  const again = (await pending).value as WatchEvent<Pod>;
  expect(again.type).toBe("RESET");
  expect(lists(ns)).toBe(3);

  stop.abort();
  expect((await events.next()).done).toBe(true);
});

it("advances its resourceVersion on bookmarks", async () => {
  const ns = "watch-bookmark";
  const stop = new AbortController();
  const events = client.pods.watch(ns, { signal: stop.signal, retryDelayMs: () => 0 });
  await events.next();
  const opened = fake.nextWatch((w) => w.namespace === ns);
  const pending = events.next();
  await opened;

  // Something else moves the global resourceVersion; the bookmark reports it.
  const lease = await client.leases.create(ns, { metadata: { name: "other" }, spec: {} });
  fake.bookmark();
  const bookmark = (await pending).value as WatchEvent<Pod>;
  expect(bookmark).toEqual({ type: "BOOKMARK", resourceVersion: lease.metadata.resourceVersion });

  // A resumed watch starts from the bookmark, not from the list.
  const resumed = fake.nextWatch((w) => w.namespace === ns);
  fake.dropWatches();
  const next = events.next();
  expect((await resumed).resourceVersion).toBe(lease.metadata.resourceVersion);
  await client.pods.create(ns, podManifest("after-bookmark"));
  expect(names((await next).value as WatchEvent<Pod>)).toEqual(["after-bookmark"]);
  stop.abort();
  await events.return(undefined);
});

it("refuses an oversized watch line", async () => {
  const ns = "watch-large";
  const small = await clientFor(fake, { maxWatchLineBytes: 4096 });
  try {
    fake.respondNext((r) => r.path.endsWith(`/namespaces/${ns}/pods`) && r.query.has("watch"), {
      status: 200,
      contentType: "application/json",
      body: `{"type":"ADDED","object":{"padding":"${"x".repeat(10_000)}"}}\n`,
    });
    const events = small.pods.watch(ns, { signal: new AbortController().signal });
    await events.next();
    const error = await events.next().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KubernetesError);
    expect((error as KubernetesError).kind).toBe("too_large");
  } finally {
    await small.close();
  }
});

it("refuses a malformed watch event instead of retrying", async () => {
  const ns = "watch-malformed";
  fake.respondNext((r) => r.path.endsWith(`/namespaces/${ns}/pods`) && r.query.has("watch"), {
    status: 200,
    contentType: "application/json",
    body: `{"type":"ADDED","object":{"metadata":{"name":7}}}\n`,
  });
  const events = client.pods.watch(ns, { signal: new AbortController().signal });
  await events.next();
  const error = await events.next().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect((error as KubernetesError).kind).toBe("malformed");
});

it("ends on abort and leaves no request behind", async () => {
  const ns = "watch-abort";
  const own = await clientFor(fake);
  const stop = new AbortController();
  const events = own.pods.watch(ns, { signal: stop.signal });
  await events.next();
  const opened = fake.nextWatch((w) => w.namespace === ns);
  const pending = events.next();
  await opened;
  stop.abort();
  expect((await pending).done).toBe(true);
  // close() waits for in-flight requests: it returns only because the watch request ended.
  await own.close();
});

it("watches resource quotas", async () => {
  const ns = "watch-quota";
  fake.setQuota(ns, "sandboxes", { pods: "4" });
  const stop = new AbortController();
  const events = client.resourceQuotas.watch(ns, { signal: stop.signal });
  const reset = (await events.next()).value;
  expect(reset).toMatchObject({ type: "RESET" });
  const pending = events.next();
  await fake.nextWatch((w) => w.namespace === ns);
  await client.pods.create(ns, podManifest("counted"));
  const modified = (await pending).value;
  expect(modified).toMatchObject({
    type: "MODIFIED",
    object: { status: { used: { pods: "1" } } },
  });
  stop.abort();
  await events.return(undefined);
});
