import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import type { Server } from "node:net";
import { diagnosticClock, isolationPgConnectDiagnostics } from "../diagnostics.js";
import type { BufferedClient, BufferedLane } from "./buffer-budget.js";
import {
  MAX_PREISSUED_TOKENS,
  MAX_TOKENS,
  type PgLease,
  PgLeaseLimitError,
  TOKEN_BYTES,
  TOKEN_TTL_MS,
} from "./types.js";

/** A client connection owned by a {@link Lane}. */
export interface LaneClient extends BufferedClient {
  readonly fakeKey: Buffer;
  cancelBackend(): void;
  close(): void;
  buffered(): number;
}

export interface LeaseRecord {
  lease: PgLease;
  clients: Set<LaneClient>;
}

/**
 * The unused tokens of one lane, by SHA-256 digest; each is accepted once. Tokens asked for and
 * tokens pre-issued with a request have separate caps: neither kind is refused for the other's.
 */
export class LaneLeases {
  private readonly issued = new Map<
    Buffer,
    { expires: number; record: LeaseRecord; preissued: boolean; issuedAt?: number }
  >();
  private readonly records = new Map<PgLease, LeaseRecord>();

  issue(lease: PgLease, onEnd: (record: LeaseRecord) => void, preissued = false): string {
    if (lease.signal.aborted) throw new Error("The invocation has ended");
    this.prune();
    let held = 0;
    for (const entry of this.issued.values()) if (entry.preissued === preissued) held++;
    if (held >= (preissued ? MAX_PREISSUED_TOKENS : MAX_TOKENS)) throw new PgLeaseLimitError();
    let record = this.records.get(lease);
    if (!record) {
      const created: LeaseRecord = { lease, clients: new Set() };
      record = created;
      this.records.set(lease, created);
      lease.signal.addEventListener(
        "abort",
        () => {
          this.records.delete(lease);
          for (const [digest, entry] of this.issued) {
            if (entry.record === created) this.issued.delete(digest);
          }
          onEnd(created);
        },
        { once: true },
      );
    }
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    this.issued.set(createHash("sha256").update(token).digest(), {
      expires: performance.now() + TOKEN_TTL_MS,
      record,
      preissued,
      // diagnostics only (#1519): when the token was issued (asked for, or with the request)
      ...(isolationPgConnectDiagnostics.hasSubscribers && { issuedAt: diagnosticClock() }),
    });
    return token;
  }

  /**
   * The live lease of a presented token, spent in constant time, with when it was issued (when
   * traced); undefined when none.
   */
  consume(presented: Buffer): { record: LeaseRecord; issuedAt?: number | undefined } | undefined {
    this.prune();
    const digest = createHash("sha256").update(presented).digest();
    let found: Buffer | undefined;
    for (const candidate of this.issued.keys()) {
      if (timingSafeEqual(candidate, digest)) found = candidate;
    }
    if (!found) return undefined;
    const entry = this.issued.get(found);
    this.issued.delete(found);
    return entry && !entry.record.lease.signal.aborted
      ? { record: entry.record, issuedAt: entry.issuedAt }
      : undefined;
  }

  clear(): void {
    this.issued.clear();
    this.records.clear();
  }

  private prune(): void {
    const now = performance.now();
    for (const [digest, entry] of this.issued) if (entry.expires <= now) this.issued.delete(digest);
  }
}

/** One lane's socket, its leases and its client connections. */
export class Lane implements BufferedLane {
  readonly leases = new LaneLeases();
  readonly clients = new Set<LaneClient>();
  /** Client input its connections hold in the kernel (`BufferBudget`). */
  buffered = 0;
  over = false;
  leader: BufferedClient | undefined;
  private closing: Promise<void> | undefined;

  constructor(
    /** The lane's sandbox id: its traces' lane. */
    readonly id: string,
    readonly socketPath: string,
    private readonly server: Server,
  ) {}

  get closed(): boolean {
    return this.closing !== undefined;
  }

  cancel(key: Buffer): void {
    for (const client of this.clients) {
      if (client.fakeKey.length === key.length && timingSafeEqual(client.fakeKey, key)) {
        client.cancelBackend();
        return;
      }
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.leases.clear();
      for (const client of [...this.clients]) client.close();
      await new Promise<void>((resolve) => {
        if (this.server.listening) this.server.close(() => resolve());
        else resolve();
      });
      await rm(this.socketPath, { force: true });
    })();
    return this.closing;
  }
}
