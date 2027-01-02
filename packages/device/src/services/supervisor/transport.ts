import { createConnection, type Socket } from "node:net";
import {
  DEVICE_SERVICE_ID_RE,
  encodeServiceControlEnvelope,
  encodeServiceMessage,
  encodeServiceRequestEnvelope,
  parseTreeStop,
  type ServiceAdmission,
  type ServiceControlEnvelope,
  ServiceMessageDecoder,
  type ServiceNetworkRoute,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import {
  type Running,
  ServiceNotRunningError,
  ServiceSpecError,
  type SupervisorContext,
  withSignal,
} from "./types.js";

/** Opens a connection to the socket of `r`, tracked until it closes. */
export async function dialSocket(r: Running, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  const conn = await new Promise<Socket>((resolve, reject) => {
    const c = createConnection(r.socket);
    const onAbort = () => {
      c.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    c.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(c);
    });
    c.once("error", (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
  r.conns.add(conn);
  conn.once("close", () => r.conns.delete(conn));
  return conn;
}

/** Sends one framed message on `conn` and resolves the service's single framed reply. */
export function exchangeMessage(
  name: string,
  conn: Socket,
  body: Uint8Array,
  opts: { signal: AbortSignal; timeoutMs: number; launchSignal?: AbortSignal },
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const decoder = new ServiceMessageDecoder();
    let settled = false;
    const finish = (error: Error | undefined, value?: Uint8Array) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      conn.destroy();
      if (error) reject(error);
      else resolve(value as Uint8Array);
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `The device service ${name} did not answer within ${opts.timeoutMs} ms; retry or raise the timeout`,
          ),
        ),
      opts.timeoutMs,
    );
    const onAbort = () =>
      finish(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
    opts.signal.addEventListener("abort", onAbort, { once: true });
    conn.on("data", (chunk: Buffer) => {
      try {
        const [first] = decoder.push(chunk);
        if (first) finish(undefined, first);
      } catch (error) {
        finish(error as Error);
      }
    });
    conn.on("error", (error) => finish(error));
    conn.on("close", () =>
      finish(new Error(`The device service ${name} closed the connection without an answer`)),
    );
    try {
      opts.signal.throwIfAborted();
      opts.launchSignal?.throwIfAborted();
      conn.write(encodeServiceMessage(body));
    } catch (error) {
      finish(error as Error);
    }
  });
}

export async function sendTreeStop(
  ctx: SupervisorContext,
  r: Running,
  tree: TreeStop,
  signal: AbortSignal,
): Promise<TreeStop> {
  const ack = await exchangeTreeStop(ctx, r, tree, signal);
  ctx.placements.settled(tree);
  return ack;
}

export async function exchangeTreeStop(
  ctx: SupervisorContext,
  r: Running,
  tree: TreeStop,
  signal: AbortSignal,
  progress?: { sent: boolean; replied: boolean },
): Promise<TreeStop> {
  const conn = await ctx.dial(r, signal);
  try {
    signal.throwIfAborted();
    // Only individual controls hold the service queue across the exchange.
    // Withdrawal workers already own a distinct set of tree IDs.
    if (!r.stopping) r.activeTreeStop = tree.treeId;
    const body = encodeServiceControlEnvelope({ kind: "stopTree", ...tree });
    if (progress) progress.sent = true;
    const data = await exchangeMessage(tree.service, conn, body, { signal, timeoutMs: 30000 });
    if (progress) progress.replied = true;
    return parseTreeStop(JSON.parse(Buffer.from(data).toString("utf8")), tree);
  } finally {
    if (!ctx.admissionClosed.aborted) delete r.activeTreeStop;
    conn.destroy();
  }
}

export function parseStreamOpenBody(body: unknown): string {
  if (
    typeof body !== "object" ||
    body === null ||
    Object.keys(body).length !== 1 ||
    typeof (body as { service?: unknown }).service !== "string"
  )
    throw new ServiceSpecError("Open a device stream with { service } naming a device service");
  const name = (body as { service: string }).service;
  if (!DEVICE_SERVICE_ID_RE.test(name))
    throw new ServiceSpecError(`Invalid device service id: ${name}`);
  return name;
}

export async function handleServiceControl(
  ctx: SupervisorContext,
  control: ServiceControlEnvelope,
  signal: AbortSignal,
): Promise<TreeStop> {
  const { kind, ...target } = control;
  if (kind !== "stopTree") throw Error("Invalid service control");
  const tree = parseTreeStop(target);
  const name = tree.service;
  ctx.assertAdmitting();
  return ctx.serialize(name, async () => {
    ctx.assertAdmitting();
    signal.throwIfAborted();
    const bucket = ctx.placements.read(name);
    if (bucket?.retired === tree.placementId) {
      if (bucket.retiredByRestart) throw Error("Restart evidence is not a tree stop receipt");
      return tree;
    }
    if (ctx.placements.fence(tree)) return tree;
    const r = ctx.running.get(name);
    if (!bucket || bucket.placementId !== tree.placementId)
      throw Error("Unverified service placement");
    if (!r && !bucket.pending.includes(tree.treeId)) {
      // Only the machine can admit a tree. This ID never crossed that boundary.
      ctx.placements.settled(tree);
      return tree;
    }
    if (ctx.placements.recover(tree)) return tree;
    if (!r?.spec.host || r.stopping) throw Error("Host tree cleanup pending");
    return sendTreeStop(ctx, r, tree, AbortSignal.any([signal, ctx.admissionClosed]));
  });
}

