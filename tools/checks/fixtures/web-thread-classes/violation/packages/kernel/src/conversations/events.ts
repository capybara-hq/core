import { z } from "zod";

export const ToolViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("command"), lines: z.array(z.object({ kind: z.enum(["a", "b"]) })) }),
  z.object({ kind: z.literal("reveal") }),
  z.object({ kind: z.literal("handoff") }),
]);

export const Other = z.object({ kind: z.literal("not-a-view") });
