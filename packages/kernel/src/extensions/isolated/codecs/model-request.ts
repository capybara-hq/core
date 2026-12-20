import {
  MEDIA_LIMITS,
  type ModelInfo,
  type ModelRequest,
  validateMediaBlock,
} from "@capybara-hq/plugin-sdk";
import { REQUEST_MEDIA_BYTES_MAX } from "../../../config/schema.js";
import type { StreamConsumer } from "../rpc-stream.js";
import { checkModelCancellation } from "./model-cancellation.js";
import { modelChat } from "./model-chat.js";
import { type ModelDiagnostic, noteModelFailure } from "./model-diagnostic.js";
import { modelError } from "./model-events.js";
import type { ModelInputs } from "./model-input.js";
import {
  inlineEmbedding,
  type ModelResultCall,
  readInlineEmbedding,
  readModelResult,
  validBase64,
} from "./model-results.js";

interface Dispatch {
  diagnostic?: ModelDiagnostic;
  confirm?(): Promise<void>;
  close?(commit?: boolean): Promise<void>;
  inputs: ModelInputs;
  signal: AbortSignal;
  deadline: number;
  send(input: unknown, signal: AbortSignal, stream?: StreamConsumer): Promise<unknown>;
}

function invalid(): never {
  throw modelError("invalid_request");
}

/** Check the kernel's already resolved request without rebuilding or reordering history. */
export function chatRequest(
  request: ModelRequest,
  info: ModelInfo,
  mediaBytes: number,
  idleMs: number,
  dispatch: Dispatch,
) {
  return modelChat(
    dispatch.signal,
    info.streamIdleTimeoutMs ?? idleMs,
    (signal, stream) => {
      if (
        request.model !== info.id ||
        (info.kind !== undefined && info.kind !== "chat") ||
        !Number.isSafeInteger(mediaBytes) ||
        mediaBytes < 0 ||
        mediaBytes > REQUEST_MEDIA_BYTES_MAX
      )
        invalid();
      let total = 0;
      for (const message of request.messages) {
        if (message.role === "system") continue;
        for (const block of message.content) {
          if (block.type === "file") invalid();
          if (block.type !== "image" && block.type !== "document") continue;
          if (
            message.role !== "user" ||
            !(block.type === "image" ? info.capabilities.vision : info.capabilities.documents) ||
            validateMediaBlock(block).length ||
            block.source.kind !== "base64"
          )
            invalid();
          total += Buffer.byteLength(block.source.data, "base64");
          if (
            total > mediaBytes ||
            !validBase64(
              block.source.data,
              block.type === "image" ? MEDIA_LIMITS.imageBytes : MEDIA_LIMITS.documentBytes,
            )
          )
            invalid();
        }
      }
      return dispatch.inputs.dispatch(
        request,
        signal,
        dispatch.deadline,
        (input) => dispatch.send(input, signal, stream),
        total > 0,
      );
    },
    dispatch,
  );
}

/** The counter must come from the host's selected model, never from child-reported aggregate usage. */
export async function resultRequest(
  call: ModelResultCall,
  countTokens: (model: string, text: string) => number,
  dispatch: Dispatch,
) {
  try {
    return await runResultRequest(call, countTokens, dispatch);
  } catch (error) {
    noteModelFailure(dispatch.diagnostic, error);
    throw error;
  }
}

async function runResultRequest(
  call: ModelResultCall,
  countTokens: (model: string, text: string) => number,
  dispatch: Dispatch,
) {
  const { signal, deadline, inputs, diagnostic } = dispatch;
  checkModelCancellation(signal);
  const small = inlineEmbedding(call, deadline - performance.now());
  if (call.method === "embed") {
    for (const text of call.request.input) {
      if (typeof text !== "string") invalid();
      const tokens = countTokens(call.request.model, text);
      if (!Number.isSafeInteger(tokens) || tokens < 0 || tokens > call.info.maxInputTokens)
        invalid();
    }
  }
  let verified = false;
  try {
    const value = await inputs.dispatch(
      call,
      signal,
      deadline,
      async (input) => {
        if (small && "inline" in input)
          return readInlineEmbedding(call, signal, (s) => dispatch.send(input, s), diagnostic);
        return readModelResult(
          call,
          signal,
          (stream, s) => dispatch.send(input, s, stream),
          diagnostic,
        );
      },
      call.method === "generateImage" && !!call.request.referenceImages?.length,
    );
    if (diagnostic) diagnostic.stage = undefined;
    if (dispatch.confirm) await dispatch.confirm();
    checkModelCancellation(signal);
    verified = true;
    return value;
  } finally {
    if (dispatch.close) await dispatch.close(verified);
  }
}
