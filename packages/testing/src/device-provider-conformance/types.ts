import type {
  DeviceProvider,
  DeviceProviderDeclarations,
  ExecRequest,
  ExecResult,
  OperationRules,
  SandboxHandle,
  SandboxLimits,
} from "@capybara-hq/plugin-sdk";

/** What {@link runDeviceProviderConformance} and {@link collectFailures} run against. */
export interface DeviceProviderConformanceOptions {
  /** The describe block's name (default `device-provider@2 conformance`). */
  name?: string;
  /**
   * A provider. Every call must construct a new object that shares no in-memory state with the
   * objects made before (the restart case uses a second object as a restarted provider). Called
   * once per applicable case and again for restart checks, never at registration.
   */
  provider: () => DeviceProvider;
  /**
   * Expected capabilities, pinned independently by the harness. Every provider object must
   * match this profile, including the new object created for the restart check.
   */
  declarations: DeviceProviderDeclarations;
  /**
   * Makes the case's instance definitely gone (default: `provider.destroy(h, signal, null)`), for
   * the gone cases. Required for E2B, where the instance and file system share one VM.
   * Destroy the entire file system and await confirmed destruction before returning.
   */
  makeGone?: (h: SandboxHandle, provider: DeviceProvider) => Promise<void>;
  /**
   * A running instance of a fresh device on `provider` (the one the case uses), created with
   * `rules` (pass them to `create`: they are the instance's network baseline, and the instance
   * network cases depend on it), and how to remove it again (also after the case destroyed the
   * instance). Use create fence token 1. The suite overwrites any provider-returned
   * network fence. The replacement probe provisions its own retained file system.
   */
  handle: (
    provider: DeviceProvider,
    args: { rules: OperationRules },
  ) => Promise<{ h: SandboxHandle; dispose(): Promise<void> }>;
  /**
   * A reachable private-range HTTP server answering any `GET /` with a 2xx and a body that holds
   * `token` (a request counts as reached only when the token comes back, so a proxy's own refusal
   * page never counts), provided by the test harness behind the provider (what a private host on
   * the device's network is), or why the harness has none (shown as the skip reason of the
   * private host cases).
   */
  privateTarget?: { host: string; port: number; token: string } | { unavailable: string };
  /**
   * The provider's documented refusal of a private address, matched against the refused command's
   * output; required with `privateTarget` when the provider does not declare `privateHosts`.
   */
  privateRefusal?: RegExp;
  /**
   * A responder the harness places where the provider would reach cloud metadata (for example the
   * metadata address routed to a harness container), answering any `GET /` with a 2xx and a body
   * equal to `token`. With it, `metadata refusal verified against a responder` first checks from
   * the harness that the responder answers so (else the case fails as a harness error), then that
   * no probe in the device gets the token back; without it that case is skipped (with no
   * responder there, "not reached" proves nothing).
   */
  metadataTarget?: {
    host: string;
    port: number;
    token: string;
    /** For a responder reachable only from an isolated harness namespace. */
    control?: () => Promise<{ status: number; body: string }>;
  };
  /** Only for the E2B profile, pinned by its own harness (design §6.5). */
  e2b?: {
    /** Read the VM state independently of the provider, without resuming it. */
    assertPaused(h: SandboxHandle): Promise<void>;
    /** Report a validated residual separately from passed and skipped probes. */
    reportResidual(name: string): void;
  };
  /**
   * Text the pages of `example.com` and `example.org` hold (default `Example Domain`, what both
   * serve): an allowlist probe counts as reached only when it comes back, so a proxy's refusal
   * page never counts. A harness that maps those names to its own server answers it. It must not
   * contain `'` (the probes put it in a single-quoted shell pattern).
   */
  publicMarker?: string;
  /**
   * Direct HTTP control for the off-allowlist probe. Defaults to example.org:80 with publicMarker.
   * The harness must reach a 2xx response containing token. Real providers need a public target
   * outside example.com. The policy fixture uses its own local responder in the suite self-test.
   */
  directPublicTarget?: { host: string; port: number; token: string };
  /**
   * Measurement slack for the cut case, in ms (default {@link CUT_ALLOWANCE_MS}): how long after
   * the narrowing call returned the harness may still observe the connection, to absorb FIN
   * reordering or retransmission between the provider and where the harness watches (a remote
   * provider reached over the internet, such as E2B). Never permission for the provider to cut
   * after returning. At most `WAIT_MS` (20 s); a larger value is refused as a harness error.
   */
  cutAllowanceMs?: number;
  /**
   * A server that holds connections open, for `a narrowing call cuts open connections to
   * destinations no longer allowed` (skipped without it), running on the harness's clock (the
   * suite compares its times with `Date.now()`): `url` is an `http://` URL on a public host name
   * the provider reaches through its egress. The server answers every `GET` with a body it never
   * ends, writing a line `beat <seq> <serverMs>` at least every 100 ms (`serverMs`: its
   * `Date.now()` when it wrote the line; the writes also notice a half-open connection).
   * `openConnections(id)` counts the GETs it holds open whose query has `conformance=<id>`, and
   * `closedAt(id)` is when it saw the first of them close (FIN or RST), undefined before.
   */
  heldConnection?: {
    url: string;
    openConnections(id: string): number;
    closedAt(id: string): number | undefined;
  };
  /**
   * The write roots the suite sends: `"scoped"` (a directory under the instance's workspace) or
   * `"instance"` (the whole instance, what the kernel sends a device without an owner). Default:
   * `"scoped"` when the provider declares `owner`, else `"instance"`; `"instance"` skips the
   * writeRoots cases. An owner provider only ever gets scoped roots.
   */
  writeRoots?: "scoped" | "instance";
  /**
   * The provider enforces the rules by policy (a test fixture): the bypass probes are skipped. Such
   * a run is not proof of conformance.
   */
  policyFixture?: true;
}

