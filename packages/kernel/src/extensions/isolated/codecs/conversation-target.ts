import type {
  CodecHandleId,
  ConversationTarget,
  ConversationTargetCall,
  DevicePersonHandle,
} from "@capybara-hq/plugin-sdk";
import { type MirrorScope, withMirrorScope } from "../../../conversations/external/mirror-scope.js";
import { personOf } from "../../../device-access/person-handles.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import type { CodecInvocation, CodecScope } from "./index.js";

type Invocation = CodecInvocation<unknown, unknown>;
type Delivery = Exclude<keyof ConversationTarget, "targets">;
export type TargetDispatch =
  | { method: "targets"; args: ConversationTargetCall }
  | {
      method: Delivery;
      args: ConversationTargetCall & { conversationId: string; deviceId: string | null };
    };

/** The host supplies both the original revision fence and its current permission check. */
interface Authority {
  readonly extension: string;
  readonly signal: AbortSignal;
  readonly check: () => void;
}

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

class PersonReference {
  constructor(
    readonly method: keyof ConversationTarget,
    readonly person: DevicePersonHandle,
    readonly authority: Authority,
  ) {}
}

class MirrorReference {
  constructor(
    readonly method: Delivery | "service",
    readonly scope: MirrorScope,
  ) {}
}

function checkLive(codec: Invocation, authority: Authority): void {
  codec.remainingMs();
  if (authority.signal.aborted) refuse();
  authority.check();
}

/** Only trusted service dispatch can supply the person and the original device restriction. */
export function issueTargetHandles(
  codec: Invocation,
  authority: Authority,
  dispatch: TargetDispatch,
): {
  person: CodecHandleId;
  mirror?: CodecHandleId;
} {
  const lane = codec.laneScope();
  const { orgId, accountId, person, signal } = dispatch.args;
  const owner = personOf(person);
  if (
    !owner ||
    owner.orgId !== orgId ||
    owner.accountId !== accountId ||
    lane.mode !== "org" ||
    lane.orgId !== orgId ||
    lane.role !== (dispatch.method === "targets" ? "api" : "worker") ||
    (dispatch.method !== "targets" &&
      (owner.deviceId !== dispatch.args.deviceId || !dispatch.args.conversationId))
  )
    refuse();
  const check = () => {
    checkLive(codec, authority);
    if (signal.aborted || personOf(person) !== owner) refuse();
  };
  check();
  const id = codec.issueHandle(
    new PersonReference(dispatch.method, person, { extension: authority.extension, signal, check }),
  );
  if (dispatch.method === "targets" || dispatch.method === "deleted") return { person: id };
  const { conversationId, deviceId } = dispatch.args;
  return {
    person: id,
    mirror: codec.issueHandle(
      new MirrorReference(dispatch.method, {
        extension: authority.extension,
        orgId,
        accountId,
        conversationId,
        deviceId,
        signal: codec.signal,
        check,
      }),
    ),
  };
}

/** For the device-access broker only. Personal ownership must still be checked by that action. */
export function resolveTargetPerson(
  codec: Invocation,
  requester: CodecScope,
  extension: string,
  method: keyof ConversationTarget,
  id: string,
  deviceId: string,
): DevicePersonHandle {
  const ref = codec.resolveHandle(id, requester);
  if (
    !(ref instanceof PersonReference) ||
    ref.method !== method ||
    ref.authority.extension !== extension ||
    !deviceId
  )
    refuse();
  ref.authority.check();
  const owner = personOf(ref.person);
  if (!owner || (owner.deviceId !== undefined && owner.deviceId !== deviceId)) refuse();
  return ref.person;
}

/** A service event has its own authenticated dispatch, independent of any earlier target call.
 * The mirror backend checks the live conversation row against this owner and device on every use.
 */
export function issueServiceMirror(
  codec: Invocation,
  authority: Authority,
  binding: { orgId: string; accountId: string; deviceId: string; conversationId: string },
): CodecHandleId {
  const lane = codec.laneScope();
  if (
    lane.mode !== "org" ||
    lane.orgId !== binding.orgId ||
    !binding.deviceId ||
    !binding.accountId ||
    !binding.conversationId
  )
    refuse();
  const check = () => checkLive(codec, authority);
  check();
  return codec.issueHandle(
    new MirrorReference("service", {
      ...binding,
      extension: authority.extension,
      signal: codec.signal,
      check,
    }),
  );
}

export function runTargetMirror<T>(
  codec: Invocation,
  requester: CodecScope,
  extension: string,
  method: Delivery | "service",
  id: string,
  run: () => T,
): T {
  const ref = codec.resolveHandle(id, requester);
  if (
    !(ref instanceof MirrorReference) ||
    ref.method !== method ||
    ref.scope.extension !== extension
  )
    refuse();
  ref.scope.check();
  return withMirrorScope(ref.scope, run);
}

/** Child-side mapping belongs to one invocation. A copied or retained facade has no authority. */
export function targetPersonFacade(id: CodecHandleId, signal: AbortSignal) {
  const person: DevicePersonHandle = Object.freeze({ kind: "device-person" });
  return {
    person,
    reference(candidate: DevicePersonHandle): CodecHandleId {
      if (signal.aborted || candidate !== person) refuse();
      return id;
    },
  };
}
