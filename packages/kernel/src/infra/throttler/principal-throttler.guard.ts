import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { getStorageToken, type ThrottlerStorage } from "@nestjs/throttler";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ApiError } from "../../errors.js";
import { KernelConfigService } from "../config/kernel-config.service.js";
import { API_DEFAULT_THROTTLER, throttlerKey } from "./named-throttlers.js";

/** Runs after authentication on Nest API routes. Streaming sessions count at admission. */
@Injectable()
export class PrincipalThrottlerGuard implements CanActivate {
  constructor(
    @Inject(getStorageToken()) private readonly storage: ThrottlerStorage,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const route = req.routeOptions.url;
    if (route !== "/api" && !route?.startsWith("/api/")) return true;
    const p = req.principal;
    const tracker =
      p?.kind === "user"
        ? `account:${p.account.id}`
        : p?.kind === "service"
          ? `service:${p.orgId}:${p.tokenId}`
          : `ip:${req.ip}`;
    const { principalRequestsPerMinute, anonymousRequestsPerMinute } = this.config.get().http;
    const { name, ttl, message } = API_DEFAULT_THROTTLER;
    const result = await this.storage.increment(
      throttlerKey(name, tracker),
      ttl,
      p ? principalRequestsPerMinute : anonymousRequestsPerMinute,
      ttl,
      name,
    );
    if (result.isBlocked) {
      http.getResponse<FastifyReply>().header("retry-after", String(result.timeToBlockExpire));
      throw new ApiError("rate_limited", message);
    }
    return true;
  }
}