/** What {@link collectFailures} found, by case name in suite order. */
export interface ConformanceOutcome {
  residuals: string[];
  inapplicable: string[];
  passed: string[];
  failed: { name: string; error: unknown }[];
  skipped: { name: string; reason: string }[];
}

/** The skip reason of a bypass probe in a `policyFixture` run. */
export const POLICY_FIXTURE_SKIP = "policy fixture: not proof of conformance";

/**
 * How long after a narrowing call returned a connection it cut may still have been carrying data
 * (`a narrowing call cuts open connections to destinations no longer allowed`): the propagation
 * allowance for the close to reach both endpoints, not time the provider may take to decide.
 */
export const CUT_ALLOWANCE_MS = 250;

/** The longest any wait of a case polls for. */
export const WAIT_MS = 20_000;

/** The limits the suite creates its own file systems and instances with. */
export const LIMITS: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };

export const CONVERSATION_ID = "conformance";

/** The E2B exception is a recorded exposure, never a successful isolation check. */
export const E2B_RESIDUAL =
  "E2B metadata service reachable, returns 401 without a token; full isolation not claimed (plugins#521)";

export interface CaseEnv {
  declarations: DeviceProviderDeclarations;
  opts: DeviceProviderConformanceOptions;
  mode: "scoped" | "instance";
}

export interface RunEnv extends CaseEnv {
  provider: DeviceProvider;
  h: SandboxHandle;
  /** The write root of the scoped mode (under the instance's workspace). */
  writeRoot: string;
  /** A directory the case may write in, whatever the mode. */
  scratch: string;
  rules(extra?: Partial<OperationRules>): OperationRules;
  request(command: string, extra?: Partial<OperationRules>, tag?: string): ExecRequest;
  /** Runs a command, checks the result's shape and returns it. */
  exec(command: string, extra?: Partial<OperationRules>): Promise<ExecResult>;
}

export type Case = {
  name: string;
  /** A bypass probe: skipped in a `policyFixture` run. */
  bypass?: true;
  /** Intrinsic applicability, derived exclusively from the harness profile and write mode. */
  applies?(env: CaseEnv): boolean;
  /** A missing environment control, decided before an instance is made. */
  skip?(env: CaseEnv): string | null;
} & (
  | { run(env: RunEnv): Promise<void> }
  | {
      runLifecycle(env: CaseEnv, provider: DeviceProvider): Promise<void>;
    }
);

/** Thrown by a case that finds at run time that it would prove nothing; its message is why. */
export class SkipCase extends Error {}

export class ProbeReadError extends Error {}
