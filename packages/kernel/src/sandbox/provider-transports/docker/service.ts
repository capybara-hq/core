import { checkContainer } from "./container-profile.js";
import { base64, requireProof } from "./protocol.js";
import { checkedSession } from "./session.js";
import {
  type Check,
  type DockerProfile,
  type DockerRoute,
  MAX_KILL_TAGS,
  TAG_V7,
} from "./types.js";
import { killValue } from "./work.js";

export function decodeDockerServiceBytes(value: unknown) {
  return base64(value, 64 * 1024);
}

export async function dockerServiceFrame(
  route: DockerRoute,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
  incarnation: string,
  verb: string,
  fields: Record<string, unknown>,
  ids: string[],
) {
  requireProof(
    [
      "service.ensure",
      "service.status",
      "service.stop",
      "service.open",
      "service.send",
      "service.poll",
      "service.close",
    ].includes(verb),
  );
  requireProof(ids.length === (verb === "service.status" || verb === "service.stop" ? 0 : 1));
  requireProof(
    incarnation && (fields.incarnation === undefined || fields.incarnation === incarnation),
  );
  const s = checkedSession(route, p, check, signal);
  const info = await s.inspect();
  requireProof(info && checkContainer(info, p) === "running");
  return s.agent(verb, { ...fields, incarnation }, ids);
}

/** The grant worker owns the debt. This operation cannot start or unpause the instance. */
export async function runStopDockerLaunches(
  route: DockerRoute,
  p: DockerProfile,
  tags: readonly string[],
  check: Check,
  signal: AbortSignal,
) {
  requireProof(
    tags.length > 0 &&
      tags.length <= MAX_KILL_TAGS &&
      new Set(tags).size === tags.length &&
      tags.every((t) => TAG_V7.test(t)),
  );
  const s = checkedSession(route, p, check, signal);
  const info = await s.inspect();
  requireProof(info && checkContainer(info, p) === "running");
  const result = killValue(await s.agent("kill", { tags }, tags), tags);
  requireProof(tags.every((tag) => result.stopped.includes(tag)));
}
