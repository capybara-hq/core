import { GuardRefusal } from "../device-engine-guard/reasons.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import { type EngineRouteReason, refuseRoute } from "./refusal.js";

/** An attest answer is a few hundred bytes; anything near this is not one. */
export const MAX_ATTEST_ANSWER = 4 * 1024;

export type EngineMode = "paired" | "device-only";
export type EngineRuntime = "runsc" | "runc";

/** The guard's attest answer after the strict parse. Every fact is true only when it said true. */
export interface AttestAnswer {
  engineTag: string;
  deploymentId: string;
  mode: EngineMode;
  peerDistinct: boolean;
  peerSharedRunsc?: true;
  seccomp: boolean;
  apparmor: boolean;
  cgroupV2: boolean;
  runsc: boolean;
  userns: boolean;
  images: { sandbox: boolean; egress: boolean };
  /**
   * The guard runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS. Only an explicit false reads
   * as off, so a missing or malformed value can only refuse.
   */
  allowMissingSourceForTests: boolean;
}

const TAG = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FACTS = ["peerDistinct", "seccomp", "apparmor", "cgroupV2", "runsc", "userns"] as const;
const KEYS = new Set<string>([
  "peerSharedRunsc",
  "engineTag",
  "deploymentId",
  "mode",
  "images",
  "allowMissingSourceForTests",
  ...FACTS,
]);

/**
 * The strict parse of the guard's answer: the guard's own JSON rules (bounded size, valid UTF-8,
 * no duplicate or case-conflicting key), an object with only the known keys, and a well-formed
 * tag, deployment ID and mode. AppArmor must be explicit because false can qualify on a shared
 * Engine. Other positive facts count only when explicitly true.
 */
export function parseAttestAnswer(body: Buffer): AttestAnswer {
  let value: unknown;
  try {
    value = parseStrictJson(body, MAX_ATTEST_ANSWER);
  } catch (error) {
    if (error instanceof GuardRefusal) refuseRoute("answer_invalid");
    throw error;
  }
  if (!isStrictObject(value)) refuseRoute("answer_invalid");
  if (Object.keys(value).some((key) => !KEYS.has(key))) refuseRoute("answer_invalid");
  const { engineTag, deploymentId, mode } = value;
  if (typeof engineTag !== "string" || !TAG.test(engineTag)) refuseRoute("answer_invalid");
  if (typeof deploymentId !== "string" || !UUID.test(deploymentId)) refuseRoute("answer_invalid");
  if (mode !== "paired" && mode !== "device-only") refuseRoute("answer_invalid");
  if (
    value.peerSharedRunsc !== undefined &&
    (value.peerSharedRunsc !== true || mode !== "paired" || value.peerDistinct !== false)
  )
    refuseRoute("answer_invalid");
  if (typeof value.apparmor !== "boolean") refuseRoute("answer_invalid");
  const images = isStrictObject(value.images) ? value.images : {};
  const fact = (name: (typeof FACTS)[number]) => value[name] === true;
  return {
    engineTag,
    deploymentId,
    mode,
    peerDistinct: fact("peerDistinct"),
    ...(value.peerSharedRunsc === true && { peerSharedRunsc: true }),
    seccomp: fact("seccomp"),
    apparmor: value.apparmor,
    cgroupV2: fact("cgroupV2"),
    runsc: fact("runsc"),
    userns: fact("userns"),
    images: { sandbox: images.sandbox === true, egress: images.egress === true },
    allowMissingSourceForTests: value.allowMissingSourceForTests !== false,
  };
}

/**
 * A guard that accepts requests without HAProxy's source header is a test guard: refused unless the
 * kernel's own test seam (`DEVICE_ENGINE_TEST_SOURCE`, never config) accepts it.
 */
export function testSourceRefusal(
  answer: AttestAnswer,
  acceptTestSource: (() => boolean) | undefined,
): EngineRouteReason | undefined {
  if (!answer.allowMissingSourceForTests) return undefined;
  return acceptTestSource?.() === true ? undefined : "test_source_flag";
}

/** What a placement requires of the Engine (spec §2.3 "Mode", §2.6 "Runtime", S7 (b)). */
export interface EngineRequirement {
  mode: EngineMode;
  runtime: EngineRuntime;
}

type PlacementFacts = Pick<
  AttestAnswer,
  "mode" | "seccomp" | "apparmor" | "cgroupV2" | "peerDistinct" | "peerSharedRunsc" | "runsc"
>;

/** Only a freshly authenticated shared runsc placement can use an explicit negative fact. */
export function requiredFactsRefusal(
  answer: PlacementFacts,
  required: EngineRequirement,
): EngineRouteReason | undefined {
  if (answer.seccomp !== true || answer.cgroupV2 !== true) return "facts_missing";
  const shared =
    required.mode === "paired" &&
    required.runtime === "runsc" &&
    answer.mode === "paired" &&
    answer.peerDistinct === false &&
    answer.peerSharedRunsc === true;
  if (answer.apparmor !== true && !(answer.apparmor === false && shared && answer.runsc === true))
    return "facts_missing";
  if (answer.mode !== required.mode) return "mode_mismatch";
  if (
    required.mode === "paired" &&
    !(shared || (answer.peerDistinct === true && answer.peerSharedRunsc === undefined))
  )
    return "peer_unverified";
  if (required.runtime === "runsc" && answer.runsc !== true) return "runsc_missing";
  return undefined;
}

/** Enrollment measures identity only. Never infer the minimum for the exception from the answer. */
export function deviceEngineEnrollmentRefusal(
  answer: PlacementFacts & Pick<AttestAnswer, "allowMissingSourceForTests">,
): EngineRouteReason | undefined {
  if (answer.allowMissingSourceForTests !== false) return "test_source_flag";
  if (answer.apparmor !== true || answer.peerSharedRunsc !== undefined)
    return requiredFactsRefusal(answer, { mode: "paired", runtime: "runsc" });
  if (answer.seccomp !== true || answer.cgroupV2 !== true) return "facts_missing";
  if (answer.mode === "paired" && answer.peerDistinct !== true) return "peer_unverified";
  return undefined;
}

/** Both pinned images (sandbox and egress) are present on the measured Engine. */
export function imagesReady(answer: AttestAnswer): boolean {
  return answer.images.sandbox && answer.images.egress;
}
