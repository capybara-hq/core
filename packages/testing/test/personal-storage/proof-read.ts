import { checkControl, projectDrain, projectTrace, TraceReceiver } from "./proof-report.ts";
import type { TraceRole } from "./proof-schema.ts";

// One final command on a dedicated role. The fixed drain line terminates
// the reply. Never reuse the channel after success, timeout or a bad frame.
export async function finalTrace(role: TraceRole, lines: AsyncIterator<string>, close: () => void) {
  const receiver = new TraceReceiver(role);
  let timer: NodeJS.Timeout | undefined;
  async function read() {
    let trace: ReturnType<TraceReceiver["read"]> | undefined;
    for (;;) {
      const line = await lines.next();
      if (line.done) return receiver.stop("exited");
      if (line.value.startsWith("PS6 ")) {
        if (trace) return receiver.stop("malformed");
        trace = receiver.read(line.value.slice(4));
        if ("error" in trace && trace.error === "malformed") return trace;
        continue;
      }
      if (line.value.startsWith("DRAIN ")) {
        const value = line.value.slice(6);
        if (!trace || !["drained", "pending", "unknown", "unavailable"].includes(value))
          return receiver.stop("malformed");
        return { trace, drain: projectDrain(value) };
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
export async function inspectRoles(a: Source, b: Source) {
  async function inspect(role: TraceRole, source: Source) {
    const result = await source.proof().catch(() => ({ error: "exited" }) as const);
    const drain = "drain" in result ? projectDrain(result.drain) : "unavailable";
    const trace = projectTrace(role, "trace" in result ? result.trace : result);
    return { trace, drain, issues: checkControl("clean", role, trace, drain) };
  }
  const [A, B] = await Promise.all([inspect("A", a), inspect("B", b)]);
  return { A, B };
}
