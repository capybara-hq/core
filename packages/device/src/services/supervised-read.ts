import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";

export interface LocalSessionReadSink {
  readonly daemonDigest: string;
  /** The connection owner must additionally check dispatch readiness and connection identity. */
  attachService(input: {
    socket: Socket;
    placementId: string;
    digest: string;
    launchId: string;
    isCurrent: () => boolean;
  }): () => void;
}

/** Own only the child endpoint. Losing it does not retire passive observation or the host. */
export class SupervisedRead {
  private socket?: Socket;
  private retired = false;
  private detach?: () => void;

  constructor(
    private readonly sink: LocalSessionReadSink,
    private readonly placementId: string,
    private readonly digest: string,
  ) {}

  ready(socket: Socket, current: () => boolean) {
    if (this.retired || this.socket) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    const isCurrent = () => {
      if (this.retired) return false;
      try {
        if (!socket.destroyed && current() && !this.retired) return true;
      } catch {
        // A missing or unreadable binding withdraws this endpoint.
      }
      this.retire();
      return false;
    };
    if (!isCurrent()) return;
    socket.once("close", this.retire);
    try {
      const detach = this.sink.attachService({
        socket,
        placementId: this.placementId,
        digest: this.digest,
        launchId: randomUUID(),
        isCurrent,
      });
      if (this.retired) detach();
      else this.detach = detach;
    } catch {
      this.retire();
    }
  }

  retire = () => {
    if (this.retired) return;
    this.retired = true;
    this.socket?.off("close", this.retire);
    this.socket?.destroy();
    try {
      this.detach?.();
    } catch {
      // Optional reads cannot block stop or replacement.
    }
  };
}
