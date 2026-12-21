import { Readable, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { runDeviceKubernetesEnroll } from "../src/commands/device-kubernetes.js";

function command(answer: string, clusterLost: boolean, devices = 0) {
  const measured = { clusterUid: "measured-uid", namespace: "new", deploymentId: "deployment" };
  const counts = {
    devices,
    resources: 0,
    recovery: 0,
    allocations: 0,
    intents: 0,
    lookups: 0,
    orphans: 0,
  };
  const enroll = vi.fn(async () => ({ engineId: "next", deploymentId: "deployment" }));
  const close = vi.fn(async () => {});
  let output = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      output += chunk;
      done();
    },
  });
  const result = runDeviceKubernetesEnroll(
    clusterLost,
    { stdin: Readable.from([`${answer}\n`]), stdout: stream, stderr: stream },
    async () => ({
      measure: async () => measured,
      state: async () => ({ engineId: "previous", namespace: "old", counts }),
      enroll,
      close,
    }),
  );
  return { result, output: () => output, enroll, measured, close };
}
it("requires affirmative enrollment, refuses dependencies and closes on cancellation", async () => {
  for (const c of [command("no", false), command("yes", false, 1), command("", true)]) {
    expect(await c.result).toBe(1);
    expect(c.enroll).not.toHaveBeenCalled();
    expect(c.close).toHaveBeenCalledOnce();
  }
  const plain = command("yes", false);
  expect(await plain.result).toBe(0);
  expect(plain.enroll).toHaveBeenCalledWith({ engineId: "previous", measured: plain.measured });
});
it("binds the operator input to the measured target and previous engine without printing either UID", async () => {
  const c = command("old-uid old", true, 1);
  expect(await c.result).toBe(0);
  expect(c.enroll).toHaveBeenCalledWith({
    engineId: "previous",
    measured: c.measured,
    lost: "old-uid old",
  });
  expect(c.output()).not.toMatch(/old-uid|measured-uid/);
});
