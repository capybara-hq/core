import {
  type ConversationTarget,
  type LocalTargetReadCall,
  parseLocalCommandCatalogObservation,
  parseLocalGoalObservation,
} from "@capybara-hq/plugin-sdk";
import { type LocalReadMethod, localReadOf } from "../../../device-access/local-read-person.js";
import type { ChildCallback } from "../child-protocol.js";
import { type CodecInvocation, codecValue } from "../codecs/index.js";
import {
  LOCAL_READ_BYTES,
  localReadFields,
  parseBytes,
  targetCodec,
} from "../codecs/target-wire.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import type { SendFn } from "./types.js";

function readReply<T>(
  value: unknown,
  codec: CodecInvocation<unknown, unknown>,
  parse: (value: unknown) => T | undefined,
): T {
  const bytes = codec.sink?.take();
  if (!bytes || bytes.length !== value || bytes.length > LOCAL_READ_BYTES || codec.sink?.overloaded)
    throw new IsolatedRpcError("invalid");
  try {
    const result = parse(parseBytes(bytes));
    if (result !== undefined) return result;
  } catch {
    // Never reflect parser diagnostics that could include objective text.
  }
  throw new IsolatedRpcError("invalid");
}

export function bindLocalReads(
  descriptor: Extract<ChildCallback, { kind: "conversation-target" }>,
  send: SendFn,
  extension: string,
): Pick<ConversationTarget, "readLocalCommands" | "readLocalGoal"> {
  async function invoke<T>(
    method: LocalReadMethod,
    args: LocalTargetReadCall,
    parse: (value: unknown) => T | undefined,
  ) {
    const { person, signal, config } = args;
    const check = () => {
      const scope = localReadOf(person);
      if (
        !scope ||
        scope.method !== method ||
        scope.extension !== extension ||
        scope.signal !== signal ||
        scope.signal !== args.signal ||
        args.person !== person ||
        scope.orgId !== args.orgId ||
        scope.accountId !== args.accountId ||
        scope.deviceId !== args.deviceId ||
        scope.conversationId !== args.conversationId
      )
        throw new IsolatedRpcError("refused");
      return scope;
    };
    const { orgId, accountId, deviceId, conversationId } = check();
    const fields = codecValue(localReadFields, { orgId, accountId, deviceId, conversationId });
    const checkLane = (codec: CodecInvocation<unknown, unknown>) => {
      check();
      const lane = codec.laneScope();
      if (lane.mode !== "org" || lane.role !== "api" || lane.orgId !== orgId)
        throw new IsolatedRpcError("refused");
    };
    return send<T>(
      `conversation-target.${method}`,
      (codec) => {
        checkLane(codec);
        return [fields];
      },
      { orgId, config, signal },
      {
        exchange: { localRead: check },
        codecCall: {
          point: targetCodec.point,
          method,
          roles: ["api"],
          admission: { accountId, conversationId },
          sinkBytes: LOCAL_READ_BYTES,
        },
        finish: (value, codec) => {
          checkLane(codec);
          return readReply(value, codec, parse);
        },
      },
    );
  }
  return {
    ...(descriptor.readLocalCommands && {
      readLocalCommands: (args) =>
        invoke("readLocalCommands", args, parseLocalCommandCatalogObservation),
    }),
    ...(descriptor.readLocalGoal && {
      readLocalGoal: (args) => invoke("readLocalGoal", args, parseLocalGoalObservation),
    }),
  };
}
