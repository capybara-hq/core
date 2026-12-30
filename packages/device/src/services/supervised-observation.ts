import type { Socket } from "node:net";
import { HOST_DIGEST_RE } from "./host-consent.js";
import type { Placements } from "./placements.js";
import { SupervisedRead } from "./supervised-read.js";
import type { ServiceSupervisorOptions } from "./supervisor.js";

export interface LocalObservationSink {
  readonly daemonDigest?: string | undefined;
  attachService(input: {
    socket: Socket;
    placementId: string;
    digest: string;
    isCurrent: () => boolean;
  }): () => void;
}

const PLACEMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** One instance per supervised host launch, including launches without a private channel. */
export class SupervisedHost {
  readonly placementId: string;
  token?: string;
  private readonly read?: SupervisedRead;
  private readonly sink?: LocalObservationSink;
  private readonly machineId: string | undefined;
  private retired = false;
  private detach?: () => void;
  private socket?: Socket;

  constructor(
    private readonly name: string,
    private readonly placements: Placements,
    private readonly options: ServiceSupervisorOptions,
    private readonly binding: string | undefined,
  ) {
    this.verifyBeforeSpawn();
    const current = placements.read(name);
    if (!current) throw Error("Missing placement");
    this.placementId = current.placementId;
    this.machineId = current.machineId;
    if (
      name !== "local-agents.agents" ||
      !PLACEMENT.test(this.placementId) ||
      !this.machineId ||
      !this.enrolled()
    )
      return;
    const observer = options.localObservation;
    if (
      observer &&
      (observer.daemonDigest === undefined || observer.daemonDigest === current.digest)
    )
      this.sink = observer;
    const reader = options.localSessionRead;
    if (reader && reader.daemonDigest === current.digest && HOST_DIGEST_RE.test(current.digest))
      this.read = new SupervisedRead(reader, this.placementId, current.digest);
  }

  private verifyBeforeSpawn = () => {
    if (!this.binding || this.binding !== this.options.hostConsent?.binding())
      throw Error("Host authority withdrawn");
  };

  launch() {
    return {
      ...(this.read && { localReadPlacementId: this.placementId }),
      ...(this.sink && { localObservationPlacementId: this.placementId }),
      hostLifecycle: {
        begin: (token: string) => {
          this.placements.begin(this.name, this.placementId, token);
          this.token = token;
        },
        confirmExit: (name: string, token: string) => {
          if (name === this.name && token === this.token) this.retire();
          this.placements.confirmExit(name, token);
        },
      },
      verifyBeforeSpawn: this.verifyBeforeSpawn,
    };
  }

  /**
   * Keep the ordinary host policy based on the approved digest. Piggyback the
   * stronger observation fence on the same placement read, never on each frame.
   */
  approvedDigest(name: string, digest: string | undefined): boolean {
    let observed = false;
    try {
      const b = this.placements.read(name);
      if (this.sink && !this.retired && b && b.digest === digest) {
        observed =
          !!this.token &&
          b.placementId === this.placementId &&
          b.machineId === this.machineId &&
          this.enrolled() &&
          typeof b.launch === "object" &&
          b.launch.token === this.token;
      }
      return b?.digest === digest;
    } finally {
      if (this.sink && !observed) this.retireObserver();
    }
  }

  private enrolled() {
    try {
      return this.machineId === this.options.machineId?.();
    } catch {
      return false;
    }
  }

  readyRead(socket: Socket | undefined, digest: string | undefined, current: () => boolean) {
    if (!socket) return;
    if (
      !this.read ||
      !this.token ||
      !digest ||
      digest !== this.options.localSessionRead?.daemonDigest
    ) {
      socket.destroy();
      return;
    }
    const token = this.token;
    this.read.ready(socket, () => {
      if (
        !current() ||
        !this.enrolled() ||
        this.binding !== this.options.hostConsent?.binding() ||
        this.options.hostConsent?.refusal() !== undefined
      )
        return false;
      const b = this.placements.read(this.name);
      return (
        !!b &&
        !b.retiredCurrent &&
        !b.restartDecision &&
        b.placementId === this.placementId &&
        b.machineId === this.machineId &&
        b.digest === digest &&
        typeof b.launch === "object" &&
        b.launch.token === token
      );
    });
  }

  retire = () => {
    this.read?.retire();
    this.retireObserver();
  };

  ready(socket: Socket | undefined, digest: string | undefined, current: () => boolean) {
    if (!this.sink || !socket) return;
    if (this.retired) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    const isCurrent = () =>
      !this.retired &&
      !socket.destroyed &&
      current() &&
      this.enrolled() &&
      this.binding === this.options.hostConsent?.binding();
    try {
      if (!isCurrent() || !digest || !HOST_DIGEST_RE.test(digest)) {
        this.retireObserver();
        return;
      }
      socket.once("close", this.retireObserver);
      const detach = this.sink.attachService({
        socket,
        placementId: this.placementId,
        digest,
        isCurrent,
      });
      if (this.retired) detach();
      else this.detach = detach;
    } catch {
      this.retireObserver();
    }
  }

  /** Lifecycle completion and stop processing never depend on the optional observer. */
  private retireObserver = () => {
    if (this.retired) return;
    this.retired = true;
    this.socket?.off("close", this.retireObserver);
    try {
      this.detach?.();
    } catch {
      // The supervisor still owns the descriptor.
    }
    this.socket?.destroy();
  };
}
