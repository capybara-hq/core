import type { LocalObservationMachineFrame } from "@capybara-hq/plugin-sdk";
import {
  type ObservationBinding,
  type ObservationService,
  revalidateObservationBindings,
  selectObservationBindings,
} from "../conversations/external/local-observation-bindings.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import type { MachineIdentity } from "./machines.js";
import { readObservationService, revalidateObservationService } from "./observation-authority.js";
import type { ObservationConnection, ObservationGenerations } from "./observation-generation.js";
import {
  ObservationLane,
  observationFragments,
  observationSelectionLimit,
} from "./observation-lane.js";
import type { ObservationReceipts } from "./observation-receipts.js";

type Registration = Extract<LocalObservationMachineFrame, { type: "register" }>;
type Report = Extract<LocalObservationMachineFrame, { type: "report" }>;
type Retirement = Extract<LocalObservationMachineFrame, { type: "retire" }>;

interface ObservationSocket {
  identity: MachineIdentity;
  connection: ObservationConnection;
  maxFrameBytes: number;
  /** The authenticated socket is still serving under this exact lease. */
  ready(): boolean;
  /** Send synchronously below normal traffic priority. Refuse on backpressure. */
  send(bytes: Uint8Array): boolean;
  /** Best-effort owner invalidation, never carrying observation data. */
  invalidate(): void | Promise<void>;
}

interface ObservationStores {
  db: KernelDb;
  generations: Pick<
    ObservationGenerations,
    "reserve" | "heartbeat" | "register" | "retire" | "shutdown"
  >;
  receipts: Pick<ObservationReceipts, "issue" | "accept">;
}

type Candidate = {
  frame: Registration;
  service?: ObservationService;
  after: string | undefined;
};

/** Disposable gateway state for one authenticated, explicitly negotiated socket.
 * Only Redis and PostgreSQL can establish authority. Do not await observation
 * work from the device lease, normal delivery, consent or shutdown paths. */
export class ObservationController {
  private readonly lane: ObservationLane;
  private readonly limit: number;
  private activation?: Promise<boolean>;
  private closed = false;
  private candidate?: Candidate;
  private selected: readonly ObservationBinding[] = [];

  constructor(
    private readonly socket: ObservationSocket,
    private readonly stores: ObservationStores,
  ) {
    this.limit = observationSelectionLimit(socket.maxFrameBytes);
    this.lane = new ObservationLane(
      socket.maxFrameBytes,
      (frame, current) => this.run(() => this.receive(frame, current)),
      () => this.close(),
    );
  }

  /** At authenticated ready. Registrations may already be arriving during reserve. */
  start() {
    if (this.activation || this.closed || !this.limit) return;
    if (this.socket.identity.deviceId !== this.socket.connection.deviceId || !this.live()) return;
    this.activation = this.activate();
  }

  private async activate() {
    try {
      const promote = await this.stores.generations.reserve(this.socket.connection);
      if (promote && this.live() && (await promote(() => this.live())) && this.live()) {
        this.hint();
        return true;
      }
    } catch {
      // A lost acknowledgement must never trigger a second reservation.
    }
    this.close();
    return false;
  }

  private live() {
    if (!this.closed && !this.socket.ready()) this.close();
    return !this.closed;
  }

  private async run(work: () => Promise<void>) {
    try {
      if ((await this.activation) && this.live())
        await withOrgScope(this.socket.identity.orgId, work);
    } catch {
      // Abandon uncertain state, never expose connection or command arguments.
      this.close();
    }
  }

  offer(raw: Uint8Array) {
    return !!this.activation && this.live() && this.lane.offer(raw);
  }

  /** Called only by the normal gateway heartbeat, never by a reader. */
  heartbeat() {
    if (!this.activation || !this.live()) return;
    this.lane.heartbeat(() =>
      this.run(async () => {
        if (!(await this.stores.generations.heartbeat(this.socket.connection))) return this.close();
        if (this.candidate) await this.refresh(this.candidate, "scheduled");
      }),
    );
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.lane.close();
    delete this.candidate;
    this.selected = [];
    if (this.activation) void this.shutdown();
  }

  private async shutdown() {
    try {
      await this.stores.generations.shutdown(this.socket.connection);
    } catch {
      // Do not retry an uncertain cleanup. Existing samples still expire.
    }
    this.hint();
  }

