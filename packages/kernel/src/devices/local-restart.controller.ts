import { Controller, Get, Header, HttpCode, Inject, Post } from "@nestjs/common";
import { z } from "zod";
import { CurrentPrincipal, type Principal, SessionOnly } from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { OrgAction } from "../orgs/org.guard.js";
import { DeviceParamsDto } from "./dto.js";
import { LocalRestartService } from "./local-restart.service.js";

class OpenReviewDto extends createZodDto(z.strictObject({}), "OpenLocalRestartReview") {}
class ReviewIdDto extends createZodDto(
  z.strictObject({ reviewId: z.uuidv4() }),
  "LocalRestartReviewId",
) {}

@Controller("api/v1/orgs/:orgId/devices/:id/local-restart")
export class LocalRestartController {
  constructor(@Inject(LocalRestartService) private readonly service: LocalRestartService) {}
  @Get()
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  status(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
  ): ReturnType<LocalRestartService["status"]> {
    return this.service.status(p, params.id);
  }
  @Post("review")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  review(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(OpenReviewDto) _body: OpenReviewDto,
  ): ReturnType<LocalRestartService["review"]> {
    return this.service.review(p, params.id);
  }
  @Post("confirm")
  @HttpCode(202)
  @SessionOnly()
  @OrgAction("approvals.decide")
  confirm(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(ReviewIdDto) body: ReviewIdDto,
  ): Promise<{ state: "confirming" }> {
    return this.service.confirm(p, params.id, body.reviewId);
  }
  @Post("cancel")
  @HttpCode(204)
  @SessionOnly()
  @OrgAction("approvals.decide")
  cancel(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(ReviewIdDto) body: ReviewIdDto,
  ): Promise<void> {
    return this.service.cancel(p, params.id, body.reviewId);
  }
}
