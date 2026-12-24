import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

// The daemon retains a rolling health history. Only project timing and status fields.
// Marshal timestamps before formatting. A Go time value can contain spaces
// when printed directly. JSON strings cannot contain literal tabs or newlines.
const format = [
  "{{json .State.StartedAt}}",
  "{{json .State.Status}}",
  "{{json .RestartCount}}",
  "{{with .State.Health}}{{json .Status}}",
  "{{json (len .Log)}}{{if le (len .Log) 5}}{{range .Log}}" +
    "\t{{json .Start}}\t{{json .End}}\t{{json .ExitCode}}{{end}}{{end}}{{end}}",
].join("\t");
const states = new Set([
  "created",
  "running",
  "paused",
  "restarting",
  "removing",
  "exited",
  "dead",
]);
const health = new Set(["starting", "healthy", "unhealthy"]);
const deadline = performance.now() + 4000;
const project = process.argv[2];

function docker(args) {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout < 1) throw Error();
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 8192,
    timeout,
    killSignal: "SIGKILL",
  }).trim();
}

function time(value) {
  if (typeof value !== "string") return;
  if (!/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return;
  const ms = Date.parse(value);
  if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19))
    return ms;
}

function unavailable(reason) {
  return { probes: "unavailable", reason };
}

function summary(line) {
  const fields = line.split("\t");
  if (fields.length === 3) return unavailable("missing_health");
  if (fields.length < 5 || fields.length > 20) return unavailable("entry_shape");
  let values;
  try {
    values = fields.map((field) => JSON.parse(field));
  } catch {
    return unavailable("json");
  }
  const [origin, state, restarts, status, count, ...entries] = values;
  if (!states.has(state)) return unavailable("state");
  if (!/^\d{1,9}$/.test(fields[2])) return unavailable("restarts");
  if (!status) return unavailable("missing_health");
  if (!health.has(status)) return unavailable("health");
  if (!/^[0-5]$/.test(fields[4])) return unavailable("count");
  if (entries.length !== count * 3) return unavailable("entry_shape");
  const base = time(origin);
  if (base === undefined) return unavailable("origin_time");
  const probes = [];
  for (let i = 0; i < entries.length; i += 3) {
    const from = time(entries[i]);
    const to = time(entries[i + 1]);
    if (from === undefined) return unavailable("start_time");
    if (to === undefined) return unavailable("end_time");
    const start = from - base;
    const end = to - base;
    const exit = entries[i + 2];
    if (start < 0) return unavailable("before_start");
    if (end < start) return unavailable("end_before_start");
    if (!/^(?:-1|\d{1,3})$/.test(fields[i + 7]) || exit > 255) return unavailable("exit_code");
    probes.push({ startMs: start, endMs: end, exit });
  }
  return {
    state,
    status,
    restarts,
    ...(probes.length ? { probes } : unavailable("empty_history")),
  };
}

const seen = new Set();
for (const [role, expected] of [
  ["api", 1],
  ["gateway", 1],
  ["worker", 2],
]) {
  try {
    if (!/^capybara-smoke-\d+$/.test(project)) throw Error();
    const ids = docker([
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--filter",
      `label=com.docker.compose.service=${role}`,
    ]).split(/\s+/);
    if (ids.length !== expected) throw Error();
    for (const id of ids) {
      if (!/^[a-f0-9]{64}$/.test(id) || seen.has(id)) throw Error();
      seen.add(id);
    }
    const rows = docker(["inspect", "--type", "container", "--format", format, ...ids]).split("\n");
    if (rows.length !== expected) throw Error();
    const replicas = rows.map((row) => {
      try {
        return summary(row.trim());
      } catch {
        return unavailable("unexpected");
      }
    });
    console.log("first up health", role, JSON.stringify(replicas));
  } catch {
    console.log("first up health", role, "unavailable");
  }
}
