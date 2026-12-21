import type { openDeviceKubernetesCli } from "@capybara-hq/kernel";
import { readLine } from "./admin-create.js";
import type { DeviceEngineIo } from "./device-engine.js";

export async function runDeviceKubernetesEnroll(
  clusterLost: boolean,
  io: DeviceEngineIo,
  open: () => ReturnType<typeof openDeviceKubernetesCli>,
) {
  let cli: Awaited<ReturnType<typeof openDeviceKubernetesCli>> | undefined;
  try {
    cli = await open();
    const { engineId, counts, namespace } = await cli.state();
    const measured = await cli.measure();
    io.stdout.write(
      `Verified deployment ${measured.deploymentId} in namespace ${measured.namespace}. Current namespace is ${namespace ?? "unenrolled"}.\n`,
    );
    io.stdout.write(`Enrollment dependencies ${JSON.stringify(counts)}\n`);
    if (clusterLost ? !engineId : Object.values(counts).some((n) => n > 0)) {
      io.stderr.write(
        "Cannot enroll with the current engine and outstanding dependencies. Review the counts above.\n",
      );
      return 1;
    }
    io.stdout.write(
      clusterLost
        ? "This retires the old engine without verified stops and marks files lost. Confirm the old cluster or namespace is gone or will be torn down externally. Enter the OLD cluster UID and namespace separated by a space.\n"
        : "Enroll a new device engine and retire any current enrollment? [y/N] ",
    );
    const answer = (await readLine(io.stdin as never))?.trim();
    if (!answer || (!clusterLost && !/^y(es)?$/i.test(answer))) return 1;
    await cli.enroll({ engineId, measured, ...(clusterLost && { lost: answer }) });
    io.stdout.write("Kubernetes device engine enrolled.\n");
    return 0;
  } catch {
    io.stderr.write(
      "Enrollment failed. Check the cluster, device probe, confirmation and cleanup state.\n",
    );
    return 1;
  } finally {
    await cli?.close();
  }
}
