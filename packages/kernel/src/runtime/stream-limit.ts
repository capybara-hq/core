/** A transport close, with no event ID or change to the replay cursor. */
export const SUPERSEDED_FRAME = 'event: closed\ndata: {"reason":"superseded"}\n\n';

interface StreamSlot {
  begin(max: number): void;
  close(): void;
}

/** One instance per SSE family and replica. Only connections whose response has begun use a slot. */
export class PerAccountStreamLimit {
  private readonly byAccount = new Map<string, (() => void)[]>();

  register(accountId: string, supersede: () => void): StreamSlot {
    let state: "waiting" | "open" | "closed" = "waiting";
    // Each registration has its own identity, even if two slots share a callback.
    const evict = () => supersede();
    return {
      begin: (max) => {
        if (state !== "waiting") return;
        state = "open";
        const streams = this.byAccount.get(accountId) ?? [];
        const victims = streams.splice(0, Math.max(0, streams.length - max + 1));
        streams.push(evict);
        this.byAccount.set(accountId, streams);
        // An evicted connection cleans itself up synchronously. Publish the new list first.
        for (const victim of victims) victim();
      },
      close: () => {
        if (state === "open") {
          const streams = this.byAccount.get(accountId);
          const index = streams?.indexOf(evict) ?? -1;
          if (index >= 0 && streams !== undefined) {
            streams.splice(index, 1);
            if (streams.length === 0) this.byAccount.delete(accountId);
          }
        }
        state = "closed";
      },
    };
  }

  countOf(accountId: string): number {
    return this.byAccount.get(accountId)?.length ?? 0;
  }
}
