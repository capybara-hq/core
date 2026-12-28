/**
 * A client timer the kernel freezes while it does not read the connection: a paused connection
 * cannot finish its message or batch, so the time limit counts only while it can. A frozen
 * connection's bytes are within the input budget, and its invocation's lease still ends it.
 */
export class ReadingTimer {
  private timer: NodeJS.Timeout | undefined;
  private remaining: number | undefined;
  private started = 0;

  constructor(private readonly fire: () => void) {}

  get active(): boolean {
    return this.remaining !== undefined;
  }

  start(ms: number, frozen: boolean): void {
    this.clear();
    this.remaining = ms;
    if (!frozen) this.run();
  }

  freeze(): void {
    if (!this.timer || this.remaining === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining = Math.max(0, this.remaining - (performance.now() - this.started));
  }

  thaw(): void {
    if (this.remaining !== undefined && !this.timer) this.run();
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining = undefined;
  }

  private run(): void {
    this.started = performance.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.remaining = undefined;
      this.fire();
    }, this.remaining);
    this.timer.unref();
  }
}

/** A client connection tracked by {@link BufferBudget}. */
export interface BufferedClient {
  readonly closed: boolean;
  releasable(): number;
  pauseFor(reason: "budget"): void;
  resumeFor(reason: "budget"): void;
}

/** A lane's buffer accounting state owned by {@link BufferBudget}. */
export interface BufferedLane {
  buffered: number;
  over: boolean;
  leader: BufferedClient | undefined;
  readonly clients: ReadonlySet<BufferedClient>;
}

/**
 * The client input the lanes of one multiplexer hold in the kernel, against
 * `LANE_BUFFER_BYTES` and `MULTIPLEXER_BUFFER_BYTES`. Over a budget, only its leader
 * reads: the connection with the most input it can complete and release (its partial message and
 * its open batch); the others pause. The leaders are chosen again only when a budget is entered
 * or left, or when a leader released input, never per chunk; a connection that joins an
 * over-budget scope pauses at once. `ASSEMBLY_MS` bounds how long a leader (or a paused
 * connection's partial message) can hold the others.
 */
export class BufferBudget {
  total = 0;
  private over = false;
  private leader: BufferedClient | undefined;
  private readonly paused = new Set<BufferedClient>();

  constructor(
    private readonly lanes: ReadonlySet<BufferedLane>,
    private readonly limits: { lane: number; multiplexer: number },
  ) {}

  /** `client` of `lane` holds `delta` bytes more (or fewer). */
  change(client: BufferedClient, lane: BufferedLane, delta: number): void {
    lane.buffered += delta;
    this.total += delta;
    const over = this.total > this.limits.multiplexer;
    const laneOver = lane.buffered > this.limits.lane;
    // a leader with nothing left to complete hands over (once, not per frame it releases)
    const released =
      delta < 0 &&
      (client === this.leader || client === lane.leader) &&
      (client.closed || client.releasable() === 0);
    if (over !== this.over || laneOver !== lane.over || released) {
      this.rebalance();
      return;
    }
    // a connection new to an over-budget scope waits like the others
    const reads = this.over ? client === this.leader : !lane.over || client === lane.leader;
    if (!reads && !client.closed && !this.paused.has(client)) {
      this.paused.add(client);
      client.pauseFor("budget");
    }
  }

  forget(client: BufferedClient): void {
    this.paused.delete(client);
  }

  private rebalance(): void {
    this.over = this.total > this.limits.multiplexer;
    this.leader = undefined;
    if (this.over) {
      for (const lane of this.lanes) this.leader = largest(lane.clients, this.leader);
    }
    for (const lane of this.lanes) {
      lane.over = lane.buffered > this.limits.lane;
      lane.leader = !this.over && lane.over ? largest(lane.clients, undefined) : undefined;
      for (const client of lane.clients) {
        const reads = this.over ? client === this.leader : !lane.over || client === lane.leader;
        if (reads) {
          if (this.paused.delete(client)) client.resumeFor("budget");
        } else if (!this.paused.has(client)) {
          this.paused.add(client);
          client.pauseFor("budget");
        }
      }
    }
  }
}

/** The connection of `clients` (or `best`) with the most input it can complete and release. */
function largest(
  clients: Iterable<BufferedClient>,
  best: BufferedClient | undefined,
): BufferedClient | undefined {
  for (const client of clients) {
    if (!best || client.releasable() > best.releasable()) best = client;
  }
  return best;
}
