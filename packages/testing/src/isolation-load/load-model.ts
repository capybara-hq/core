/**
 * The load model of the isolation capacity design (§1, maintainer decision D3), as rules over an
 * org's member count, plus the seeded random sources the driver draws from. Everything here is a
 * pure function so the numbers can be checked against the spec's table.
 */

/** §1 rates for one org. Rates are per second; counts are concurrent. */
export interface OrgLoad {
  members: number;
  /** 10% of members. */
  activeMembers: number;
  /** 2% of members. */
  steadyRuns: number;
  /** 3% of members (automations at the top of the hour). */
  burstRuns: number;
  /** One per burst run (upper bound). */
  modelStreams: number;
  /** 20 coalesced delta frames per stream per second on average. */
  deltaFramesPerSecond: number;
  /** 0.2 isolated tool invocations per run per second (at burst runs). */
  toolInvocationsPerSecond: number;
  /** 3 broker callbacks per invocation. */
  brokerCallbacksPerSecond: number;
  /** 0.2 open connector sessions per run. */
  connectorSessions: number;
  /** 0.002 inbound channel events per member per second. */
  inboundEventsPerSecond: number;
  /** 3 channel sends and updates per inbound event. */
  channelSendsPerSecond: number;
}

/** The §1 table for an org of `members`. */
export function orgLoad(members: number): OrgLoad {
  const steadyRuns = Math.round(members * 0.02);
  const burstRuns = Math.round(members * 0.03);
  const toolInvocationsPerSecond = burstRuns * 0.2;
  const inboundEventsPerSecond = members * 0.002;
  return {
    members,
    activeMembers: Math.round(members * 0.1),
    steadyRuns,
    burstRuns,
    modelStreams: burstRuns,
    deltaFramesPerSecond: burstRuns * 20,
    toolInvocationsPerSecond,
    brokerCallbacksPerSecond: toolInvocationsPerSecond * 3,
    connectorSessions: burstRuns * 0.2,
    inboundEventsPerSecond,
    channelSendsPerSecond: inboundEventsPerSecond * 3,
  };
}

/**
 * What the driver offers in one phase: concurrent model streams (closed loop, one per run),
 * connector invocations and inbound channel events (open loop, Poisson arrivals).
 */
export interface OfferedLoad {
  modelStreams: number;
  toolInvocationsPerSecond: number;
  inboundEventsPerSecond: number;
}

/** Steady peak: runs at 2% of members, each making 0.2 tool invocations per second. */
export function steadyLoad(members: number): OfferedLoad {
  const load = orgLoad(members);
  return {
    modelStreams: load.steadyRuns,
    toolInvocationsPerSecond: load.steadyRuns * 0.2,
    inboundEventsPerSecond: load.inboundEventsPerSecond,
  };
}

/** Burst: runs at 3% of members. */
export function burstLoad(members: number): OfferedLoad {
  const load = orgLoad(members);
  return {
    modelStreams: load.burstRuns,
    toolInvocationsPerSecond: load.toolInvocationsPerSecond,
    inboundEventsPerSecond: load.inboundEventsPerSecond,
  };
}

/** A deterministic uniform source in [0, 1) (mulberry32), so a seed reproduces a schedule. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Draws member ranks 0..members-1 with probability proportional to 1 / (rank + 1)^exponent: a few
 * heavy users carry much of the activity, as in a real org.
 */
export function zipfSampler(members: number, exponent: number, random: () => number): () => number {
  if (!Number.isInteger(members) || members < 1) throw new Error("Zipf needs at least one member");
  const cumulative = new Float64Array(members);
  let total = 0;
  for (let rank = 0; rank < members; rank++) {
    total += 1 / (rank + 1) ** exponent;
    cumulative[rank] = total;
  }
  return () => {
    const target = random() * total;
    let low = 0;
    let high = members - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((cumulative[middle] ?? total) < target) low = middle + 1;
      else high = middle;
    }
    return low;
  };
}

/** Exponential inter-arrival time in milliseconds for a Poisson process of `perSecond`. */
export function poissonGapMs(perSecond: number, random: () => number): number {
  if (perSecond <= 0) return Number.POSITIVE_INFINITY;
  return (-Math.log(1 - random()) / perSecond) * 1000;
}
