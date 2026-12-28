import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import {
  decodeLocalObservationKernelFrame,
  decodeLocalObservationMachineFrame,
  encodeLocalObservationMachineFrame,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";

const MAX_FRAME = 8192;
const RECEIPT_MS = 25_000;
const MAX_FRAGMENTS = 8;
const MAX_ROWS = 512;
const MAX_BYTES = 64 * 1024;
type Register = Extract<LocalObservationMachineFrame, { type: "register" }>;
type Service = {
  socket: Socket;
  placementId: string;
  digest: string;
  /** A synchronous supervisor identity and consent check. Never start a service here. */
  isCurrent: () => boolean;
};
type Transport = {
  maxBytes: number;
  /** Offer a complete SDK frame once. No retry, drain wait, or fallback to a durable queue. */
  trySend: (frame: Uint8Array) => boolean;
};
type Launch = Service & {
  identity: Register;
  registration: Buffer;
  retirement: Buffer;
  recent: Map<string, number>;
  retired: Selection | undefined;
  echoed: boolean;
};
type Connection = Transport & {
  registered: Launch | undefined;
  window: Selection | undefined;
};

function current(service: Service) {
  try {
    return !service.socket.destroyed && service.isCurrent();
  } catch {
    return false;
  }
}

function send(connection: Connection, raw: Uint8Array) {
  if (raw.byteLength > connection.maxBytes) return false;
  try {
    return connection.trySend(raw);
  } catch {
    return false;
  }
}

function write(socket: Socket, raw: Uint8Array) {
  const frame = Buffer.allocUnsafe(4 + raw.byteLength);
  frame.writeUInt32BE(raw.byteLength);
  frame.set(raw, 4);
  // A false return still means this packet was accepted. Check writableNeedDrain
  // before admitting any further challenges, without installing a drain callback.
  socket.write(frame);
}

/** Reassemble one private frame at a time. Neither a partial prefix nor a body can
 * retain a reference to the rest of the input. Bound even unsolicited traffic
 * before parsing it, independently of the per-challenge report budget. */
function reader(accept: (bytes: Buffer) => void, stop: () => void) {
  const frame = Buffer.allocUnsafe(MAX_FRAME + 4);
  let size = 4;
  let offset = 0;
  let start = performance.now();
  let budget = MAX_BYTES * 2;
  return (chunk: Buffer) => {
    const time = performance.now();
    if (time - start >= 20_000) {
      start = time;
      budget = MAX_BYTES * 2;
    }
    budget -= chunk.byteLength;
    if (budget < 0) return stop();
    let cursor = 0;
    while (cursor < chunk.length) {
      const count = Math.min(size - offset, chunk.length - cursor);
      chunk.copy(frame, offset, cursor, cursor + count);
      cursor += count;
      offset += count;
      if (offset !== size) continue;
      if (size === 4) {
        const length = frame.readUInt32BE();
        if (!length || length > MAX_FRAME) return stop();
        size += length;
        continue;
      }
      const bytes = frame.subarray(4, size);
      size = 4;
      offset = 0;
      accept(bytes);
    }
  };
}

/** Each delivered fragment contributes its IDs to a single challenge. The
 * connection sends fragments in order and the service may report any subset. */
class Selection {
  private readonly trees = new Set<string>();
  private readonly received = performance.now();
  private readonly wall = Date.now();
  private readonly key: Buffer;
  private index = -1;
  private seq = 0;
  private frames = 0;
  private bytes = 0;
  private rows = 0;
  constructor(
    readonly challenge: string,
    readonly total: number,
    private readonly maxBytes: number,
    raw: Uint8Array,
  ) {
    // Generation, incarnation and challenge are at the same offsets in both
    // directions. Copy from the validated challenge, never retain its buffer.
    this.key = Buffer.from(raw.subarray(3, 39));
  }

  matches(raw: Buffer) {
    return this.key.equals(raw.subarray(3, 39));
  }

  expired() {
    const elapsed = performance.now() - this.received;
    const wall = Date.now() - this.wall;
    return elapsed < 0 || elapsed >= RECEIPT_MS || wall < 0 || wall >= RECEIPT_MS;
  }

  select(frame: LocalObservationKernelFrame) {
    if (
      frame.total !== this.total ||
      frame.index <= this.index ||
      frame.treeIds.some((tree) => this.trees.has(tree))
    )
      return false;
    this.index = frame.index;
    for (const id of frame.treeIds) this.trees.add(id);
    return true;
  }

  charge(raw: Buffer) {
    if (this.frames >= MAX_FRAGMENTS) return false;
    this.frames++;
    this.bytes += raw.length;
    // Charge both claimed and physically present rows, even on a malformed body.
    this.rows += Math.max(raw[43] ?? 0, Math.ceil((raw.length - 44) / 17));
    return this.rows <= MAX_ROWS && this.bytes <= MAX_BYTES;
  }

  report(raw: Buffer, launch: Register) {
    if (!this.charge(raw)) return false;
    let frame: LocalObservationMachineFrame;
    try {
      frame = decodeLocalObservationMachineFrame(raw, this.maxBytes);
    } catch {
      return false;
    }
    if (
      frame.type !== "report" ||
      frame.generation !== launch.generation ||
      frame.incarnation !== launch.incarnation ||
      frame.challenge !== this.challenge ||
      frame.seq <= this.seq ||
      frame.rows.some((row) => !this.trees.has(row.treeId))
    )
      return false;
    this.seq = frame.seq;
    return true;
  }
}

/** Keep spent IDs across reconnects for at least the server receipt lifetime.
 * IDs are random, with one ordinary challenge per heartbeat and one early slot.
 * Under excess rotation refuse a new window instead of freeing a live ID. */
function freshChallenge(launch: Launch, challenge: string) {
  const now = performance.now();
  const { recent } = launch;
  if (recent.has(challenge)) return false;
  if (recent.size >= 8) {
    for (const [id, start] of recent) if (now - start >= RECEIPT_MS) recent.delete(id);
    if (recent.size >= 8) return false;
  }
  recent.set(challenge, now);
  return true;
}

/** Retain only the last selection and its remaining budget on the same launch.
 * No retired report can reach a transport, even while the new lane is empty. */
function retireSelection(connection: Connection) {
  if (connection.window && connection.registered) {
    connection.registered.retired = connection.window;
    connection.window = undefined;
  }
}

function discardLate(launch: Launch, raw: Buffer, active: Selection | undefined) {
  const previous = launch.retired;
  if (!previous) return false;
  if (previous.expired()) {
    launch.retired = undefined;
    return false;
  }
  if (!previous.matches(raw)) return false;
  // The fixed prefix only routes accounting. A forged, repeated or over-budget
  // frame still spends an active slot. Never decode the same frame twice.
  if (!previous.report(raw, launch.identity)) active?.charge(raw);
  return true;
}

/** Owned by one supervisor. Only a pre-existing launch and a negotiated connection
 * may meet here. No timer, service RPC, storage, or access to the service launcher. */
export class LocalObservationBroker {
  private generation = 0;
  private launch: Launch | undefined;
  private connection: Connection | undefined;

  constructor(readonly daemonDigest?: string) {}

  attachService(service: Service): () => void {
    const { socket, placementId, digest } = service;
    if (this.launch?.socket === socket) return () => {};
    if (!current(service) || this.generation >= 0xffffffff) {
      socket.destroy();
      return () => {};
    }
    const identity: Register = {
      type: "register",
      placementId,
      digest,
      generation: ++this.generation,
      incarnation: randomUUID(),
    };
    let registration: Buffer;
    try {
      registration = Buffer.from(encodeLocalObservationMachineFrame(identity, MAX_FRAME));
    } catch {
      socket.destroy();
      return () => {};
    }
    if (this.launch) this.retire(this.launch);
    const { generation, incarnation } = identity;
    const retirement = Buffer.from(
      encodeLocalObservationMachineFrame({ type: "retire", generation, incarnation }, MAX_FRAME),
    );
    const launch: Launch = {
      socket,
      placementId,
      digest,
      isCurrent: () => service.isCurrent(),
      identity,
      registration,
      retirement,
      recent: new Map(),
      retired: undefined,
      echoed: false,
    };
    this.launch = launch;
    const release = () => this.retire(launch);
    socket.once("error", release);
    socket.once("end", release);
    socket.once("close", release);
    socket.on(
      "data",
      reader((raw) => this.receive(launch, raw), release),
    );
    try {
      write(socket, registration);
    } catch {
      release();
    }
    return release;
  }

  /** Install only after bilateral negotiation. A replacement starts with no selection. */
  connect(transport: Transport) {
    const connection: Connection = {
      maxBytes: transport.maxBytes,
      trySend: (frame) => transport.trySend(frame),
      registered: undefined,
      window: undefined,
    };
    if (this.connection) retireSelection(this.connection);
    this.connection = connection;
    if (this.launch) this.advertise(this.launch);
    return {
      challenge: (raw: Uint8Array) => this.challenge(connection, raw),
      close: () => {
        if (this.connection === connection) {
          retireSelection(connection);
          this.connection = undefined;
        }
        connection.registered = undefined;
        connection.window = undefined;
      },
    };
  }

  private live(launch: Launch) {
    if (this.launch !== launch) return false;
    if (current(launch)) return true;
    this.retire(launch);
    return false;
  }

  private advertise(launch: Launch) {
    const connection = this.connection;
    if (
      !connection ||
      !launch.echoed ||
      !this.live(launch) ||
      !Number.isSafeInteger(connection.maxBytes) ||
      connection.maxBytes < launch.registration.length
    )
      return;
    connection.registered = launch;
    if (!send(connection, Buffer.from(launch.registration))) connection.registered = undefined;
  }

  private retire(launch: Launch) {
    if (this.launch !== launch) return;
    this.launch = undefined;
    launch.retired = undefined;
    const connection = this.connection;
    if (connection?.registered === launch) {
      connection.registered = undefined;
      connection.window = undefined;
      send(connection, launch.retirement);
    }
    launch.socket.destroy();
  }

  private challenge(connection: Connection, raw: Uint8Array) {
    const launch = connection.registered;
    if (this.connection !== connection || !launch || !this.live(launch)) return;
    let frame: LocalObservationKernelFrame;
    try {
      frame = decodeLocalObservationKernelFrame(raw, connection.maxBytes);
    } catch {
      return;
    }
    if (
      frame.generation !== launch.identity.generation ||
      frame.incarnation !== launch.identity.incarnation
    )
      return;
    if (connection.window?.challenge !== frame.challenge) {
      if (frame.index !== 0 || !freshChallenge(launch, frame.challenge)) return;
      retireSelection(connection);
      connection.window = new Selection(frame.challenge, frame.total, connection.maxBytes, raw);
    }
    if (launch.socket.writableNeedDrain || !connection.window.select(frame)) return;
    try {
      write(launch.socket, raw);
    } catch {
      this.retire(launch);
    }
  }

  private receive(launch: Launch, raw: Buffer) {
    if (this.launch !== launch) return;
    if (!launch.echoed) {
      if (!raw.equals(launch.registration)) return this.retire(launch);
      launch.echoed = true;
      this.advertise(launch);
      return;
    }
    if (raw.equals(launch.retirement)) return this.retire(launch);
    const connection = this.connection;
    if (discardLate(launch, raw, connection?.window)) return;
    if (!connection || connection.registered !== launch || !connection.window) return;
    try {
      if (connection.window.report(raw, launch.identity) && this.live(launch)) {
        // The reassembly buffer is reused immediately. The socket may retain this copy.
        send(connection, Buffer.from(raw));
      }
    } catch {
      // A malformed observation spends its quota but cannot affect ordinary traffic.
    }
  }
}
