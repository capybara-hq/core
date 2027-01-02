import type { MessageInput } from "../../lib/conversations";
import type { PendingSend } from "../conversation/PendingBubbles";

// Only the wire message and its file labels survive a reload. A missing
// refusal means the request might have committed, even after a tab crash.
export type Attempt = {
  message: MessageInput;
  files: PendingSend["files"];
  body?: string;
  refusal?: string;
};

export function readAttempt(key: string): Attempt | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    // A request already pending when this tab upgraded used the raw wire format.
    const body = saved.direct ? raw : saved.body;
    const message = body ? JSON.parse(body).message : (saved.message ?? saved);
    if (typeof message?.text !== "string" || typeof message.clientMessageId !== "string") return;
    const files = Array.isArray(saved.labels) ? saved.labels : [];
    return { message, files, body, refusal: saved.refusal };
  } catch {
    return;
  }
}

export function storeAttempt(key: string, attempt: Attempt) {
  try {
    const { message, files, body, refusal } = attempt;
    sessionStorage.setItem(
      key,
      JSON.stringify({ message: body ? undefined : message, labels: files, body, refusal }),
    );
    return true;
  } catch {
    return false;
  }
}

export function ownsAttempt(key: string, id: string) {
  return readAttempt(key)?.message.clientMessageId === id;
}

export function forgetAttempt(key: string, id: string) {
  if (!ownsAttempt(key, id)) return;
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

export function restoredText(original: string, current: string) {
  return [original, current].filter(Boolean).join("\n\n");
}
