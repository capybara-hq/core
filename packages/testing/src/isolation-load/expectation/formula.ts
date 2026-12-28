import { percentile } from "../stats.js";
import { type Calibration, type PathStats, pathStats } from "./calibration.js";
import {
  canonicalJson,
  componentsOf,
  type ExpectationKind,
  type PathComponent,
  RULES,
  sha256,
} from "./rules.js";

export interface ExpectationTerm {
  component: PathComponent;
  m: number;
  p50: number | null;
  product: number | null;
}

export interface Expectation {
  kind: ExpectationKind;
  /** The loaded chain samples of the window (lane start: the lane start probe). */
  chain: { count: number; q95: number | null; q99: number | null; samplesSha256: string };
  path: { terms: ExpectationTerm[]; total: number | null };
  e95: number | null;
  e99: number | null;
  /** Set when E cannot be computed: the kind's rows are no data, judged a miss. */
  noData?: string;
}

function resolveNoDataReason(
  kind: ExpectationKind,
  chainCount: number,
  floor: number,
  missing: readonly PathComponent[],
): string | undefined {
  if (chainCount < floor) {
    const probeLabel = kind === "lane-start" ? "lane start probe" : "loaded chain";
    return `${chainCount} ${probeLabel} samples, fewer than ${floor}`;
  }
  if (missing.length > 0) return `no path p50 for ${missing.join(", ")}`;
  return undefined;
}

/**
 * `E_q(x, W) = Q_q(chain_x under W's control load) + Σ_c m_c(x) · p50_c`. `Q_q` is the empirical
 * (nearest-rank) quantile of the window's loaded chain samples, or of the lane start probe for
 * lane start. No other term, factor or margin.
 */
export function computeExpectation(
  kind: ExpectationKind,
  chainSamples: readonly number[],
  pathSamples: Partial<Record<PathComponent, readonly number[]>>,
): Expectation {
  const sorted = chainSamples.filter(Number.isFinite).sort((a, b) => a - b);
  return withPath(
    {
      kind,
      chain: {
        count: sorted.length,
        q95: percentile(sorted, 95),
        q99: percentile(sorted, 99),
        samplesSha256: sha256(canonicalJson(sorted)),
      },
      path: { terms: [], total: null },
      e95: null,
      e99: null,
    },
    pathStats(pathSamples as Calibration["path"]),
  );
}

/**
 * The same expectation with other path values (a {@link PathVariant}): the chain quantiles are
 * the window's, only the path term is computed again.
 */
export function withPath(expectation: Expectation, stats: PathStats): Expectation {
  const { kind, chain } = expectation;
  const floor = kind === "lane-start" ? RULES.laneStartSamples : RULES.loadedChainFloor;
  const terms = componentsOf(kind).map(([component, m]): ExpectationTerm => {
    const p50 = stats[component]?.p50 ?? null;
    return { component, m, p50, product: p50 === null ? null : m * p50 };
  });
  const missing = terms.filter((t) => t.product === null).map((t) => t.component);
  const total = missing.length > 0 ? null : terms.reduce((sum, t) => sum + (t.product ?? 0), 0);
  const noData = resolveNoDataReason(kind, chain.count, floor, missing);
  const plus = (q: number | null) => (noData || q === null || total === null ? null : q + total);
  return {
    kind,
    chain,
    path: { terms, total },
    e95: plus(chain.q95),
    e99: plus(chain.q99),
    ...(noData && { noData }),
  };
}

/** A window's expectations, sealed before its isolated arm starts. */
export interface SealedExpectations {
  window: string;
  writtenAt: string;
  rulesSha256: string;
  calibrationSha256: string;
  expectations: Expectation[];
  /** SHA-256 of the canonical JSON of every field above. */
  sha256: string;
}

export function sealExpectations(body: Omit<SealedExpectations, "sha256">): SealedExpectations {
  return { ...body, sha256: sha256(canonicalJson(body)) };
}

/** Whether a sealed record is unchanged since it was written. */
export function verifySeal(sealed: SealedExpectations): boolean {
  const { sha256: digest, ...body } = sealed;
  return sha256(canonicalJson(body)) === digest;
}
