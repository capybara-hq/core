import {
  type DeviceEngineCli,
  type DeviceEngineMeasurement,
  type DeviceEnginePairingState,
  deviceEngineEnrollmentRefusal,
  deviceEngineEnrollRefusalMessage,
} from "@capybara-hq/kernel";
import { readLine } from "./admin-create.js";

/** The streams of `capybara device-engine enroll` (replaceable in tests). */
export interface DeviceEngineIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

const present = (on: boolean, yes: string, no: string) => (on ? yes : no);

/** The measured facts and the impact, as the operator confirms them: never a tag or an ID. */
function describe(m: DeviceEngineMeasurement, state: DeviceEnginePairingState): string[] {
  const enrolled = state.enrolled
    ? `enrolled: ${state.mode}, generation ${state.generation}`
    : "not enrolled yet";
  const impact =
    m.sameEngine === undefined
      ? "No record exists: this enrolls the measured Engine as the first one."
      : m.sameEngine
        ? "The measured Engine is the enrolled one: the record keeps its engine identity."
        : "The measured Engine is a different Engine than the enrolled one: the record keeps its engine identity and takes the measured Engine's tag.";
  return [
    "Measured device Engine:",
    `  mode: ${m.mode} (${enrolled})`,
    `  deployment: ${present(m.deploymentMatches, "this deployment", "ANOTHER deployment")}`,
    `  seccomp (builtin): ${present(m.seccomp, "on", "off")}`,
    `  AppArmor: ${present(m.apparmor, "on", "off")}`,
    `  cgroup v2: ${present(m.cgroupV2, "on", "off")}`,
    `  runsc: ${present(
      m.runsc,
      "registered with --oci-seccomp",
      "not registered with --oci-seccomp (isolated placement refuses)",
    )}`,
    ...(m.mode === "paired"
      ? [
          `  isolation Engine: ${m.peerSharedRunsc ? "shared (runsc)" : present(m.peerDistinct, "distinct", "not verified")}`,
        ]
      : []),
    `  sandbox image: ${present(m.images.sandbox, "present", "missing")}`,
    `  egress image: ${present(m.images.egress, "present", "missing")}`,
    `  source header: ${present(m.allowMissingSourceForTests, "NOT required (DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS, tests only)", "required")}`,
    "",
    `Impact: ${impact}`,
    "Confirmation triggers a fresh measurement. A changed Engine or proof cancels enrollment.",
    "Only the record's Engine tag, mode and generation change; no device, allocation or stop record is written.",
  ];
}

/**
 * `capybara device-engine enroll [--yes]`: the human (re-)enrollment of the device Engine (spec
 * 2026-12-19 §2.3). Run inside a kernel container, because it attests through sandbox-proxy. It
 * shows the measured facts and the impact, asks for confirmation (or takes `--yes`), then writes
 * only the record's tag, mode and generation, audited. Exit code 0 when enrolled, 1 otherwise.
 */
export async function runDeviceEngineEnroll(
  opts: { yes: boolean },
  io: DeviceEngineIo,
  open: () => Promise<DeviceEngineCli>,
): Promise<number> {
  let cli: DeviceEngineCli | undefined;
  try {
    cli = await open();
    const measured = await cli.measure(AbortSignal.timeout(30_000));
    const state = await cli.state();
    for (const line of describe(measured, state)) io.stdout.write(`${line}\n`);
    if (!measured.deploymentMatches) {
      io.stderr.write(
        "capybara: the guard reports another deployment than CAPYBARA_DEPLOYMENT_ID; give the guard and the kernel the same CAPYBARA_DEPLOYMENT_ID first\n",
      );
      return 1;
    }
    if (measured.allowMissingSourceForTests) {
      io.stderr.write(
        "capybara: the guard runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS, which only tests may set; remove it from the guard's environment and restart the guard first\n",
      );
      return 1;
    }
    if (deviceEngineEnrollmentRefusal(measured)) {
      io.stderr.write(
        "capybara: Engine proof refused. Require builtin seccomp and cgroup v2. Without AppArmor, both guards must verify a shared runsc Engine.\n",
      );
      return 1;
    }
    if (state.devices > 0) {
      io.stderr.write(`capybara: ${deviceEngineEnrollRefusalMessage(state)}\n`);
      return 1;
    }
    let confirmed = opts.yes;
    if (!confirmed) {
      io.stdout.write("Enroll this Engine? [y/N] ");
      const answer = (await readLine(io.stdin as never))?.trim().toLowerCase();
      confirmed = answer === "y" || answer === "yes";
    }
    if (!confirmed) {
      io.stderr.write("Not enrolled: nothing changed\n");
      return 1;
    }
    const after = await cli.enroll();
    io.stdout.write(`Enrolled: mode ${after.mode}, generation ${after.generation}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(
      `capybara: device-engine enroll failed: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 1;
  } finally {
    await cli?.close();
  }
}
