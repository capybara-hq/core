import { Controller, HttpCode, Inject, Post } from "@nestjs/common";
import { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { IdParams } from "./conversations.schemas.js";
import { ReadPositions } from "./read-positions.js";

const Position = z.strictObject({ seq: z.int().positive() });
class PositionDto extends createZodDto(Position, "ReadPosition") {}
class ParamsDto extends createZodDto(IdParams, "ReadPositionParams") {}

@Controller("api/v1/orgs/:orgId/conversations")
export class ReadPositionController {
  constructor(@Inject(ReadPositions) private readonly positions: ReadPositions) {}

  @Post(":id/read-position")
  @SessionOnly()
  @OrgAction("agents.use")
  @HttpCode(204)
  async acknowledge(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ParamsDto) { id }: z.infer<typeof IdParams>,
    @ZBody(PositionDto) { seq }: z.infer<typeof Position>,
  ): Promise<void> {
    await this.positions.acknowledge(org.orgId, requireUser(principal).account.id, id, seq);
  }
}
