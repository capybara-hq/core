import type { WebSocket } from "@fastify/websocket";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { KernelDb } from "../infra/database/kernel-db.js";
import { REDIS } from "../infra/tokens.js";
import { publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { MachineIdentity } from "./machines.js";
import { ObservationController } from "./observation-connection.js";
import { type ObservationConnection, ObservationGenerations } from "./observation-generation.js";
import { ObservationReceipts } from "./observation-receipts.js";

/** Each gateway owns two lazy, non-replaying Redis clients shared by its negotiated sockets. */
@Injectable()
export class GatewayObservations {
  private readonly generations: ObservationGenerations;
  private readonly receipts: ObservationReceipts;

  constructor(
    @Inject(REDIS) redis: Redis,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
  ) {
    this.generations = new ObservationGenerations(redis);
    this.receipts = new ObservationReceipts(redis);
  }

  onApplicationShutdown() {
    this.generations.close();
    this.receipts.close();
  }

  open(
    socket: WebSocket,
    identity: MachineIdentity,
    connection: ObservationConnection,
    maxFrameBytes: number,
    serving: () => boolean,
  ) {
    const ready = () => serving() && socket.readyState === socket.OPEN;
    const controller = new ObservationController(
      {
        identity,
        connection,
        maxFrameBytes,
        ready,
        send(bytes) {
          // No retries or drain listener. Normal requests and stops take precedence.
          if (!ready() || socket.bufferedAmount || bytes.byteLength > maxFrameBytes) return false;
          socket.send(bytes);
          return true;
        },
        invalidate: () => publishConversationState(this.hints, identity.accountId),
      },
      { db: this.db, generations: this.generations, receipts: this.receipts },
    );
    controller.start();
    return controller;
  }
}
