import { Inject, Injectable } from "@nestjs/common";
import type { z } from "zod";
import { ErasureRequests } from "../erasure/requests.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { ErasureDispositionBody } from "./admin.schemas.js";

@Injectable()
export class ErasureDispositions {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
  ) {}

  async status(id: string) {
    const request = await this.requests.status(id);
    if (!request) throw new ApiError("not_found", "Erasure request not found");
    return request;
  }

  @Transactional()
  async record(id: string, actor: string, input: z.infer<typeof ErasureDispositionBody>) {
    await this.admins.lockAndAuthorize(actor);
    // org-filter: deployment-wide the super admin verifies one request by its opaque receipt ID.
    await asPlatform("record verified erasure evidence", async () => {
      const request = await this.db
        .selectFrom("data_erasure_requests")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!request) throw new ApiError("not_found", "Erasure request not found");
      if (
        request.stage !== "pending" ||
        !request.target_id ||
        request.blocked_reason !== input.blocker ||
        (request.kind === "account" && input.blocker === "catalog-or-tool-ownership-unverified")
      ) {
        throw new ApiError("conflict", "The erasure blocker has changed. Refresh the receipt.");
      }
      await audit(this.db.db, {
        actorAccountId: actor,
        action: "data_erasure.external_verified",
        target: request.id,
        detail: input,
      });
      if (!(await this.requests.advance(request, "pending", null, new Date()))) {
        throw new ApiError("conflict", "The erasure blocker has changed. Refresh the receipt.");
      }
    });
  }
}
