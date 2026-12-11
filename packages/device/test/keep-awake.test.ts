import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { parseCommandLine } from "../src/args.js";
import { KeepAwake } from "../src/keep-awake.js";
import { DEFAULT_KEEP_AWAKE, KEEP_AWAKE_MODES } from "../src/state.js";

/** A fake holder process: records its spawn and whether it was killed. */
class FakeChild extends EventEmitter {
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}
function fakeSpawn() {
  const calls: { command: string; args: string[]; child: FakeChild }[] = [];
  const spawn = ((command: string, args: string[]) => {
    const child = new FakeChild();
    calls.push({ command, args, child });
    return child;
  }) as never;
  return { calls, spawn };
}
const make = (platform: NodeJS.Platform = "darwin") => {
  const f = fakeSpawn();
  return { ...f, ka: new KeepAwake({ platform, pid: 321, spawn: f.spawn }) };
};

describe("KeepAwake", () => {
  it("while-busy holds only while operations run", () => {
    const { ka, calls } = make();
    ka.update({ mode: "while-busy", connected: true, busy: false });
    expect(calls).toHaveLength(0);
    expect(ka.state()).toEqual({ mode: "while-busy", held: false });
    ka.update({ mode: "while-busy", connected: true, busy: true });
    expect(calls.map((c) => [c.command, c.args])).toEqual([
      ["/usr/bin/caffeinate", ["-i", "-w", "321"]],
    ]);
    expect(ka.state().held).toBe(true);
    ka.update({ mode: "while-busy", connected: true, busy: true });
    expect(calls).toHaveLength(1);
    ka.update({ mode: "while-busy", connected: true, busy: false });
    expect(calls[0]?.child.killed).toBe(true);
    expect(ka.state().held).toBe(false);
  });

  it("connected holds while connected", () => {
    const { ka, calls } = make();
    ka.update({ mode: "connected", connected: false, busy: true });
    expect(calls).toHaveLength(0);
    ka.update({ mode: "connected", connected: true, busy: false });
    expect(ka.state()).toEqual({ mode: "connected", held: true });
    ka.update({ mode: "connected", connected: false, busy: false });
    expect(calls[0]?.child.killed).toBe(true);
  });

  it("off never spawns", () => {
    const { ka, calls } = make();
    ka.update({ mode: "off", connected: true, busy: true });
    expect(calls).toHaveLength(0);
    expect(ka.state()).toEqual({ mode: "off", held: false });
  });

  it("a mode change releases a holder the new mode does not want", () => {
    const { ka, calls } = make();
    ka.update({ mode: "connected", connected: true, busy: false });
    ka.update({ mode: "while-busy", connected: true, busy: false });
    expect(calls[0]?.child.killed).toBe(true);
  });

  it("linux uses systemd-inhibit", () => {
    const { ka, calls } = make("linux");
    ka.update({ mode: "connected", connected: true, busy: false });
    expect(calls.map((c) => [c.command, c.args])).toEqual([
      [
        "systemd-inhibit",
        [
          "--what=idle:sleep",
          "--mode=block",
          "--who=capybara-device",
          "--why=Capybara device is serving",
          "sleep",
          "infinity",
        ],
      ],
    ]);
  });

  it("a spawn error is unavailable with the reason", () => {
    const { ka, calls } = make();
    ka.update({ mode: "connected", connected: true, busy: false });
    calls[0]?.child.emit("error", new Error("spawn /usr/bin/caffeinate ENOENT"));
    const s = ka.state();
    expect(s.held).toBe(false);
    expect(s.unavailable).toContain("ENOENT");
    // still wanted: no new spawn and the status stays put
    for (let i = 0; i < 3; i++)
      ka.update({ mode: "connected", connected: true, busy: i % 2 === 0 });
    expect(calls).toHaveLength(1);
    expect(ka.state().unavailable).toContain("ENOENT");
    // nothing wanted, then wanted again: tries again
    ka.update({ mode: "connected", connected: false, busy: false });
    expect(ka.state().unavailable).toBeUndefined();
    ka.update({ mode: "connected", connected: true, busy: false });
    expect(calls).toHaveLength(2);
    // a changed mode also tries again
    calls[1]?.child.emit("exit", 1, null);
    ka.update({ mode: "while-busy", connected: true, busy: true });
    expect(calls).toHaveLength(3);
  });

  it("a synchronous spawn failure and an early exit are unavailable too", () => {
    const f = fakeSpawn();
    const throwing = new KeepAwake({
      platform: "linux",
      pid: 1,
      spawn: (() => {
        throw new Error("EACCES");
      }) as never,
    });
    throwing.update({ mode: "connected", connected: true, busy: false });
    expect(throwing.state()).toMatchObject({
      held: false,
      unavailable: expect.stringContaining("EACCES"),
    });
    const ka = new KeepAwake({ platform: "linux", pid: 1, spawn: f.spawn });
    ka.update({ mode: "connected", connected: true, busy: false });
    f.calls[0]?.child.emit("exit", 1, null);
    expect(ka.state()).toMatchObject({
      held: false,
      unavailable: expect.stringContaining("exit 1"),
    });
  });

  it("an unsupported platform is unavailable", () => {
    const { ka } = make("win32");
    ka.update({ mode: "connected", connected: true, busy: false });
    expect(ka.state().unavailable).toContain("win32");
  });

  it("dispose kills the holder", () => {
    const { ka, calls } = make();
    ka.update({ mode: "connected", connected: true, busy: false });
    ka.dispose();
    expect(calls[0]?.child.killed).toBe(true);
    expect(ka.state().held).toBe(false);
  });
});

describe("keep awake is a device setting", () => {
  it("defaults to while-busy until the deployment sends the setting; no CLI command sets it", () => {
    expect(DEFAULT_KEEP_AWAKE).toBe("while-busy");
    expect([...KEEP_AWAKE_MODES]).toEqual(["off", "while-busy", "connected"]);
    expect(() => parseCommandLine(["keep-awake", "connected"])).toThrow(
      "unknown command keep-awake",
    );
  });
});