  private hint() {
    try {
      void Promise.resolve(this.socket.invalidate()).catch(() => {});
    } catch {
      // A missed invalidation cannot extend the original deadline.
    }
  }

  private async receive(frame: LocalObservationMachineFrame, current: () => boolean) {
    if (!current()) return;
    if (frame.type === "retire") return this.retire(frame);
    if (frame.type === "report") return this.report(frame, current);
    const previous = this.candidate;
    if (previous) {
      if (frame.generation <= previous.frame.generation) return;
      await this.retire({
        type: "retire",
        generation: previous.frame.generation,
        incarnation: previous.frame.incarnation,
      });
      if (!current() || !this.live()) return;
    }
    const candidate = { frame, after: undefined };
    this.candidate = candidate;
    await this.refresh(candidate, "early");
  }

  private async retire(frame: Retirement) {
    const previous = this.candidate;
    if (previous && frame.generation < previous.frame.generation) return;
    if (
      previous &&
      frame.generation === previous.frame.generation &&
      frame.incarnation !== previous.frame.incarnation
    )
      return;
    delete this.candidate;
    this.lane.rotate(undefined);
    this.selected = [];
    const { generations } = this.stores;
    const { connection } = this.socket;
    // Retirement of a later launch also fences the prior active registration.
    if (previous?.service && previous.frame.generation < frame.generation) {
      const { generation, incarnation } = previous.frame;
      if (!(await generations.retire(connection, { type: "retire", generation, incarnation })))
        return this.close();
    }
    const retired = await generations.retire(connection, frame);
    if (previous?.service) {
      if (!retired) return this.close();
      this.hint();
    }
  }

  private current(candidate: Candidate) {
    return this.live() && this.candidate === candidate && this.lane.permits(candidate.frame);
  }

  private async refresh(candidate: Candidate, cadence: "early" | "scheduled") {
    if (!this.current(candidate)) return;
    const { frame } = candidate;
    const { db, generations } = this.stores;
    if (!candidate.service) {
      const service = await readObservationService(db, this.socket.identity, frame);
      // Registration can precede the commit that makes a placement eligible.
      if (!this.current(candidate) || !service) return;
      if (!(await generations.register(this.socket.connection, service, frame)))
        return this.close();
      candidate.service = service;
    } else if (!(await this.authorized(candidate.service, frame))) return;
    if (!this.current(candidate)) return;
    const { bindings, next } = await selectObservationBindings(
      db,
      candidate.service,
      this.limit,
      candidate.after,
    );
    if (!this.current(candidate)) return;
    if (!bindings.length) {
      candidate.after = next;
      return;
    }
    const challenge = await this.stores.receipts.issue(
      this.socket.connection,
      candidate.service,
      frame,
      bindings,
      cadence,
    );
    if (!this.current(candidate) || !challenge) return;
    candidate.after = next;
    const window = { generation: frame.generation, incarnation: frame.incarnation, challenge };
    const fragments = observationFragments(
      this.socket.maxFrameBytes,
      window,
      bindings.map((b) => b.treeId),
    );
    this.lane.rotate(window);
    this.selected = bindings;
    for (const bytes of fragments) {
      if (!this.current(candidate) || !this.socket.send(bytes)) break;
    }
  }

  private async authorized(service: ObservationService, frame: Registration) {
    if (await revalidateObservationService(this.stores.db, service)) return true;
    if (this.live())
      await this.retire({
        type: "retire",
        generation: frame.generation,
        incarnation: frame.incarnation,
      });
    return false;
  }

  private async report(frame: Report, current: () => boolean) {
    const active = this.candidate;
    if (!active?.service || !this.current(active)) return;
    const requested = new Set(frame.rows.map((row) => row.treeId));
    const snapshot = this.selected.filter((b) => requested.has(b.treeId));
    if (snapshot.length !== requested.size) return;
    if (
      !(await this.authorized(active.service, active.frame)) ||
      !current() ||
      !this.current(active)
    )
      return;
    const valid = await revalidateObservationBindings(this.stores.db, active.service, snapshot);
    if (!current() || !this.current(active)) return;
    const result = await this.stores.receipts.accept(
      this.socket.connection,
      active.service,
      frame,
      valid,
    );
    if (result?.changed && current() && this.current(active)) this.hint();
  }
}
