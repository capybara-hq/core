import { FileSystemGoneError } from "@capybara-hq/plugin-sdk";
import { AGENT_ENTRY } from "../../device-engine-guard/create-body.js";
import { validate, volumeLabels } from "./container-profile.js";
import {
  agentResult,
  empty,
  exactKeys,
  isGone,
  record,
  requestFrame,
  requireProof,
  same,
} from "./protocol.js";
import {
  API,
  type Check,
  CONTRACT,
  DOCKER_ID,
  type DockerProfile,
  type DockerRoute,
  dockerNames,
  FRAME_V,
  TAG_V7,
  UUID_V4,
  VOLUME_ROLES,
  type VolumeRole,
} from "./types.js";

function wireHeaders(body?: object, auth?: string): Record<string, string> {
  if (auth) return { "X-Registry-Auth": auth };
  if (body) return { "Content-Type": "application/json" };
  return {};
}

export function session(
  route: Pick<DockerRoute, "origin" | "send"> & Partial<Pick<DockerRoute, "attach">>,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
  attested: Check = check,
) {
  const i = p.identity;
  const n = dockerNames(i.deviceId, i.generation);
  async function guard() {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  }
  function wire(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string>,
    body?: object,
    auth?: string,
  ) {
    return JSON.stringify({
      origin: route.origin,
      method,
      path: `${API}/${path}`,
      query,
      headers: wireHeaders(body, auth),
      ...(body && { body }),
    });
  }
  /**
   * One Engine request with the call's check (attest and lease) before and after it. Keep both:
   * publishNetwork()'s explicit lease checks are only sound because every step passes through here.
   */
  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string> = {},
    body?: () => object,
    auth?: () => string,
  ) {
    // Sent, and its answer known, before the trailing check: a create this call made is
    // remembered even when that check then fails (the lease was lost meanwhile).
    const result = await sendChecked(method, path, query, body, auth);
    await guard();
    return result;
  }
  async function sendChecked(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string>,
    body?: () => object,
    auth?: () => string,
  ) {
    await guard();
    const result = await route.send(wire(method, path, query, body?.(), auth?.()), signal);
    // A strictly parsed answer has no prototype: read the own field only.
    const id =
      typeof result === "object" && result !== null && Object.hasOwn(result, "Id")
        ? (result as { Id?: unknown }).Id
        : undefined;
    if (
      method === "POST" &&
      path === "containers/create" &&
      query.name === n.egress &&
      typeof id === "string" &&
      DOCKER_ID.test(id)
    )
      createdEgress.add(id);
    return result;
  }
  /** The Ids of this device's egress proxy that this call's own creates answered (C4b). */
  const createdEgress = new Set<string>();
  /**
   * Removes a container this call created, by its Id, on an attested Engine but without the
   * lease: a call that lost its lease still takes back what it made (fail closed), and a full Id
   * can name nothing a newer holder created.
   */
  async function removeOwn(id: string) {
    // Only what this call itself created for its own device's proxy: never an Id an earlier
    // call, another call or another device's create returned, nor one this call only inspected.
    requireProof(DOCKER_ID.test(id) && createdEgress.has(id));
    signal.throwIfAborted();
    await attested();
    const removed = await route.send(
      wire("DELETE", `containers/${id}`, { force: "true", v: "false" }),
      signal,
    );
    createdEgress.delete(id);
    return removed;
  }
  /** The container by its deterministic name; undefined when the Engine has none. */
  async function inspect(name: string = n.container): Promise<Record<string, unknown> | undefined> {
    const value = await request("GET", `containers/${name}/json`);
    return isGone(value) ? undefined : record(value);
  }
  function verifyVolume(role: VolumeRole, value: unknown) {
    const v = record(value);
    requireProof(
      v.Name === n.volumes[role] &&
        v.Driver === (p.volumeDriver ?? "local") &&
        same(v.Labels, volumeLabels(p, role)) &&
        (p.volumeDriver === undefined
          ? empty(v.Options)
          : same(v.Options, { size: `${p.fileSystem.diskMb ?? p.diskMb}M` })),
    );
  }
  /** Every volume of the file system, checked; FileSystemGoneError when one is missing. */
  async function volumes() {
    for (const role of VOLUME_ROLES) {
      const value = await request("GET", `volumes/${n.volumes[role]}`);
      if (isGone(value))
        throw new FileSystemGoneError(`The device's file system is gone (${role} volume missing).`);
      verifyVolume(role, value);
    }
  }
  /**
   * One short attached exec of the agent as root (spec §2.4, §2.7): the exec is created and its
   * inspect checked against the exact command before the start, which carries the one frame.
   */
  async function agent(
    sub: string,
    fields: Record<string, unknown> = {},
    ids: readonly string[] = [],
  ) {
    // The identity is read live: a create binds its resource ID before the first agent call.
    const resourceId = p.identity.resourceId;
    requireProof(route.attach && DOCKER_ID.test(resourceId));
    // argv carries only opaque IDs (command tags); everything else travels in the frame
    const relay = ["service.open", "service.send", "service.poll", "service.close"].includes(sub);
    requireProof(
      (!relay || ids.length === 1) &&
        ids.every((id) => typeof id === "string" && (relay ? UUID_V4 : TAG_V7).test(id)),
    );
    // A frame with credentials is serialized here, right before its exchange, and never kept.
    const frame = requestFrame({
      ...fields,
      v: FRAME_V,
      agentDigest: p.agentDigest,
    });
    try {
      const created = exactKeys(
        await request("POST", `containers/${n.container}/exec`, {}, () => ({
          Cmd: [AGENT_ENTRY, sub, ...ids],
          User: "0",
          WorkingDir: "/",
          Env: [],
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Privileged: false,
        })),
        ["Id"],
      );
      const id = created.Id;
      requireProof(typeof id === "string" && DOCKER_ID.test(id));
      const inspected = record(await request("GET", `exec/${id}/json`));
      requireProof(
        inspected.ID === id &&
          inspected.ContainerID === resourceId &&
          inspected.Running === false &&
          inspected.OpenStdin === true &&
          same(inspected.ProcessConfig, {
            tty: false,
            entrypoint: AGENT_ENTRY,
            arguments: [sub, ...ids],
            privileged: false,
            user: "0",
          }),
      );
      await guard();
      const start = JSON.stringify({
        origin: route.origin,
        method: "POST",
        path: `${API}/exec/${id}/start`,
        query: {},
        headers: { "Content-Type": "application/json" },
        body: { Detach: false, Tty: false },
      });
      const stdout = await route.attach(start, frame, signal);
      // The tunnel ended its connection: this attest is the next connection's first exchange.
      await guard();
      return agentResult(sub, stdout);
    } finally {
      frame.fill(0);
    }
  }
  /**
   * Every new incarnation, before any work (spec §2.4, §5): `settle` makes the incarnation and
   * keeps only the live tags, `harden` locks it down, `version` proves the pinned tree.
   */
  async function prepare(live: readonly string[]) {
    const settled = exactKeys(await agent("settle", { now: Date.now(), live: [...live] }), [
      "incarnation",
      "swept",
    ]);
    requireProof(
      typeof settled.incarnation === "string" &&
        settled.incarnation.length > 0 &&
        Number.isSafeInteger(settled.swept),
    );
    const hardened = exactKeys(await agent("harden"), ["hardened", "incarnation"]);
    requireProof(hardened.hardened === true && hardened.incarnation === settled.incarnation);
    const version = exactKeys(await agent("version"), [
      "contract",
      "treeSha256",
      "ptraceScope",
      "workspaceChecked",
    ]);
    requireProof(
      version.contract === CONTRACT &&
        version.treeSha256 === p.agentDigest &&
        version.workspaceChecked === true &&
        (version.ptraceScope === "absent" ||
          (Number.isSafeInteger(version.ptraceScope) && (version.ptraceScope as number) >= 1)),
      "The sandbox agent does not match the pinned version.",
    );
    return settled.incarnation;
  }
  return { n, request, removeOwn, inspect, verifyVolume, volumes, agent, prepare, guard };
}

export type DockerSession = ReturnType<typeof session>;

export function checkedSession(
  route: DockerRoute,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
) {
  validate(route, p);
  requireProof(DOCKER_ID.test(p.identity.resourceId));
  return session(
    route,
    p,
    async () => {
      await check();
      const proof = await route.attest(signal);
      requireProof(
        proof.engineId === p.identity.engineId &&
          proof.deploymentId === p.identity.deploymentId &&
          proof.origin === route.origin &&
          proof.runtime === p.runtime &&
          proof.image === p.image,
      );
      await check();
    },
    signal,
  );
}
