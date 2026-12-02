import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  checkMountPath,
  containerHelperLauncher,
  HELPER_LABEL,
  helperContainerArgs,
  helperGone,
} from "../src/exec/helper-launcher.js";

vi.mock("node:child_process", { spy: true });
afterEach(() => vi.mocked(spawn).mockReset());

const base = realpathSync(mkdtempSync(join(tmpdir(), "cap-helper-args-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const image = `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"a".repeat(64)}`;
const o = { deviceId: "dev1", image, user: "1000:1000" };

describe("helper container arguments", () => {
  it("run the pinned image's interpreter confined, with exactly the step's mounts at the same paths", () => {
    const a = join(base, "a");
    const b = join(base, "b");
    mkdirSync(a);
    mkdirSync(b);
    const args = helperContainerArgs(o, "capybara-helper-dev1-x", "print(1)", ["arg"], [a, b, a]);
    expect(args).toEqual([
      "run",
      "--rm",
      "-i",
      "--pull",
      "never",
      "--name",
      "capybara-helper-dev1-x",
      "--label",
      `${HELPER_LABEL}=dev1`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--pids-limit",
      "64",
      "--log-driver",
      "none",
      "--user",
      "1000:1000",
      "--workdir",
      "/",
      "--mount",
      `type=bind,source=${a},target=${a}`,
      "--mount",
      `type=bind,source=${b},target=${b}`,
      "--entrypoint",
      "/usr/bin/python3",
      image,
      "-I",
      "-c",
      "print(1)",
      "arg",
    ]);
    // no mounts: nothing of the host
    expect(helperContainerArgs(o, "n", "s", [], []).filter((x) => x === "--mount")).toEqual([]);
  });

  it("refuses a mount the --mount syntax or a link could widen", () => {
    const comma = join(base, "x,readonly=false");
    mkdirSync(comma);
    const link = join(base, "link");
    symlinkSync(base, link);
    for (const bad of [
      comma,
      link,
      join(base, "missing"),
      "relative/path",
      "/",
      `${base}/`,
      `${base}/../${base.split("/").at(-1)}`,
      join(base, 'quote"'),
    ])
      expect(() => checkMountPath(bad), bad).toThrow(/cannot mount/);
    expect(checkMountPath(base)).toBe(base);
  });
});

function dockerChild(onSpawn?: (child: EventEmitter) => void) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    pid: 42,
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    if (onSpawn) queueMicrotask(() => onSpawn(child));
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  return child;
}

describe("stopping a helper container", () => {
  const name = "capybara-helper-dev1-cleanup";
  const launcher = containerHelperLauncher({ ...o, suffix: () => "cleanup" });

  it("keeps Docker attached while auto-removal is in progress", async () => {
    const attached = dockerChild();
    const killClient = attached.kill;
    const removal = dockerChild();
    // The daemon reports no container with the helper's exact name.
    dockerChild((listed) => listed.emit("close", 0));
    const helper = launcher.spawn("pass", [], []);
    helper.kill("SIGKILL");
    const settled = vi.fn();
    const gone = helperGone(helper).then(settled);

    removal.stderr.write(
      `Error response from daemon: removal of container ${name} is already in progress`,
    );
    removal.emit("close", 1);
    await Promise.resolve();
    expect(killClient).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    attached.emit("close", 137);
    await gone;
    expect(settled).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenLastCalledWith(
      "docker",
      ["ps", "-aq", "--filter", `name=^/${name}$`],
      expect.anything(),
    );
  });

  it("surfaces a failed removal when Docker has not removed the container", async () => {
    const attached = dockerChild();
    const killClient = attached.kill;
    const removal = dockerChild();
    const helper = launcher.spawn("pass", [], []);
    helper.kill("SIGKILL");
    const gone = expect(helperGone(helper)).rejects.toThrow(/could not remove helper container/i);

    removal.stderr.write("Error response from daemon: permission denied");
    removal.emit("close", 1);
    await gone;
    expect(killClient).toHaveBeenCalledWith("SIGKILL");
  });
});
