import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import type { Redis } from "ioredis";
import { ObservationReceipts } from "../dial-in/observation-receipts.js";
import { REDIS } from "../infra/tokens.js";
import { LocalObservationProjection } from "./external/local-observation-projection.js";

/** Only ApiModule owns this lazy connection and the shared page concurrency limit. */
@Injectable()
export class SidebarObservations implements OnModuleDestroy {
  private readonly receipts: ObservationReceipts;
  readonly projection: LocalObservationProjection;

  constructor(@Inject(REDIS) redis: Redis) {
    this.receipts = new ObservationReceipts(redis);
    this.projection = new LocalObservationProjection(this.receipts);
  }

  onModuleDestroy(): void {
    this.receipts.close();
  }
}
