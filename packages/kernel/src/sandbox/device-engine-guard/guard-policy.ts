import {
  checkCreateFields,
  checkExecCreate,
  checkVolumeCreate,
  DEFAULT_SANDBOX_MAXIMA,
  DEVICE_NETWORK,
  deviceOfContainer,
  type SandboxMaxima,
} from "./create-body.js";
import {
  deriveEngineKeys,
  engineTag,
  engineVersionSupported,
  parseEngineInfo,
  readEngineKey,
} from "./engine-identity.js";
import {
  DEVICE_ENGINE_API,
  type EngineConnection,
  engineCall,
  MAX_JSON_RESPONSE,
} from "./engine-wire.js";
import { hasKernelProfile } from "./networks.js";
import { verifyDistinctPeer } from "./peer.js";
import { refuse } from "./reasons.js";
import { CAP_NAME, CONTAINER_ID, type matchRoute } from "./routes.js";
import { isStrictObject, jsonField, parseStrictJson } from "./strict-json.js";

/** Request bodies are JSON with Content-Length, at most 32 KiB (spec §6, as the ACL). */
export const MAX_REQUEST_BODY = 32 * 1024;

export interface GuardPolicyConfig {
  paired: boolean;
  pinned: readonly string[];
  egressImage: string;
  egressNetwork: string;
  volumeDriver: string | undefined;
  maxima: SandboxMaxima | undefined;
}

export interface MeasureOptions {
  keyPath: string;
  deploymentId: string;
  images: { sandbox: string; egress: string };
  probeSocket: string | undefined;
  probeMs: number;
  allowMissingSourceForTests: boolean | undefined;
}

export function strictBody(body: Buffer): unknown {
  try {
    return parseStrictJson(body, MAX_REQUEST_BODY);
  } catch {
    refuse("body_invalid");
  }
}

export async function measureEngine(engine: EngineConnection, options: MeasureOptions) {
  const keys = deriveEngineKeys(await readEngineKey(options.keyPath));
  const info = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/info`);
  if (info.status !== 200) refuse("info_invalid");
  const { id, facts, version } = parseEngineInfo(info.body);
  // An older Engine forwards an internal-only container's DNS past the egress proxy (C4b).
  if (!engineVersionSupported(version)) refuse("engine_too_old");
  // The daemon defaults every placement needs refuse here, so they can never read as ok. The
  // runtime (runsc or userns, by S7 and placement) and the pinned images (pulled through this
  // guard) are reported for the kernel route, which must refuse on a false one (C3).
  if (!facts.seccomp || !facts.apparmor || !facts.cgroupV2) refuse("facts_missing");
  const present = async (ref: string) => {
    const image = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/images/${ref}/json`);
    if (image.status === 404) return false;
    if (image.status !== 200) refuse("image_invalid");
    const digests = jsonField(parseStrictJson(image.body, MAX_JSON_RESPONSE), "RepoDigests");
    if (!Array.isArray(digests)) refuse("image_invalid");
    return digests.includes(ref);
  };
  const images = {
    sandbox: await present(options.images.sandbox),
    egress: await present(options.images.egress),
  };
  const tag = engineTag(keys.cmp, id);
  if (options.probeSocket !== undefined)
    await verifyDistinctPeer(options.probeSocket, keys, tag, options.probeMs);
  return {
    engineTag: tag.toString("hex"),
    deploymentId: options.deploymentId,
    mode: options.probeSocket === undefined ? "device-only" : "paired",
    ...(options.probeSocket !== undefined && { peerDistinct: true }),
    ...facts,
    images,
    // The kernel refuses a guard with the test-only opt-out outside its test config.
    allowMissingSourceForTests: options.allowMissingSourceForTests === true,
  };
}

