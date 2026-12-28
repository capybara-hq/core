import { isIPv4 } from "node:net";
import { StaleFenceError } from "@capybara-hq/plugin-sdk";
import { NetworkRepublishRequiredError } from "../../network-republish.js";
import type { BoundDeviceCall } from "../../provider-dispatch.js";
import type { ExecCredentials } from "../credentials.js";
import { stopProfile } from "./container-profile.js";
import {
  checkEgress,
  checkNetwork,
  dockerEgressBody,
  dockerEgressNetworkBody,
  dockerInternalNetworkBody,
  egressEnv,
  egressRules,
  healthOf,
  matchesDeviceSubnet,
  proxyEnv,
  rulesDigest,
} from "./egress-profile.js";
import {
  canonicalJson,
  checkFrameSize,
  exactKeys,
  isGone,
  pause,
  record,
  requireProof,
  same,
} from "./protocol.js";
import type { DockerSession } from "./session.js";
import {
  DOCKER_ID,
  type DockerNetwork,
  type DockerProfile,
  type DockerWork,
  EGRESS_READY_MS,
  FRAME_V,
  type Method,
  POLL_FIRST_MS,
  POLL_MAX_MS,
} from "./types.js";
import { commandFrame, networkOf } from "./work.js";

/** The published proxy, refused when a newer holder published it (before any removal). */
export async function publishedProxy(s: DockerSession, p: DockerProfile, fence: string | null) {
  const found = await s.inspect(s.n.egress);
  if (!found) return undefined;
  const current = checkEgress(found, stopProfile(found, p));
  if (fence !== null && Number(current.fence) > Number(fence))
    throw new StaleFenceError("A newer holder published this device's network.", {
      current: Number(current.fence),
    });
  return current;
}

/** The device's egress proxy (fenced like the instance) and internal network, if present. */
export async function removeNetwork(s: DockerSession, p: DockerProfile, fence: string | null) {
  if (await publishedProxy(s, p, fence)) {
    const path = `containers/${s.n.egress}`;
    requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
    requireProof(isGone(await s.request("GET", `${path}/json`)));
  }
  const path = `networks/${s.n.network}`;
  const value = await s.request("GET", path);
  if (isGone(value)) return;
  checkNetwork(value, s.n.network, p, true);
  requireProof((await s.request("DELETE", path)) === null);
  requireProof(isGone(await s.request("GET", path)));
}

/** A network, created when missing (only by a publication), then checked on inspect. */
export async function ensureNetwork(
  s: DockerSession,
  p: DockerProfile,
  name: string,
  internal: boolean,
) {
  const path = `networks/${name}`;
  let value = await s.request("GET", path);
  if (isGone(value)) {
    const created = record(
      await s.request("POST", "networks/create", {}, () =>
        internal ? dockerInternalNetworkBody(p.identity.deviceId) : dockerEgressNetworkBody(name),
      ),
    );
    requireProof(
      typeof created.Id === "string" &&
        Object.keys(created).every((key) => key === "Id" || key === "Warning"),
    );
    value = await s.request("GET", path);
  }
  checkNetwork(value, name, p, internal);
}

/** A started egress proxy: running, then healthy within EGRESS_READY_MS. */
async function egressReady(s: DockerSession, p: DockerProfile, id: string, signal: AbortSignal) {
  const until = performance.now() + EGRESS_READY_MS;
  for (let wait = POLL_FIRST_MS; ; wait = Math.min(2 * wait, POLL_MAX_MS)) {
    const info = await s.inspect(s.n.egress);
    requireProof(info && info.Id === id);
    const state = checkEgress(info, p);
    requireProof(state.state === "running", "The device's egress proxy stopped.");
    const health = healthOf(state.health);
    if (health === "healthy") return state;
    requireProof(
      health === "starting" && performance.now() < until,
      "The device's egress proxy did not become ready.",
    );
    await pause(wait, signal);
  }
}

/**
 * The instance network of a rules-bearing call (SDK instance network; #2312 C4b, option B):
 * the published proxy is compared with the call's rules and fence. A higher published fence
 * is stale for this call. Equal rules and fence on a serving proxy leave it as it is. Any
 * other difference is published only by the device's exclusive holder: delete, create and
 * start with the call's rules and fence, the lease checked right before. A shared call
 * refuses typed instead, before anything but inspects was sent, and the kernel upgrades
 * once. A narrowing deletes the proxy, so every open connection ends with it; while it is
 * absent the instance, on its internal network alone, has no egress path at all.
 */
