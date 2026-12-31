import { Inject, Injectable } from "@nestjs/common";
import type WebSocket from "ws";
import type { Keyring } from "../ctx/secrets.js";
import { ExtensionPointServing } from "../extensions/point-serving.js";
import { AccountsService } from "../identity/accounts.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KEYRING } from "../infra/tokens.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { untilAborted } from "../until-aborted.js";
import { DialInGateway } from "./gateway.js";
import { acceptReadHop, serveReadHop } from "./session-read-hop.js";
import type { ReadEndpoint } from "./session-read-route.js";

@Injectable()
export class SessionReadServer implements ReadEndpoint {
  private readonly sockets = new Set<WebSocket>();
  private stopped = false;
  constructor(
    @Inject(KEYRING) private readonly ring: Keyring,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(DialInGateway) private readonly gateway: DialInGateway,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) private readonly transactions: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(ExtensionPointServing) private readonly points: ExtensionPointServing,
  ) {}

  async admit(header: string, port?: number) {
    if (this.stopped) return;
    try {
      const admission = acceptReadHop(this.ring, this.gateway.internalAddress(port), header);
      if (!admission || admission.remaining() <= 0) return;
      // A replay cannot create another pending challenge, even on a different replica.
      const claimed = await untilAborted(
        this.locks.lease(`capk:session-read-offer:${admission.id}`, "1", 5000),
        AbortSignal.timeout(admission.remaining()),
      );
      if (claimed && !this.stopped && admission.remaining() > 0) return admission;
    } catch {
      return;
    }
  }

  accept(socket: WebSocket, admission: NonNullable<ReturnType<typeof acceptReadHop>>) {
    if (this.stopped) return socket.terminate();
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    void serveReadHop(socket, admission, async (slot, sessionId, permit) => {
      const account = await this.accounts.get(slot.accountId);
      if (!account || !permit.check()) return;
      return this.gateway.openLocalRead(
        {
          actor: { kind: "user", via: "session", account, sessionId },
          db: this.db,
          transactions: this.transactions,
          authority: this.authority,
          points: this.points,
        },
        slot,
        permit.remaining(),
        permit,
      );
    }).catch(() => socket.terminate());
  }

  stop() {
    this.stopped = true;
    for (const socket of this.sockets) socket.terminate();
  }
}
