import { randomBytes } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { selfSignedCertificate } from "./certificate.js";
import { createExecWebSocketServer, handleExecUpgrade } from "./exec.js";
import {
  CLUSTER_RESOURCES,
  CLUSTER_ROUTE,
  clone,
  fail,
  RESOURCES,
  ROUTE,
  status,
} from "./protocol.js";
import { handleClusterResource, handleResource } from "./resources.js";
import { handleAccessReview, handleTokenReview } from "./reviews.js";
import { FakeKubernetesState } from "./state.js";
import type {
  FakeClusterResource,
  FakeKubernetes,
  FakeKubernetesOptions,
  FakeKubernetesResource,
  FakeRawResponse,
} from "./types.js";

async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomBytes(4).toString("hex")}`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, path);
}

async function dispatchRequest(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "https://fake");
  const entry = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams };
  state.requests.push({ ...entry, serverName: (req.socket as TLSSocket).servername || undefined });
  if (!state.isAuthorized(req)) return fail(res, status("Unauthorized", "Unauthorized"));
  const override = state.overrides.findIndex((o) => o.match(entry));
  if (override >= 0) {
    const { response } = state.overrides.splice(override, 1)[0] as { response: FakeRawResponse };
    res.writeHead(response.status, { "content-type": response.contentType ?? "text/plain" });
    res.end(response.body);
    return;
  }
  if (req.method === "POST" && url.pathname === "/apis/authentication.k8s.io/v1/tokenreviews") {
    return handleTokenReview(state, req, res);
  }
  if (
    req.method === "POST" &&
    url.pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
  ) {
    return handleAccessReview(state, req, res);
  }
  const cluster = CLUSTER_ROUTE.exec(url.pathname);
  const clusterKind = cluster?.[2] as FakeClusterResource | undefined;
  if (cluster && clusterKind && CLUSTER_RESOURCES[clusterKind].prefix === cluster[1]) {
    return handleClusterResource(state, res, req.method, clusterKind, cluster[3]);
  }
  const match = ROUTE.exec(url.pathname);
  const resource = match?.[3] as FakeKubernetesResource | undefined;
  const def = resource ? RESOURCES[resource] : undefined;
  if (!match || !def || def.prefix !== match[1] || match[5] !== undefined) {
    return fail(res, status("NotFound", "the server could not find the requested resource"));
  }
  return handleResource(
    state,
    req,
    res,
    def,
    resource as FakeKubernetesResource,
    match[2] as string,
    match[4],
    url.searchParams,
  );
}

export async function startFakeKubernetes(
  options: FakeKubernetesOptions = {},
): Promise<FakeKubernetes> {
  const names = options.certificateNames ?? [
    "kubernetes.default.svc",
    "kubernetes.default",
    "kubernetes",
  ];
  const { cert, key } = selfSignedCertificate(names, ["127.0.0.1"]);
  const serviceAccountDir = await mkdtemp(join(tmpdir(), "cap-fake-k8s-"));
  const tokenPath = join(serviceAccountDir, "token");
  const caPath = join(serviceAccountDir, "ca.crt");
  const namespacePath = join(serviceAccountDir, "namespace");
  const initialToken = randomBytes(24).toString("base64url");
  await writeAtomic(tokenPath, initialToken);
  await writeAtomic(caPath, cert);
  await writeAtomic(namespacePath, "capybara");

  const state = new FakeKubernetesState(initialToken, options);
  const sockets = new Set<Socket>();

  const server: Server = createServer({ cert, key }, (req, res) => {
    void dispatchRequest(state, req, res).catch(() => {
      if (!res.headersSent) fail(res, status("InternalError", "fake failure"));
      else res.destroy();
    });
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const wss = createExecWebSocketServer(options.execProtocol);
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    handleExecUpgrade(state, wss, req, socket, head);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `https://127.0.0.1:${port}`,
    host: "127.0.0.1",
    port,
    caPem: cert,
    serviceAccountDir,
    tokenPath,
    caPath,
    namespacePath,
    env: { KUBERNETES_SERVICE_HOST: "127.0.0.1", KUBERNETES_SERVICE_PORT: String(port) },
    get token() {
      return state.token;
    },
    async rotateToken({ write = true } = {}) {
      const next = randomBytes(24).toString("base64url");
      if (write) await writeAtomic(tokenPath, next);
      state.token = next;
      return next;
    },
    setAdmission(next) {
      state.admission = next;
    },
    setAccess(rules) {
      state.access = rules;
    },
    setQuota(namespace, name, hard, scope) {
      state.setQuota(namespace, name, hard, scope);
    },
    setClusterObject(resource, object) {
      return state.putCluster(resource, object);
    },
    clusterObject(resource, name) {
      const object = state.clusterStore.get(`${resource}/${name}`);
      return object ? clone(object) : undefined;
    },
    mintToken(binding) {
      return state.mintToken(binding);
    },
    object(resource, namespace, name) {
      const object = state.bucket(resource, namespace).get(name);
      return object ? clone(object) : undefined;
    },
    objects(resource, namespace) {
      return [...state.bucket(resource, namespace).values()].map(clone);
    },
    setPodStatus(namespace, name, patch) {
      return state.setPodStatus(namespace, name, patch);
    },
    expireWatchHistory() {
      state.historyFloor = state.resourceVersion;
    },
    goneNextWatch(mode) {
      state.goneNext = mode;
    },
    dropWatches() {
      return state.dropWatches();
    },
    bookmark() {
      state.bookmark();
    },
    nextWatch(match = () => true) {
      return new Promise((resolve) => state.watchWaiters.push({ match, resolve }));
    },
    respondNext(match, response) {
      state.overrides.push({ match, response });
    },
    onExec(handler) {
      state.execHandler = handler;
    },
    requests: state.requests,
    async close() {
      for (const watcher of state.watchers) watcher.res.destroy();
      state.watchers.clear();
      for (const client of wss.clients) client.terminate();
      wss.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(serviceAccountDir, { recursive: true, force: true });
    },
  };
}