function resolveConnectTarget(
  ctx: SupervisorContext,
  name: string,
  route: ServiceNetworkRoute | undefined,
  admission: ServiceAdmission | undefined,
  signal: AbortSignal,
): Running {
  signal.throwIfAborted();
  const r = ctx.running.get(name);
  if (!r) throw new ServiceNotRunningError(name);
  if (r.stopping || (route && (admission || r.spec.host || !r.scopes?.allows(route))))
    throw new ServiceSpecError("No live network scope for this request");
  return r;
}

function reserveAdmission(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  admission: ServiceAdmission,
): void {
  const owner = ctx.o.enrollment;
  const wrongOwner =
    owner && (owner.deviceId !== admission.deviceId || owner.orgId !== admission.orgId);
  if (!r.spec.host || name !== admission.service || r.stopping || wrongOwner)
    throw Error("Wrong service admission");
  ctx.placements.reserve(admission, true);
}

async function dialOrRevive(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  admission: ServiceAdmission | undefined,
  route: ServiceNetworkRoute | undefined,
  signal: AbortSignal,
): Promise<Socket> {
  try {
    return await ctx.dial(r, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (admission) {
      ctx.placements.abandonUnsent(admission);
      throw error;
    }
    if (route) throw error;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
    const revived = await ctx.revive(name, r, signal);
    ctx.assertAdmitting();
    return ctx.dial(revived, signal);
  }
}

function writeConnectionHeader(
  ctx: SupervisorContext,
  name: string,
  kind: "request" | "stream",
  r: Running,
  conn: Socket,
  admission: ServiceAdmission | undefined,
  route: ServiceNetworkRoute | undefined,
  signal: AbortSignal,
  launchSignal: AbortSignal | undefined,
): void {
  let cancelFirst: (() => void) | undefined;
  try {
    ctx.assertAdmitting();
    // Recheck the connection and host binding after the dispatch fsync.
    if (admission) cancelFirst = ctx.placements.dispatch(admission);
    signal.throwIfAborted();
    if (route && (!r.scopes?.allows(route) || r.stopping || ctx.running.get(name) !== r))
      throw new ServiceSpecError("Service network scope retired");
    const active = ctx.running.get(name);
    if (
      (admission && (active !== r || r.stopping)) ||
      (active?.spec.host && !ctx.hostHolds(name, active))
    )
      throw Error("Host authority withdrawn");
    if (admission && !launchSignal) throw Error("Missing live connection for service admission");
    const dispatchGeneration =
      admission && launchSignal && kind === "request"
        ? ctx.publishGeneration(r.stateDir, launchSignal)
        : undefined;
    const envelope =
      kind === "request"
        ? encodeServiceRequestEnvelope({
            kind,
            ...(route && { route }),
            ...(admission && dispatchGeneration && { admission, dispatchGeneration }),
          })
        : Buffer.from(JSON.stringify({ kind }));
    // Attribute the attempt to its generation before the write can deliver it.
    if (admission && dispatchGeneration)
      ctx.placements.markAttempted(admission, dispatchGeneration);
    const frame = encodeServiceMessage(envelope);
    ctx.assertAdmitting();
    cancelFirst = undefined;
    conn.write(frame);
  } catch (error) {
    conn.destroy();
    if (cancelFirst) cancelFirst();
    else if (admission) ctx.placements.abandonUnsent(admission);
    throw error;
  }
}

/**
 * Connects to a running service's socket and sends the connection's kind. A start in flight is
 * waited for first. A socket that is gone (or refuses) while the process still runs means the
 * service is stopping on its own: it is started again once that process exited, and the
 * connection goes to the fresh one.
 */
export async function connectToService(
  ctx: SupervisorContext,
  name: string,
  kind: "request" | "stream",
  signal: AbortSignal,
  admission?: ServiceAdmission,
  route?: ServiceNetworkRoute,
  launchSignal?: AbortSignal,
): Promise<Socket> {
  signal.throwIfAborted();
  ctx.assertAdmitting();
  const open = async () => {
    ctx.assertAdmitting();
    const r = resolveConnectTarget(ctx, name, route, admission, signal);
    // a host service whose consent no longer holds (revoked, host services turned off) is
    // never reached, even in the moment before the consent watch stops it
    if (r.spec.host === true && !ctx.hostHolds(name, r)) {
      await ctx.withdraw(name, r, signal);
      ctx.requireConsent(name, r.filesDigest);
      // allowed again meanwhile: it was stopped all the same, so it starts with the next ensure
      throw new ServiceNotRunningError(name);
    }
    if (admission) reserveAdmission(ctx, name, r, admission);
    const conn = await dialOrRevive(
      ctx,
      name,
      r,
      admission,
      route,
      AbortSignal.any([signal, ctx.admissionClosed]),
    );
    writeConnectionHeader(ctx, name, kind, r, conn, admission, route, signal, launchSignal);
    return conn;
  };
  // A routed request cannot revive a process. Its confirmed scope and process
  // are checked on both sides of the dial, even during a renewal. Serialize
  // everything that can revive a socket with starts and authority changes.
  const run = route ? open() : ctx.serialize(name, open);
  return withSignal(run, signal);
}
