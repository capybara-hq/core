import { Controller, Get, Header, Inject } from "@nestjs/common";
import { z } from "zod";
import { SessionOnly, SuperAdmin } from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import {
  AuditActorsQuery,
  AuditListQuery,
  OrgAuditActorsQuery,
  OrgAuditListQuery,
} from "./audit.schemas.js";
import { type AuditActors, AuditLogService, type AuditPage } from "./audit-log.service.js";

class OrphanQueryDto extends createZodDto(
  z.object({ page: z.coerce.number().int().min(1).max(1000000).default(1) }),
  "OrphanQuery",
) {}
class AuditListQueryDto extends createZodDto(AuditListQuery, "AuditListQuery") {}
class OrgAuditListQueryDto extends createZodDto(OrgAuditListQuery, "OrgAuditListQuery") {}
class AuditActorsQueryDto extends createZodDto(AuditActorsQuery, "AuditActorsQuery") {}
class OrgAuditActorsQueryDto extends createZodDto(OrgAuditActorsQuery, "OrgAuditActorsQuery") {}

/**
 * The platform-level audit log (`GET /api/v1/admin/audit`, admin overview spec §5.2, decision D2):
 * events with no org, or with `orgId` that org's, newest first, by page number on a snapshot with
 * filters (table pagination spec §2.3, §3); never an event's `detail`. Super admins only; the read
 * itself is not audited (D5).
 */
@Controller("api/v1/admin/audit")
@SuperAdmin()
export class AdminAuditController {
  constructor(@Inject(AuditLogService) private readonly audit: AuditLogService) {}

  @Get("orphan-candidates")
  @SessionOnly()
  @Header("Cache-Control", "private, no-store")
  orphanCandidates(@ZQuery(OrphanQueryDto) query: OrphanQueryDto) {
    return this.audit.orphanCandidates(query.page);
  }

  @Get()
  list(@ZQuery(AuditListQueryDto) q: z.infer<typeof AuditListQuery>): Promise<AuditPage> {
    const { orgId, ...page } = q;
    return this.audit.list(orgId === undefined ? { platform: true } : { orgId }, page);
  }

  /** The accounts and tokens that acted in the log (the actor filter's options). */
  @Get("actors")
  actors(@ZQuery(AuditActorsQueryDto) q: z.infer<typeof AuditActorsQuery>): Promise<AuditActors> {
    return this.audit.actors(q.orgId === undefined ? { platform: true } : { orgId: q.orgId });
  }
}

/**
 * The org's audit log (`GET /api/v1/orgs/:orgId/audit`): the org's own events, newest first, by
 * page number with filters, the same rows as the platform log (never `detail`). Org admins
 * (`org.update`, a person: service tokens are refused); a non-member gets 404. Not audited.
 */
@Controller("api/v1/orgs/:orgId/audit")
export class OrgAuditController {
  constructor(@Inject(AuditLogService) private readonly audit: AuditLogService) {}

  @Get()
  @OrgAction("org.update")
  list(
    @CurrentOrg() org: OrgContext,
    @ZQuery(OrgAuditListQueryDto) q: z.infer<typeof OrgAuditListQuery>,
  ): Promise<AuditPage> {
    return this.audit.list({ orgId: org.orgId }, q);
  }

  /** The accounts and service tokens that acted in the org's log (the actor filter's options). */
  @Get("actors")
  @OrgAction("org.update")
  actors(
    @CurrentOrg() org: OrgContext,
    @ZQuery(OrgAuditActorsQueryDto) _q: z.infer<typeof OrgAuditActorsQuery>,
  ): Promise<AuditActors> {
    return this.audit.actors({ orgId: org.orgId });
  }
}
