import type { IncomingMessage, ServerResponse } from "node:http";
import { fail, labelsOf, parseSelector, status } from "./protocol.js";
import type { FakeKubernetesState } from "./state.js";
import type { FakeKubernetesResource, FakeWatchInfo, Watcher } from "./types.js";

export function handleWatch(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
  resource: FakeKubernetesResource,
  namespace: string,
  query: URLSearchParams,
): void {
  const rvParam = query.get("resourceVersion");
  const gone = status("Gone", "too old resource version");
  const mode = state.goneNext;
  state.goneNext = undefined;
  if (mode === "http") {
    fail(res, gone);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.flushHeaders();
  const expired = rvParam !== null && rvParam !== "" && Number(rvParam) < state.historyFloor;
  if (mode === "event" || expired) {
    res.end(`${JSON.stringify({ type: "ERROR", object: gone })}\n`);
    return;
  }
  const info: FakeWatchInfo = {
    resource,
    namespace,
    resourceVersion: rvParam,
    labelSelector: query.get("labelSelector"),
    allowWatchBookmarks: query.get("allowWatchBookmarks") === "true",
  };
  const watcher: Watcher = { ...info, res, selector: parseSelector(info.labelSelector) };
  if (rvParam === null || rvParam === "") {
    for (const object of state.bucket(resource, namespace).values()) {
      if (watcher.selector(labelsOf(object))) state.writeWatcher(watcher, "ADDED", object);
    }
  } else {
    const from = Number(rvParam);
    for (const event of state.history) {
      if (event.rv <= from || event.resource !== resource || event.namespace !== namespace)
        continue;
      if (watcher.selector(labelsOf(event.object))) {
        state.writeWatcher(watcher, event.type, event.object);
      }
    }
  }
  state.watchers.add(watcher);
  const drop = () => state.watchers.delete(watcher);
  res.on("close", drop);
  req.on("close", drop);
  for (const waiter of [...state.watchWaiters]) {
    if (!waiter.match(info)) continue;
    state.watchWaiters.splice(state.watchWaiters.indexOf(waiter), 1);
    waiter.resolve(info);
  }
}
