import { Controller, Get, Header, HttpCode, Inject, Post } from "@nestjs/common";
import { z } from "zod";
import { CurrentPrincipal, type Principal, SessionOnly } from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { OrgAction } from "../orgs/org.guard.js";
import { DeviceParamsDto } from "./dto.js";
import { LocalRestartService } from "./local-restart.service.js";

class PrepareDto extends createZodDto(z.strictObject({}), "PrepareLocalRestart") {}
class CheckDto extends createZodDto(
  z.strictObject({ snapshotId: z.uuidv4() }),
  "CheckLocalRestart",
) {}
class RecheckDto extends createZodDto(
  z.strictObject({ snapshotId: z.uuidv4(), phase: z.enum(["prepare", "observe"]) }),
  "RecheckLocalRestart",
) {}
class AbandonDto extends createZodDto(
  z.strictObject({ snapshotId: z.uuidv4(), acknowledged: z.literal(true) }),
  "AbandonLocalRestart",
) {}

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
  @Post("prepare")
  @HttpCode(202)
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  prepare(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(PrepareDto) _body: PrepareDto,
  ): ReturnType<LocalRestartService["prepare"]> {
    return this.service.prepare(p, params.id);
  }

  @Post("check")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  check(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(CheckDto) body: CheckDto,
  ): ReturnType<LocalRestartService["check"]> {
    return this.service.check(p, params.id, body.snapshotId);
  }

  @Post("recheck")
  @HttpCode(204)
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  recheck(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(RecheckDto) body: RecheckDto,
  ): ReturnType<LocalRestartService["recheck"]> {
    return this.service.recheck(p, params.id, body.snapshotId, body.phase);
  }

  @Post("abandon")
  @HttpCode(204)
  @Header("Cache-Control", "no-store")
  @SessionOnly()
  @OrgAction("approvals.decide")
  abandon(
    @CurrentPrincipal() p: Principal,
    @ZParam(DeviceParamsDto) params: DeviceParamsDto,
    @ZBody(AbandonDto) body: AbandonDto,
  ): ReturnType<LocalRestartService["abandon"]> {
    return this.service.abandon(p, params.id, body.snapshotId);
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
