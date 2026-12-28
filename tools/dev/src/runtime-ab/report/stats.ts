export interface ChatStatItem {
  useful: boolean | null;
  receipt: number | null;
  sendMs: number | null;
  ackMs: number | null;
  censored: boolean;
  omitted: boolean;
  locked: boolean;
  earlyLoss: boolean;
  lateDurable: boolean;
  retries: number;
  outcome: string | null;
  ackLatency: number | null;
  timedOut: boolean;
  plannedLatency: number | null;
  sentLatency: number | null;
}

export function punctuality(errors: (number | null)[], unknown = 0, rejected = 0) {
  const samples = errors.filter((e) => e !== null);
  const within = samples.filter((e) => Math.abs(e) <= 50).length;
  const beyond = samples.filter((e) => Math.abs(e) > 250).length;
  return {
    eligible: errors.length + unknown + rejected,
    unknown,
    rejected,
    omissions: errors.length - samples.length,
    within,
    beyond,
    percent:
      !unknown && errors.length + rejected > 0 ? (100 * within) / (errors.length + rejected) : null,
    valid:
      !unknown &&
      !rejected &&
      !beyond &&
      samples.length === errors.length &&
      100 * within >= 99 * errors.length,
  };
}

export function tails(values: (number | null)[]) {
  const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
  const rank = (p: number) => {
    const rank = Math.ceil((p * sorted.length) / 100);
    return { rank, value: sorted[rank - 1] ?? null };
  };
  return { n: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99) };
}

export function counts(rows: { useful: boolean | null }[]) {
  const planned = rows.length,
    failed = rows.filter((r) => r.useful === false).length,
    successful = rows.filter((r) => r.useful).length;
  return {
    planned,
    failed,
    successful,
    unknown: planned - failed - successful,
    percent: planned ? (100 * failed) / planned : null,
  };
}

export function stats(items: ChatStatItem[], end: number, start = 0) {
  const good = items.filter((i) => i.useful);
  const within = good.filter((i) => i.receipt !== null && i.receipt < end + start).length;
  return {
    ...counts(items),
    sent: items.filter((i) => i.sendMs !== null).length,
    accepted: items.filter((i) => i.ackMs !== null).length,
    censored: items.filter((i) => i.censored).length,
    omitted: items.filter((i) => i.omitted).length,
    locked: items.filter((i) => i.locked).length,
    earlyLoss: items.filter((i) => i.earlyLoss).length,
    lateDurable: items.filter((i) => i.lateDurable).length,
    retries: items.reduce((n, i) => n + i.retries, 0),
    refused: items.filter((i) => i.outcome === "refused").length,
    aborted: items.filter((i) => i.outcome === "aborted").length,
    unfinished: items.filter((i) => i.outcome === "pending").length,
    ackLatency: tails(items.map((i) => i.ackLatency)),
    timedOut: items.filter((i) => i.timedOut).length,
    plannedLatency: tails(good.map((i) => i.plannedLatency)),
    sentLatency: tails(good.map((i) => i.sentLatency)),
    within,
    late: good.length - within,
    perSecond: (within * 1000) / end,
  };
}
