import { linkSignals } from "../../../linked-signal.js";
import { assertDockerStopIdentity } from "../../provider-dispatch.js";
import type { DockerStopIdentity, StopTarget, StopTransport } from "../contracts.js";
import { validate } from "./container-profile.js";
import { isGone, record, requireProof } from "./protocol.js";
import { type DockerSession, session } from "./session.js";
import {
  DOCKER_ID,
  type DockerNames,
  type DockerProfile,
  dockerNames,
  type RetirementRoute,
  STOP_SECONDS,
  type StopRoute,
  TAG_V7,
} from "./types.js";
import { killValue } from "./work.js";

type StopState = "running" | "paused" | "stopped" | "gone";
type ValidatedObligation = { kind: "shutdown" } | { kind: "kill"; tag: string };

function containerStopState(st: Record<string, unknown>): StopState {
  if (st.Paused) return "paused";
  if (st.Running) return "running";
  return "stopped";
}

function validateStopTarget(
  route: StopRoute,
  p: DockerProfile,
  target: StopTarget,
  retirement?: RetirementRoute["authorizeRetirement"],
): { expected: DockerStopIdentity; obligation: ValidatedObligation } {
  const i = p.identity;
  validate(route, p);
  requireProof(DOCKER_ID.test(i.resourceId));
  const t = target.transport;
  requireProof(
    t.kind === "docker" &&
      t.cleanupCredentialRef === route.cleanupCredentialRef &&
      target.instanceId === i.resourceId &&
      t.resourceId === i.resourceId &&
      target.provider === i.provider &&
      target.generation === i.generation &&
      target.orgId === i.orgId &&
      target.deviceId === i.deviceId &&
      t.allocationId === i.allocationId &&
      t.engineId === i.engineId &&
      t.deploymentId === i.deploymentId,
  );
  // Services are capability_missing until F1: only shutdowns and owed kills are stopped.
  const raw = target.obligation;
  // A retirement removes the instance: only a shutdown precedes it.
  requireProof(!retirement || raw.kind === "shutdown");
  let obligation: ValidatedObligation;
  if (raw.kind === "shutdown") {
    obligation = { kind: "shutdown" };
  } else {
    requireProof(raw.kind === "kill");
    const { tag, operationId, executionId } = raw;
    requireProof(TAG_V7.test(tag) && !!operationId && !!executionId);
    obligation = { kind: "kill", tag };
  }
  return {
    expected: {
      role: i.role,
      fence: i.fence,
      orgId: target.orgId,
      provider: target.provider,
      deviceId: target.deviceId,
      generation: target.generation,
      allocationId: t.allocationId,
      resourceId: t.resourceId,
      engineId: t.engineId,
      deploymentId: t.deploymentId,
    },
    obligation,
  };
}

/** Running (paused counts), stopped, or gone; the identity must be the recorded one. */
async function inspectStopState(
  s: DockerSession,
  route: StopRoute,
  p: DockerProfile,
  names: DockerNames,
  expected: DockerStopIdentity,
): Promise<StopState> {
  const info = await s.inspect();
  if (!info) return "gone";
  assertDockerStopIdentity(p.identity, expected, {
    engineId: route.engineId,
    deploymentId: route.deploymentId,
    Id: typeof info.Id === "string" ? info.Id : "",
    Config: { Labels: record(record(info.Config).Labels) },
  });
  requireProof(info.Name === `/${names.container}`);
  const st = record(info.State);
  requireProof(typeof st.Running === "boolean" && typeof st.Paused === "boolean");
  return containerStopState(st);
}

async function removeRetiredEgress(s: DockerSession, p: DockerProfile, names: DockerNames) {
  const egress = `containers/${names.egress}`;
  const found = await s.inspect(names.egress);
  if (!found) return;
  const labels = record(record(found.Config).Labels);
  requireProof(
    found.Name === `/${names.egress}` &&
      labels.owner === "kernel" &&
      labels.device === `cap-device-${p.identity.deviceId}` &&
      labels.role === "egress",
  );
  const removed = await s.request("DELETE", egress, { force: "true", v: "false" });
  requireProof(removed === null || isGone(removed));
  requireProof(isGone(await s.request("GET", `${egress}/json`)));
}

