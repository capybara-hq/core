import { z } from "zod";
import { DialInProtocolError } from "./dial-in-error.js";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  parseLocalSessionReadReply,
  parseLocalSessionReadRequest,
} from "./local-session-read.js";

function sessionReadFrame<T>(decode: (value: unknown) => T | undefined) {
  return z.strictObject({
    type: z.literal("local-session-read"),
    body: z
      .unknown()
      .transform(decode)
      .refine((value) => value !== undefined),
  });
}

export const sessionReadReplyFrame = sessionReadFrame(parseLocalSessionReadReply);
export const sessionReadRequestFrame = sessionReadFrame(parseLocalSessionReadRequest);

/** Count the original envelope, including whitespace, before normalizing the body. */
export function checkSessionReadSize(kind: unknown, bytes: number): void {
  if (kind === "local-session-read" && bytes > LOCAL_SESSION_READ_MAX_FRAME_BYTES)
    throw new DialInProtocolError("Session read frame too large");
}
