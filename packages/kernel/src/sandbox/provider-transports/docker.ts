import { runStopDockerLaunches } from "./docker/service.js";
import type { Check, DockerProfile, DockerRoute } from "./docker/types.js";

export { dockerContainerBody } from "./docker/container-profile.js";
export {
  dockerEgressBody,
  dockerEgressNetworkBody,
  dockerInternalNetworkBody,
} from "./docker/egress-profile.js";
export {
  canonicalJson,
  checkedDockerInput,
  DockerAgentRefusal,
  DockerTransportRefusal,
  isDockerFrameRefusal,
} from "./docker/protocol.js";
export { decodeDockerServiceBytes, dockerServiceFrame } from "./docker/service.js";
/** Exported for tests only: the transport's per-call Engine session. */
export { session as dockerSessionForTests } from "./docker/session.js";
export { dockerStopTransport, retireDockerInstance } from "./docker/stop.js";
export { dockerTransport } from "./docker/transport.js";
export {
  DOCKER_TRANSPORT_DECLARATIONS,
  DOCKER_TRANSPORT_METHODS,
  type DockerCommand,
  type DockerNetwork,
  type DockerProfile,
  type DockerRoute,
  type DockerValue,
  type DockerWork,
  dockerNames,
  dockerServiceMethods,
  MAX_CREATE_BODY,
  PIDS_LIMIT,
  STOP_SECONDS,
} from "./docker/types.js";
export { networkOf } from "./docker/work.js";

/** The grant worker owns the debt. This operation cannot start or unpause the instance. */
export async function stopDockerLaunches(
  route: DockerRoute,
  p: DockerProfile,
  tags: readonly string[],
  check: Check,
  signal: AbortSignal,
) {
  return runStopDockerLaunches(route, p, tags, check, signal);
}
