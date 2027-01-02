import { z } from "zod";
import { createZodDto } from "../infra/validation/create-zod-dto.js";

/** Target kinds a member may pin to their personal sidebar. */
export const SidebarPinKindSchema = z.enum(["bot", "conversation"]);
export type SidebarPinKind = z.infer<typeof SidebarPinKindSchema>;

export const SidebarPinParamsSchema = z.object({
  kind: SidebarPinKindSchema,
  id: z.string().min(1).max(100),
});
export type SidebarPinParams = z.infer<typeof SidebarPinParamsSchema>;

export const SidebarPinBodySchema = z.strictObject({
  pinned: z.boolean(),
});
export type SidebarPinBody = z.infer<typeof SidebarPinBodySchema>;

export class SidebarPinParamsDto extends createZodDto(
  SidebarPinParamsSchema,
  "SidebarPinParamsDto",
) {}

export class SidebarPinBodyDto extends createZodDto(SidebarPinBodySchema, "SidebarPinBodyDto") {}
