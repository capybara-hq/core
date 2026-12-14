import { z } from "zod";

const id = z.string().min(1);
const sequence = z.int().nonnegative();
const page = { frameSeq: sequence, controlEpoch: sequence };
const position = { x: z.number(), y: z.number() };
const input = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("mouse"),
    kind: z.enum(["down", "up", "wheel"]),
    ...page,
    ...position,
    button: z.enum(["left", "right"]).optional(),
    dx: z.number().optional(),
    dy: z.number().optional(),
  }),
  z.strictObject({
    t: z.literal("key"),
    kind: z.enum(["down", "up", "char"]),
    ...page,
    key: id,
    code: z.string().optional(),
    text: z.string().optional(),
  }),
  z
    .strictObject({
      t: z.literal("touch"),
      kind: z.enum(["start", "move", "end", "cancel"]),
      ...page,
      points: z.array(z.strictObject({ id: sequence, ...position })).max(32),
    })
    .refine((m) => m.points.length > 0 || m.kind === "end" || m.kind === "cancel"),
  z
    .strictObject({
      t: z.literal("nav"),
      url: id.optional(),
      action: z.enum(["back", "forward", "reload"]).optional(),
    })
    .refine((m) => !!m.url !== !!m.action),
  z
    .strictObject({
      t: z.literal("tab"),
      action: z.enum(["open", "switch", "close", "adopt"]),
      tabId: id.optional(),
    })
    .refine((m) => m.action === "open" || !!m.tabId),
  z.strictObject({ t: z.literal("takeover") }),
  z.strictObject({ t: z.literal("handback") }),
  z.strictObject({
    t: z.literal("dialog"),
    id,
    action: z.enum(["accept", "dismiss"]),
    text: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
  }),
  z.strictObject({
    t: z.literal("permission"),
    origin: id,
    permission: id,
    allow: z.literal(true),
  }),
  z.strictObject({ t: z.literal("viewport"), profile: z.enum(["desktop", "phone"]) }),
]);

/** Only classify ViewerIn. No decoded fields leave this function or identify authority. */
export function viewerActivity(bytes: Uint8Array): boolean {
  if (bytes.byteLength > 256 * 1024) return false;
  try {
    return input.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))
      .success;
  } catch {
    return false;
  }
}
