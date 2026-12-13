import { expect, it, vi } from "vitest";
import { mirrorScope } from "../../src/conversations/external/mirror-scope.js";
import { issuePersonHandle, revokePersonHandle } from "../../src/device-access/person-handles.js";
import {
  issueServiceMirror,
  issueTargetHandles,
  resolveTargetPerson,
  runTargetMirror,
  targetPersonFacade,
} from "../../src/extensions/isolated/codecs/conversation-target.js";
import { CodecInvocation, type CodecScope } from "../../src/extensions/isolated/codecs/index.js";

function setup(role: CodecScope["role"] = "worker", deviceId: string | null = "d") {
  const lane: CodecScope = {
    role,
    invocation: "inv",
    lane: "lane",
    orgId: "org",
    mode: "org",
    revision: "rev",
  };
  const codec = new CodecInvocation<unknown, unknown>(lane, {
    parentDeadline: performance.now() + 10000,
    maxTimeoutMs: 10000,
    maxReferences: 4,
  });
  const revoked = new AbortController();
  const authority = { extension: "ext", signal: revoked.signal, check: vi.fn() };
  const args = {
    orgId: "org",
    accountId: "owner",
    conversationId: "c",
    deviceId,
    config: {},
    signal: codec.signal,
    person: issuePersonHandle("org", "owner", deviceId),
  };
  return { lane, codec, authority, args, revoked };
}

it("accepts only the bound lane, revision, invocation, extension, device and reference kind", () => {
  const { codec, lane, authority, args, revoked } = setup();
  const { person, mirror } = issueTargetHandles(codec, authority, { method: "start", args });
  const resolve = (scope = lane, id: string = person, device = "d", ext = "ext") =>
    resolveTargetPerson(codec, scope, ext, "start", id, device);
  expect(resolve()).toBe(args.person);
  expect(() => resolveTargetPerson(codec, lane, "ext", "send", person, "d")).toThrow();
  expect(() => runTargetMirror(codec, lane, "ext", "send", mirror ?? "", () => {})).toThrow();
  for (const wrong of [
    { orgId: "else" },
    { revision: "old" },
    { lane: "other" },
    { invocation: "previous" },
    { role: "gateway" as const },
  ]) {
    expect(() => resolve({ ...lane, ...wrong })).toThrow();
  }
  expect(() => resolve(lane, "unknown")).toThrow();
  expect(() => resolve(lane, mirror)).toThrow();
  expect(() => resolve(lane, person, "another")).toThrow();
  expect(() => resolve(lane, person, "d", "other")).toThrow();
  const read = () => mirrorScope("ext", "org", "c");
  expect(() => runTargetMirror(codec, lane, "ext", "start", person, read)).toThrow();
  expect(runTargetMirror(codec, lane, "ext", "start", mirror ?? "", read)).toMatchObject({
    accountId: "owner",
    deviceId: "d",
  });
  expect(read()).toBeUndefined();
  const sibling = setup();
  expect(() =>
    resolveTargetPerson(sibling.codec, sibling.lane, "ext", "start", person, "d"),
  ).toThrow();
  sibling.codec.close();
  revoked.abort();
  expect(() => resolve()).toThrow();
  expect(() => runTargetMirror(codec, lane, "ext", "start", mirror ?? "", read)).toThrow();
  codec.close();
});

it("preserves a selected device on targets and invalidates both the facade and original", () => {
  const { codec, lane, authority, args } = setup("api");
  const { person, mirror } = issueTargetHandles(codec, authority, { method: "targets", args });
  expect(mirror).toBeUndefined();
  const facade = targetPersonFacade(person, codec.signal);
  expect(facade.reference(facade.person)).toBe(person);
  expect(() => facade.reference({ ...facade.person })).toThrow();
  expect(() => resolveTargetPerson(codec, lane, "ext", "targets", person, "other")).toThrow();
  revokePersonHandle(args.person);
  expect(() => resolveTargetPerson(codec, lane, "ext", "targets", person, "d")).toThrow();
  codec.complete();
  expect(() => facade.reference(facade.person)).toThrow();
});

it("distinguishes account scope from a null device and never mirrors deleted calls", () => {
  const api = setup("api");
  const owner = issuePersonHandle("org", "owner");
  const account = issueTargetHandles(api.codec, api.authority, {
    method: "targets",
    args: { ...api.args, person: owner },
  });
  expect(
    resolveTargetPerson(api.codec, api.lane, "ext", "targets", account.person, "another"),
  ).toBe(owner);
  api.codec.close();
  const { codec, lane, authority, args } = setup("worker", null);
  const deleted = issueTargetHandles(codec, authority, { method: "deleted", args });
  expect(deleted.mirror).toBeUndefined();
  expect(() => resolveTargetPerson(codec, lane, "ext", "deleted", deleted.person, "d")).toThrow();
  expect(() =>
    issueTargetHandles(codec, authority, { method: "send", args: { ...args, deviceId: "d" } }),
  ).toThrow();
  codec.close();
});

it("scopes a later service callback independently and refuses it after cancellation", () => {
  const { codec, lane, authority } = setup("gateway");
  const id = issueServiceMirror(codec, authority, {
    orgId: "org",
    accountId: "owner",
    deviceId: "d",
    conversationId: "c",
  });
  const run = () =>
    runTargetMirror(codec, lane, "ext", "service", id, () => mirrorScope("ext", "org", "c"));
  expect(run()?.accountId).toBe("owner");
  codec.close();
  expect(run).toThrow();
});
