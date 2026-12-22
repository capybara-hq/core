import type { Injection } from "./proof-control.ts";
import { projectLocal, receiveLocal } from "./proof-destroy.ts";
import { checkControl, projectDrain, projectTrace, TraceReceiver } from "./proof-report.ts";
import type { TraceRole } from "./proof-schema.ts";

// The next sequential command fences all output of the one proof request.
// Do not treat a complete pair as proof that it was the only pair.
export async function finalTrace(
  role: TraceRole,
  lines: AsyncIterator<string>,
  close: () => void,
  destroy = false,
) {
  const receiver = new TraceReceiver(role);
  let timer: NodeJS.Timeout | undefined;
  async function read() {
    let trace: ReturnType<TraceReceiver["read"]> | undefined;
    let local: ReturnType<typeof projectLocal> | undefined;
    let drain: ReturnType<typeof projectDrain> | undefined;
    for (;;) {
      const line = await lines.next();
      if (line.done) return receiver.stop("exited");
      if (line.value === "PROOF-END")
        return trace && drain
          ? { trace, drain, ...(local && { local }) }
          : receiver.stop("malformed");
      if (line.value.startsWith("PS6 ")) {
        if (trace) return receiver.stop("malformed");
        if (destroy && role === "A") ({ trace, local } = receiveLocal(line.value.slice(4)));
        else trace = receiver.read(line.value.slice(4));
        if ("error" in trace && trace.error === "malformed") return trace;
        continue;
      }
      if (line.value.startsWith("DRAIN ")) {
        const value = line.value.slice(6);
        if (drain || !trace || !["drained", "pending", "unknown", "unavailable"].includes(value))
          return receiver.stop("malformed");
        drain = projectDrain(value);
      }
    }
  }
  try {
    return await Promise.race([
      read().catch(() => receiver.stop("exited")),
      new Promise<ReturnType<TraceReceiver["stop"]>>((resolve) => {
        timer = setTimeout(() => resolve(receiver.stop("timeout")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    close();
  }
}

type Source = { proof: () => ReturnType<typeof finalTrace> };
export async function inspectRoles(a: Source, b: Source, mode: Injection | "clean" = "clean") {
  async function inspect(role: TraceRole, source: Source) {
    const result = await Promise.resolve()
      .then(() => source.proof())
      .catch(() => ({ error: "exited" }) as const);
    const drain = "drain" in result ? projectDrain(result.drain) : "unavailable";
    const trace = projectTrace(role, "trace" in result ? result.trace : result);
    const issues = checkControl(mode, role, trace, drain);
    if (!("error" in trace) && trace.role === "A") {
      if (
        mode === "clean"
          ? trace.injection !== undefined
          : trace.injection?.mode !== mode || trace.injection.result !== "observed"
      )
        issues.push("injection");
    }
    return {
      trace,
      drain,
      issues,
      ...("local" in result && { local: projectLocal(result.local) }),
    };
  }
  const [A, B] = await Promise.all([inspect("A", a), inspect("B", b)]);
  return { A, B };
}

type Dispose = () => Promise<void>;
export async function diagnose(
  a: Source,
  b: Source,
  run: (wrap: (dispose: Dispose) => Dispose) => Promise<void>,
  publish: (evidence: Awaited<ReturnType<typeof inspectRoles>>) => void,
  mode: Injection | "clean" = "clean",
) {
  let pending: ReturnType<typeof inspectRoles> | undefined;
  function once() {
    pending ??= inspectRoles(a, b, mode).then((evidence) => {
      publish(evidence);
      return evidence;
    });
    return pending;
  }
  try {
    await run((dispose) => async () => {
      try {
        await once();
      } finally {
        await dispose();
      }
    });
  } catch (error) {
    // Preparation can fail before the operator is installed. Preserve the
    // original acceptance error even if the diagnostic channel failed too.
    await once().catch(() => {});
    throw error;
  }
  return once();
}
