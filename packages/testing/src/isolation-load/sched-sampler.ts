/**
 * The Linux scheduler sampler of the stall recorder, run as `node -e SOURCE <tid> <out>` so it
 * keeps sampling while the replica's event loop is blocked. Every 10 ms it appends one JSON line
 * with the monotonic time (`t`, ms), the main thread's schedstat (`run` on-CPU ns, `wait`
 * runnable ns, `slices`), its task state, the process's minor and major faults and RSS pages, and
 * every 100 ms the host's CPU pressure total (`psi`, µs). It stops when its stdin closes.
 * Unreadable counters are written as null.
 */
export const SCHED_SAMPLER_SOURCE = String.raw`
const fs = require("node:fs");
const [tid, out] = process.argv.slice(1);
const stream = fs.createWriteStream(out, { flags: "a" });
const read = (path) => { try { return fs.readFileSync(path, "utf8"); } catch { return null; } };
let n = 0;
const sample = () => {
  const t = Number(process.hrtime.bigint()) / 1e6;
  const sched = read("/proc/" + tid + "/task/" + tid + "/schedstat");
  const stat = read("/proc/" + tid + "/task/" + tid + "/stat");
  const statm = read("/proc/" + tid + "/statm");
  const row = { t, run: null, wait: null, slices: null, state: null, minflt: null, majflt: null, rss: null };
  if (sched) {
    const [run, wait, slices] = sched.trim().split(/\s+/).map(Number);
    Object.assign(row, { run, wait, slices });
  }
  if (stat) {
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    Object.assign(row, { state: fields[0], minflt: Number(fields[7]), majflt: Number(fields[9]) });
  }
  if (statm) row.rss = Number(statm.split(" ")[1]);
  if (n++ % 10 === 0) {
    const psi = read("/proc/pressure/cpu");
    const total = psi && /some .*total=(\d+)/.exec(psi);
    row.psi = total ? Number(total[1]) : null;
  }
  stream.write(JSON.stringify(row) + "\n");
};
const timer = setInterval(sample, 10);
process.stdin.on("end", () => { clearInterval(timer); stream.end(); });
process.stdin.resume();
`;

export interface SchedRow {
  t: number;
  run: number | null;
  wait: number | null;
  slices: number | null;
  state: string | null;
  minflt: number | null;
  majflt: number | null;
  rss: number | null;
  psi?: number | null;
}
