import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";

// The daemon retains a rolling health history. Only project timing and status fields.
const format = [
  "{{.State.StartedAt}} {{.State.Status}} {{.RestartCount}}",
  "{{with .State.Health}}{{.Status}} {{len .Log}}",
  "{{if le (len .Log) 5}}{{range .Log}}{{.Start}} {{.End}} {{.ExitCode}} {{end}}{{end}}{{end}}",
].join(" ");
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
  if (!/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) throw Error();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19))
    throw Error();
  return ms;
}

function summary(line) {
  const [origin, state, restarts, status, count, ...entries] = line.split(/\s+/);
  if (
    !states.has(state) ||
    !health.has(status) ||
    !/^\d{1,9}$/.test(restarts) ||
    !/^[0-5]$/.test(count) ||
    entries.length !== Number(count) * 3
  )
    throw Error();
  const base = time(origin);
  const probes = [];
  for (let i = 0; i < entries.length; i += 3) {
    const start = time(entries[i]) - base;
    const end = time(entries[i + 1]) - base;
    const exit = entries[i + 2];
    if (start < 0 || end < start || Number(exit) > 255 || !/^(?:-1|\d{1,3})$/.test(exit))
      throw Error();
    probes.push({ startMs: start, endMs: end, exit: Number(exit) });
  }
  return {
    state,
    status,
    restarts: Number(restarts),
    probes: probes.length ? probes : "unavailable",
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
        return "unavailable";
      }
    });
    console.log("first up health", role, JSON.stringify(replicas));
  } catch {
    console.log("first up health", role, "unavailable");
  }
}