/** A network the create attaches to: inspected on the held connection, kernel profile only. */
async function checkNetwork(engine: EngineConnection, name: string, egressNetwork: string) {
  if (!CAP_NAME.test(name)) refuse("network_refused");
  const found = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/networks/${name}`);
  if (found.status !== 200) refuse("network_refused");
  let network: unknown;
  try {
    network = parseStrictJson(found.body, MAX_JSON_RESPONSE);
  } catch {
    refuse("network_refused");
  }
  // The exact name asked for: an ID prefix never stands in for a name.
  if (
    jsonField(network, "Name") !== name ||
    !hasKernelProfile(network, name, egressNetwork, "inspect")
  )
    refuse("network_refused");
}

function collectCreateNetworks(create: Record<string, unknown>, mode: string): Set<string> {
  const names = new Set<string>(mode === "none" ? [] : [mode]);
  const networking = jsonField(create, "NetworkingConfig");
  if (networking === undefined || networking === null) return names;
  if (!isStrictObject(networking)) refuse("body_invalid");
  const endpoints = jsonField(networking, "EndpointsConfig");
  if (endpoints === undefined || endpoints === null) return names;
  if (!isStrictObject(endpoints)) refuse("body_invalid");
  for (const endpointName of Object.keys(endpoints)) names.add(endpointName);
  return names;
}

/** S3: every network a create names must be the kernel's and not Compose's. */
async function checkCreate(
  engine: EngineConnection,
  body: Buffer,
  name: string,
  policy: GuardPolicyConfig,
) {
  const create = strictBody(body);
  if (!isStrictObject(create)) refuse("body_invalid");
  const hostConfig = jsonField(create, "HostConfig");
  if (!isStrictObject(hostConfig)) refuse("create_refused");
  const image = jsonField(create, "Image");
  const mode = jsonField(hostConfig, "NetworkMode");
  // No NetworkMode means the default network; `container:` shares another namespace.
  if (typeof mode !== "string" || (mode !== "none" && !CAP_NAME.test(mode)))
    refuse("network_refused");
  // The field allowlist, then the runtime and the pinned image: in paired mode (isolated
  // placement) only runsc, so the guard holds even if a route reads a false fact as ok.
  checkCreateFields(create, {
    paired: policy.paired,
    images: policy.pinned,
    egressImage: policy.egressImage,
    name,
    maxima: policy.maxima ?? DEFAULT_SANDBOX_MAXIMA,
  });
  const names = collectCreateNetworks(create, mode);
  // Networks are scoped by the create's name, as its mounts are (C4b): a device's instance
  // joins only its device's internal network, the device's egress proxy that network and the
  // egress network, and any other name no network at all.
  const owner = deviceOfContainer(name);
  const internal = owner && `cap-device-${owner.device}-net`;
  for (const network of names)
    if (
      owner === undefined ||
      (network !== internal && !(owner.kind === "egress" && network === policy.egressNetwork))
    )
      refuse("network_refused");
  if (owner?.kind === "egress" && (mode !== policy.egressNetwork || image !== policy.egressImage))
    refuse("network_refused");
  // Only the egress proxy joins the egress network; anything else there skips the proxy.
  if (names.has(policy.egressNetwork) && image !== policy.egressImage) refuse("image_refused");
  for (const network of names) await checkNetwork(engine, network, policy.egressNetwork);
}

/**
 * A removal by container Id (C4b, review M1): forwarded only for a device's egress proxy on the
 * pinned egress image, inspected by that exact Id on the held connection. An Id that is already
 * gone is forwarded too: a full Id names one container for its lifetime, so the Engine's 404 is
 * the answer and nothing else can be removed.
 */
async function checkEgressRemove(engine: EngineConnection, path: string, egressImage: string) {
  const id = path.slice(`${DEVICE_ENGINE_API}/containers/`.length);
  if (!CONTAINER_ID.test(id)) refuse("request_refused");
  const found = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/containers/${id}/json`);
  if (found.status === 404) return;
  if (found.status !== 200) refuse("request_refused");
  let container: unknown;
  try {
    container = parseStrictJson(found.body, MAX_JSON_RESPONSE);
  } catch {
    refuse("request_refused");
  }
  const name = jsonField(container, "Name");
  const config = jsonField(container, "Config");
  if (
    jsonField(container, "Id") !== id ||
    typeof name !== "string" ||
    !name.startsWith("/") ||
    deviceOfContainer(name.slice(1))?.kind !== "egress" ||
    !isStrictObject(config) ||
    jsonField(config, "Image") !== egressImage
  )
    refuse("request_refused");
}

/** The bodies the guard decides on itself: strict JSON, then the per-route rule. */
export async function checkBody(
  engine: EngineConnection,
  { kind, path, query }: ReturnType<typeof matchRoute>,
  body: Buffer,
  policy: GuardPolicyConfig,
) {
  if (kind === "egress-remove") {
    if (body.length > 0) refuse("body_invalid");
    return checkEgressRemove(engine, path, policy.egressImage);
  }
  if (kind === "plain" || kind === "image-pull") {
    if (body.length > 0) refuse("body_invalid");
    // Device-only mode pins images too: a pull names exactly one of the pinned references.
    if (kind === "image-pull" && !policy.pinned.includes(query.get("fromImage") ?? ""))
      refuse("image_refused");
    return;
  }
  if (kind === "container-create")
    return checkCreate(engine, body, query.get("name") ?? "", policy);
  const parsed = strictBody(body);
  if (!isStrictObject(parsed)) refuse("body_invalid");
  if (kind === "network-create") {
    const name = jsonField(parsed, "Name");
    // Only a device's internal network or the one egress network (C4b).
    if (
      typeof name !== "string" ||
      (!DEVICE_NETWORK.test(name) && name !== policy.egressNetwork) ||
      !hasKernelProfile(parsed, name, policy.egressNetwork, "create")
    )
      refuse("network_refused");
  }
  if (kind === "volume-create") checkVolumeCreate(parsed, policy.volumeDriver);
  if (kind === "exec-create") checkExecCreate(parsed);
  // A plain exec start hijacks the connection unless detached; only the upgrade path attaches.
  if (kind === "exec-start" && jsonField(parsed, "Detach") !== true) refuse("request_refused");
}