function stopAttempt(
  host: StopRoute,
  profile: DockerProfile,
  retirement?: RetirementRoute["authorizeRetirement"],
): StopTransport {
  const route = { ...host };
  const p = structuredClone(profile);
  const i = p.identity;
  return {
    async stop(target, parent, track) {
      const linked = linkSignals([parent]);
      const { signal } = linked;
      linked.deadline(10000);
      const deadline = performance.now() + 10000;
      async function run() {
        const { expected, obligation } = validateStopTarget(route, p, target, retirement);
        const names = dockerNames(i.deviceId, i.generation);
        const s = session(
          route,
          p,
          async () => {
            const proof = await route.attest(signal);
            requireProof(
              proof &&
                proof.engineId === route.engineId &&
                proof.deploymentId === route.deploymentId &&
                proof.origin === route.origin,
            );
            if (retirement) requireProof((await retirement(target, signal)) === true);
            await target.check();
            requireProof(performance.now() < deadline);
          },
          signal,
        );
        const path = `containers/${names.container}`;
        const readState = () => inspectStopState(s, route, p, names, expected);
        let now = await readState();
        if (now === "paused") {
          requireProof((await s.request("POST", `${path}/unpause`)) === null);
          now = await readState();
        }
        if (obligation.kind === "kill") {
          const { tag } = obligation;
          // The tag's root supervisor stops its whole tree and tombstones the tag; a stopped or
          // gone instance runs nothing. The host's stop proof settles it either way.
          if (now === "running") {
            const killed = killValue(await s.agent("kill", { tags: [tag] }, [tag]), [tag]);
            requireProof(
              killed.stopped.includes(tag),
              "The sandbox agent did not stop the command.",
            );
          }
          requireProof((await route.verifyStop(target, signal)) === true);
          await s.guard();
          return { target, descendantsExited: true, admissionFenced: true } as const;
        }
        if (now === "running") {
          requireProof(
            (await s.request("POST", `${path}/stop`, { t: String(STOP_SECONDS) })) === null,
          );
          now = await readState();
          if (now === "running") {
            requireProof((await s.request("POST", `${path}/kill`)) === null);
            now = await readState();
          }
        }
        requireProof(now === "stopped" || now === "gone");
        requireProof((await route.verifyStop(target, signal)) === true);
        await s.guard();
        if (retirement && now === "stopped") {
          requireProof((await s.request("DELETE", path, { v: "false" })) === null);
          requireProof(isGone(await s.request("GET", `${path}/json`)));
        }
        // The device's egress proxy goes with a retirement, before it settles (#2312 C4b):
        // idempotent (a missing one is done), so a retried retirement or a later destroy finds
        // it gone. A newer instance of the device then has no egress until its next publication
        // (fail closed).
        if (retirement) await removeRetiredEgress(s, p, names);
        return { target, descendantsExited: true, admissionFenced: true } as const;
      }
      try {
        signal.throwIfAborted();
        const timeout = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("Docker stop interrupted")), {
            once: true,
          }),
        );
        const pending = run();
        track?.(pending);
        return await Promise.race([pending, timeout]);
      } finally {
        linked.dispose();
      }
    },
  };
}

/** The stop transport by the instance's deterministic name. */
export function dockerStopTransport(route: StopRoute, profile: DockerProfile): StopTransport {
  return stopAttempt(route, profile);
}

/** Separate host-only capability. Ordinary stops cannot request retirement. Volumes are kept. */
export function retireDockerInstance(
  route: RetirementRoute,
  profile: DockerProfile,
  target: StopTarget,
  signal: AbortSignal,
) {
  return stopAttempt(route, profile, route.authorizeRetirement).stop(target, signal);
}
