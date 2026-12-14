import { encodeViewerContext } from "@capybara-hq/plugin-sdk";
import type { DeviceStreamTicket } from "./device-access.service.js";

/** Run after openStream and before either pump. The daemon must pin the exact
 * target in this first message, including explicit shared browsing. */
export async function bindViewerStream(
  ticket: Pick<
    DeviceStreamTicket,
    "conversationId" | "rootConversationId" | "extension" | "service" | "browserScopeId"
  >,
  stands: () => Promise<boolean>,
  send: (message: Uint8Array) => Promise<void>,
) {
  const browser = ticket.extension === "browser" && ticket.service === "browser";
  if (browser && !(await stands())) throw new Error("Browser viewer binding changed");
  await send(
    encodeViewerContext({
      kind: "viewer",
      conversationId: ticket.conversationId,
      rootConversationId: ticket.rootConversationId,
      ...(browser && { browserScopeId: ticket.browserScopeId ?? null }),
    }),
  );
  if (browser && !(await stands())) throw new Error("Browser viewer binding changed");
}