export async function publishNetwork(
  s: DockerSession,
  p: DockerProfile,
  call: BoundDeviceCall<Method>,
  { publicNetwork, networkFence: fence }: DockerNetwork,
) {
  const rules = egressRules(p, publicNetwork);
  const env = egressEnv(p, rules, fence);
  const digest = rulesDigest(p, rules);
  const found = await s.inspect(s.n.egress);
  const current = found && checkEgress(found, p);
  if (current && Number(current.fence) > Number(fence))
    throw new StaleFenceError("A newer holder published this device's network.", {
      current: Number(current.fence),
    });
  if (
    current &&
    current.fence === fence &&
    current.rules === digest &&
    same(current.env, env) &&
    current.state === "running" &&
    healthOf(current.health) === "healthy"
  )
    return current;
  if (call.exclusive !== true) throw new NetworkRepublishRequiredError(publicNetwork, fence);
  await ensureNetwork(s, p, p.egress.network, false);
  await ensureNetwork(s, p, s.n.network, true);
  const path = `containers/${s.n.egress}`;
  // The explicit `call.check()`s below (before the delete, before the create, after the
  // create, after the healthy wait) repeat what `s.request` already does: it checks the
  // lease before and after every Engine request. They are acceptable as written only
  // because that per-request check covers each step; it must never be removed or
  // "simplified" on the strength of these.
  const raced = () =>
    new StaleFenceError("Another holder republished this device's network meanwhile.");
  if (found) {
    // The proxy this call inspected, by its Id: a lease lost after the check can remove
    // only that one, never a newer holder's proxy under the same name.
    const old = found.Id;
    requireProof(typeof old === "string" && DOCKER_ID.test(old));
    await call.check();
    const removed = await s.request("DELETE", `containers/${old}`, {
      force: "true",
      v: "false",
    });
    if (isGone(removed)) throw raced();
    requireProof(removed === null);
    if (await s.inspect(s.n.egress)) throw raced();
  }
  await call.check();
  const created = exactKeys(
    await s.request("POST", "containers/create", { name: s.n.egress }, () =>
      dockerEgressBody(p, rules, fence),
    ),
    ["Id", "Warnings"],
  );
  const id = created.Id;
  requireProof(typeof id === "string" && DOCKER_ID.test(id));
  try {
    requireProof(created.Warnings === null || Array.isArray(created.Warnings));
    // The profile constants on inspect, before the start (spec §2.3).
    const made = await s.inspect(s.n.egress);
    requireProof(made && made.Id === id);
    const before = checkEgress(made, p);
    requireProof(
      before.state === "created" &&
        before.fence === fence &&
        before.rules === digest &&
        same(before.env, env),
    );
    await call.check();
    requireProof((await s.request("POST", `${path}/start`)) === null);
    const serving = await egressReady(s, p, id, call.signal);
    await call.check();
    return serving;
  } catch (error) {
    // Fail closed: the proxy this call created goes, by its Id; the device then has no
    // egress until the next publication. Best effort: a dead route leaves it to that one.
    await s.removeOwn(id).catch(() => undefined);
    throw error;
  }
}

export async function prepareCommand(
  s: DockerSession,
  p: DockerProfile,
  call: BoundDeviceCall<Method>,
  command: Extract<DockerWork, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
) {
  // Publication can replace the proxy. Reserve the longest possible IPv4 spelling
  // before any publication, then serialize again with the actual address at attach.
  const fields = commandFrame(command, credentials, proxyEnv("255.255.255.255"));
  checkFrameSize(
    Buffer.byteLength(canonicalJson({ ...fields, v: FRAME_V, agentDigest: p.agentDigest })),
  );
  const { address } = await publishNetwork(s, p, call, networkOf(command, p) as DockerNetwork);
  requireProof(
    typeof address === "string" && isIPv4(address),
    "The device's egress proxy has no internal IPv4 address.",
  );
  const network = await s.request("GET", `networks/${s.n.network}`);
  checkNetwork(network, s.n.network, p, true);
  requireProof(
    matchesDeviceSubnet(address, network),
    "The proxy needs a usable IPv4 address in the device's internal subnet.",
  );
  fields.network.env = proxyEnv(address);
  return fields;
}
