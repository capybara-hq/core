import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { release } from "node:os";

const mib = 1024 * 1024;
const cgroup = (file) => readFileSync(`/sys/fs/cgroup/${file}`, "utf8").trim();
const stats = (file) =>
  Object.fromEntries(
    cgroup(file)
      .split("\n")
      .map((line) => line.split(" ")),
  );

export default {
  name: "extension-resource-fixture",
  version: "1.0.0",
  sdk: "*",
  provides: [],
  permissions: { tools: ["echo", "cpu", "memory", "fds", "rpc", "limits"] },
  setup(ctx) {
    const tool = (name, handler) =>
      ctx.tools.register(
        { name, description: `Exercise ${name} isolation`, inputSchema: {} },
        handler,
      );
    tool("echo", (payload) => payload);
    tool("limits", () => ({
      release: release(),
      limits: readFileSync("/proc/self/limits", "utf8"),
      pids: cgroup("pids.max"),
      cpu: cgroup("cpu.max"),
    }));
    tool("cpu", async () => {
      await ctx.kv.get("cpu");
      const before = stats("cpu.stat");
      const start = performance.now();
      while (performance.now() - start < 1_200) {
        Math.sqrt(Math.random());
      }
      const after = stats("cpu.stat");
      return {
        elapsedMs: performance.now() - start,
        usedMs: (Number(after.usage_usec) - Number(before.usage_usec)) / 1_000,
        throttledPeriods: Number(after.nr_throttled) - Number(before.nr_throttled),
      };
    });
    tool("memory", async () => {
      const before = Number(stats("memory.events").oom_kill);
      // Keep PID 1 and the RPC worker available to observe the allocation subprocess being killed.
      const allocator = spawn(
        process.execPath,
        [
          "-e",
          `const chunks = [];
           function allocate(count) {
             for (let i = 0; i < count; i++) chunks.push(Buffer.alloc(${mib}, 1));
           }
           allocate(80);
           process.stdout.write("ready");
           process.stdin.once("data", () => {
             let remaining = 176;
             const timer = setInterval(() => {
               allocate(4);
               remaining -= 4;
               if (remaining === 0) clearInterval(timer);
             }, 15);
           });`,
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      const exited = once(allocator, "exit");
      try {
        const ready = await Promise.race([
          once(allocator.stdout, "data").then(([chunk]) => chunk.toString()),
          exited.then(() => ""),
        ]);
        if (ready !== "ready") throw new Error("The memory probe could not start");
        await ctx.kv.get("memory");
        allocator.stdin.end("go");
        const [, signal] = await exited;
        return {
          limit: Number(cgroup("memory.max")),
          swap: Number(cgroup("memory.swap.max")),
          oomKills: Number(stats("memory.events").oom_kill) - before,
          signal,
        };
      } finally {
        allocator.kill();
      }
    });
    tool("rpc", async () => {
      let accepted = 0;
      let overloaded = 0;
      for (let i = 0; i < 72; i += 12) {
        const batch = await Promise.allSettled(Array.from({ length: 12 }, () => ctx.kv.get("rpc")));
        for (const result of batch) {
          if (result.status === "fulfilled") accepted++;
          else if (result.reason?.code === "overloaded") overloaded++;
          else throw result.reason;
        }
      }
      return { accepted, overloaded };
    });
    tool("fds", async () => {
      const descriptors = [];
      let refusal;
      try {
        for (let i = 0; i < 256; i++) descriptors.push(openSync("/dev/null", "r"));
      } catch (error) {
        refusal = error.code;
      }
      try {
        await ctx.kv.get("fds");
        return { opened: descriptors.length, refusal };
      } finally {
        for (const fd of descriptors) closeSync(fd);
      }
    });
  },
};
