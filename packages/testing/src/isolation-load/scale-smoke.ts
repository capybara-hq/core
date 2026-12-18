import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkout, closeAgents, measureTogether, startAgents } from "./scale.js";
import { aliases } from "./scale-agent.js";
import { rejectExternalServices } from "./scale-services.js";
import { SCALE_SMOKE_WARM_SAMPLES } from "./scale-worker.js";

/**
 * Wiring check for the 4.3b hosts, before a formal scale run: the agents start through their
 * units, the controller's tunnels, host 1's disposable PostgreSQL and Valkey, the secondaries'
 * forwards, then one small synchronized step on every host. The step is a `smoke` task: the agents
 * measure it at the smoke's warm-sample floor (SCALE_SMOKE_WARM_SAMPLES), so 100 members take
 * minutes, not hours. It needs no capacity baseline, awards no rating and is never 4.3b evidence;
 * the formal `--profile scale` CLI stays unchanged.
 */
export const scaleSmokeMembers = 100;
export async function runScaleSmoke(out: string, members = scaleSmokeMembers) {
  rejectExternalServices(process.env);
  if (!Number.isSafeInteger(members) || members < 1 || members > 500)
    throw new Error("A scale smoke takes 1 to 500 members per host");
  const targets = aliases(process.env.CAPYBARA_SCALE_AGENTS ?? "");
  const revision = checkout();
  const { peers, hosts } = await startAgents(targets, revision);
  try {
    const rows = await measureTogether(peers, { task: "smoke", members });
    const wired = rows.length === targets.length && rows.every((row) => row.members === members);
    const failed = rows.some((row) => row.misses.includes("failed calls"));
    const pass = wired && !failed;
    const report = {
      kind: "scale-smoke",
      evidence: false,
      note: "Smoke, not 4.3b evidence: wiring only, one small step at a lowered warm-sample floor, no sizing data and no rating",
      warmSampleFloor: SCALE_SMOKE_WARM_SAMPLES,
      revision,
      count: targets.length,
      members,
      hosts: hosts.map(({ host, pgRttMs }) => ({ host, pgRttMs })),
      replicas: rows.map((row) => ({
        members: row.members,
        misses: row.misses,
        control: row.control,
        isolated: row.isolated,
        failures: row.failures,
        services: row.services,
        hostResources: row.hostResources,
      })),
      pass,
    };
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "scale-smoke.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      "Scale smoke",
      targets.length,
      "hosts",
      members,
      "members each:",
      pass ? "WIRED" : "FAILED",
      rows.map((row, index) => `replica ${index + 1} misses [${row.misses.join(", ")}]`).join("; "),
    );
    return pass;
  } finally {
    await closeAgents(peers);
  }
}
