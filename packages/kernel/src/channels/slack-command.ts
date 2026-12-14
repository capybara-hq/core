import type { ExtensionWebSocket } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const command = z.object({
  trigger_id: z.string().min(1).max(512),
  team_id: z.string().regex(/^T[A-Z0-9]{1,63}$/),
  user_id: z.string().regex(/^[UW][A-Z0-9]{1,63}$/),
  channel_id: z.string().regex(/^[CDG][A-Z0-9]{1,63}$/),
  command: z.string().regex(/^\/[a-zA-Z0-9_-]{1,64}$/),
  text: z.string().max(4000).default(""),
  type: z.never().optional(),
});
const reference = z.strictObject({ trigger_id: z.string() });
type Action = {
  expires: number;
  method: "conversations.open" | "chat.postMessage";
  body: Record<string, string>;
  socket?: ExtensionWebSocket | undefined;
};

// Match Slack's three-second acknowledgement window. Never accumulate unclaimed
// commands across a gateway term, even if the plugin neglects to handle them.
const maxPending = 64;
const lifetimeMs = 3000;

export class SlackCommands {
  private readonly pending = new Map<string, Action>();
  // Keep only IDs after consumption, including across socket reconnects within this authority.
  private readonly used = new Map<string, number>();

  close() {
    this.clear();
    this.used.clear();
  }

  clear(socket?: ExtensionWebSocket) {
    for (const [id, a] of this.pending) if (!socket || a.socket === socket) this.pending.delete(id);
  }

  private remember(value: unknown, socket?: ExtensionWebSocket) {
    const parsed = command.safeParse(value);
    if (!parsed.success) return;
    const { trigger_id, channel_id, user_id, command: name, text } = parsed.data;
    const now = performance.now();
    for (const [id, a] of this.pending) if (a.expires <= now) this.pending.delete(id);
    for (const [id, expires] of this.used) if (expires <= now) this.used.delete(id);
    // Reserve room for a tombstone at admission. Never evict a live ID under load.
    if (
      this.pending.size + this.used.size >= maxPending ||
      this.pending.has(trigger_id) ||
      this.used.has(trigger_id)
    )
      return;
    const expires = now + lifetimeMs;
    if (channel_id.startsWith("D")) {
      this.pending.set(trigger_id, {
        expires,
        method: "conversations.open",
        body: { users: user_id },
        socket,
      });
      return;
    }
    // Only the sender mention comes from a trusted ID. Render typed Slack markup literally.
    const args = text
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
      .trim();
    const typed = args ? `${name} ${args}` : name;
    const escaped = typed.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    this.pending.set(trigger_id, {
      expires,
      method: "chat.postMessage",
      body: { channel: channel_id, text: `<@${user_id}>: ${escaped}` },
      socket,
    });
  }

  verifiedForm(body: Uint8Array) {
    this.remember(JSON.parse(Buffer.from(body).toString()));
  }

  // Observe only inbound frames as the host hands them to the consumer. Do not add
  // a message listener: that would turn off socket queueing before the first read.
  observe(socket: ExtensionWebSocket) {
    const iterate = socket[Symbol.asyncIterator]?.bind(socket);
    if (!iterate) return;
    const commands = this;
    socket.addEventListener("close", () => commands.clear(socket), { once: true });
    Object.defineProperty(socket, Symbol.asyncIterator, {
      value: async function* () {
        for await (const frame of { [Symbol.asyncIterator]: iterate }) {
          if (typeof frame === "string") {
            try {
              const envelope = JSON.parse(frame);
              if (
                envelope?.type === "slash_commands" &&
                typeof envelope.envelope_id === "string" &&
                envelope.envelope_id
              )
                commands.remember(envelope.payload, socket);
            } catch {
              /* Invalid frames grant nothing. */
            }
          }
          yield frame;
        }
      },
    });
  }

  take(method: string, input: unknown) {
    const ref = reference.safeParse(input);
    if (!ref.success) return;
    const id = ref.data.trigger_id;
    const action = this.pending.get(id);
    if (
      !action ||
      action.method !== method ||
      action.expires <= performance.now() ||
      (action.socket && action.socket.readyState !== 1)
    )
      return;
    this.pending.delete(id);
    this.used.set(id, performance.now() + lifetimeMs);
    return action.body;
  }
}
