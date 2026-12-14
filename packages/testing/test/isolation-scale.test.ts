import { once } from "node:events";
import { createServer } from "node:net";
import { ModelError } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { parseCli } from "../src/isolation-load/cli.js";
import { remoteError } from "../src/isolation-load/process-protocol.js";
import { profileNamed } from "../src/isolation-load/profiles/index.js";
import { measureTogether, runScale, scaleRamp } from "../src/isolation-load/scale.js";
import {
  agentTarget,
  agentToken,
  aliases,
  connectAgent,
  listenAgent,
} from "../src/isolation-load/scale-agent.js";
import { sampleStep } from "../src/isolation-load/scale-resources.js";
import { ScaleRound } from "../src/isolation-load/scale-round.js";
import {
  attachServices,
  type Cleanup,
  cleanup,
  rejectExternalServices,
} from "../src/isolation-load/scale-services.js";
import { transitionEvidence } from "../src/isolation-load/scale-worker.js";

describe("scale", () => {
  it.each([
    [29451, true],
    [29452, true],
    [29453, true],
    [29453, false],
  ] as const)(
    "refuses occupied 127.0.0.1:%i at bootstrap (service host %s)",
    async (port, owner) => {
      const occupied = createServer();
      occupied.listen(port, "127.0.0.1");
      await once(occupied, "listening");
      try {
        const token = agentToken();
        await expect(
          (async () => {
            const unexpected = await listenAgent(token, async () => {}, 29453, owner);
            const peer = await connectAgent(unexpected.port, token);
            await unexpected.done;
            peer.close();
          })(),
        ).rejects.toThrow(`Scale requires free 127.0.0.1:${port}`);
      } finally {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
    },
  );

  it.each(["open", "wrong", "missing", "valid"])(
    "checks cache identity on attach (%s)",
    async (mode) => {
      const stack: Cleanup = [];
      const ticket = {
        pgPort: 29451,
        redisPort: 29452,
        password: agentToken(),
        redisPassword: agentToken(),
        ca: "test",
        nonce: agentToken(),
      };
      vi.spyOn(pg, "Client").mockImplementation(
        class {
          async connect() {}
          async query() {}
          async end() {}
        } as unknown as typeof pg.Client,
      );
      // Check actual wire order, including any implicit commands sent by the client.
      const script = [
        {
          request: "*1\r\n$4\r\nping\r\n",
          reply: mode === "open" ? "+PONG" : "-NOAUTH Authentication required.",
        },
      ];
      if (mode !== "open")
        script.push(
          { request: `*2\r\n$4\r\nauth\r\n$64\r\n${ticket.redisPassword}\r\n`, reply: "+OK" },
          {
            request: "*2\r\n$3\r\nget\r\n$9\r\nscale:run\r\n",
            reply:
              mode === "missing"
                ? "$-1"
                : `$64\r\n${mode === "valid" ? ticket.nonce : agentToken()}`,
          },
        );
      let connections = 0;
      const cache = createServer((socket) => {
        connections++;
        let buffer = "";
        socket.setEncoding("utf8").on("data", (chunk) => {
          buffer += chunk;
          const next = script[0];
          if (!next?.request.startsWith(buffer)) {
            socket.destroy();
            return;
          }
          if (buffer === next.request) {
            script.shift();
            buffer = "";
            socket.write(`${next.reply}\r\n`);
          }
        });
      });
      cache.listen(29452, "127.0.0.1");
      try {
        await once(cache, "listening");
        const result = attachServices(stack, ticket);
        if (mode === "valid") {
          const url = new URL((await result).pgAdminUrl);
          expect(url.searchParams.get("sslmode")).toBe("verify-full");
          expect(url.searchParams.get("sslrootcert")).toMatch(/\/ca\.crt$/);
        } else
          await expect(result).rejects.toThrow(
            mode === "open" ? "requires NOAUTH" : "nonce mismatch",
          );
        expect(connections).toBe(1);
        expect(script.length).toBe(0);
      } finally {
        vi.restoreAllMocks();
        await new Promise<void>((resolve) => cache.close(() => resolve()));
        await cleanup(stack);
      }
    },
  );

  it("records step-local host and service usage without disclosing IDs", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async (id: string) => ({
        cpuNs: performance.now() * 1000,
        memoryBytes: id === "pg-id" ? 100 : 200,
      }));
      const result = await sampleStep(
        { postgres: "pg-id", valkey: "cache-id" },
        async () => {
          await vi.advanceTimersByTimeAsync(11000);
          return 1;
        },
        read,
      );
      expect(result.samples).toHaveLength(3);
      expect(result.samples[1]).toMatchObject({
        elapsedMs: 10000,
        nonFreeBytes: expect.any(Number),
        postgres: { memoryBytes: 100, cpuNs: expect.any(Number) },
        valkey: { memoryBytes: 200 },
      });
      expect(result.samples[1]).toHaveProperty("busyPercent");
      expect(JSON.stringify(result)).not.toContain("-id");
      const secondary = await sampleStep(undefined, async () => 1, read);
      expect(secondary.samples[0]).not.toHaveProperty("postgres");
      await expect(
        sampleStep(
          undefined,
          async () => {
            throw new Error("stop");
          },
          read,
        ),
      ).rejects.toThrow("stop");
      expect(read).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("limits controller forwarding to the reserved agent listener", () => {
    expect(agentTarget(29453)).toBe("127.0.0.1:29453");
    for (const port of [29451, 29452, 22, 65535])
      expect(() => agentTarget(port)).toThrow("Invalid agent port");
  });
  it.each([
    [5432, 29452],
    [29451, 6379],
    [29452, 29451],
    [29451, 29451],
  ])("refuses service targets %i and %i before setup", async (pgPort, redisPort) => {
    const stack: Cleanup = [];
    try {
      await expect(
        attachServices(
          stack,
          { pgPort, redisPort, password: "", redisPassword: "", nonce: "", ca: "" },
          "--invalid",
        ),
      ).rejects.toThrow("Invalid service port");
      expect(stack).toHaveLength(0);
    } finally {
      await cleanup(stack);
    }
  });

  it("runs one synchronized ladder across two loopback agents and bisects a single replica miss", async () => {
    const servers = await Promise.all(
      [0, 1].map(async (index) => {
        const token = agentToken();
        const seen: number[] = [];
        const server = await listenAgent(token, async (peer) => {
          for (;;) {
            const request = await peer.read<{ members: number }>();
            if (!request.members) return;
            seen.push(request.members);
            await peer.write({
              members: request.members,
              misses: index === 1 && request.members >= 2000 ? ["warm-p95"] : [],
            });
          }
        });
        expect(server.host).toBe("127.0.0.1");
        const peer = await connectAgent(server.port, token);
        return { server, peer, seen };
      }),
    );
    try {
      const result = await scaleRamp(
        2,
        1800,
        { startMembers: 1000, growth: 2, maxSteps: 4, bisect: true },
        async (members) =>
          Promise.all(
            servers.map(async ({ peer }) => {
              await peer.write({ members });
              return peer.read<{ members: number; misses: string[] }>();
            }),
          ),
      );
      expect(result.members).toBe(3000);
      expect(result.ratio).toBeCloseTo(3000 / 3600);
      expect(result.steadyRuns).toBe(60);
      expect(result.burstRuns).toBe(90);
      expect(servers.map((s) => s.seen)).toEqual([
        [1000, 2000, 1500],
        [1000, 2000, 1500],
      ]);
      expect(profileNamed("scale").replicas).toEqual([2, 3]);
    } finally {
      await Promise.all(
        servers.map(async ({ peer, server }) => {
          await peer.write({ members: 0 });
          await server.done;
          peer.close();
        }),
      );
    }
  });
  it("does not reuse a token, accept a bad one or echo input", async () => {
    const token = agentToken();
    const server = await listenAgent(token, async (peer) => {
      await peer.read();
    });
    const bad = agentToken();
    await expect(connectAgent(server.port, bad)).rejects.toThrow(/^Scale connection closed$/);
    const client = await connectAgent(server.port, token);
    await expect(connectAgent(server.port, token)).rejects.toThrow();
    await client.write("done");
    await server.done;
    client.close();
  });
  it("refuses an existing deployment before doing any work", () => {
    for (const name of [
      "CAPYBARA_DB__URL",
      "CAPYBARA_REDIS__URL",
      "CAPYBARA_TEST_PG_ADMIN_URL",
      "PGHOST",
      "DATABASE_URL",
      "REDIS_URL",
    ])
      expect(() => rejectExternalServices({ [name]: "existing" })).toThrow(/external/);
    expect(() => rejectExternalServices({})).not.toThrow();
  });
  it("rejects SSH options, duplicate hosts and non-reference counts", () => {
    for (const arg of ["-oProxyCommand=x,a", "a,a", "a", "a,b,c,d", "a,b x"])
      expect(() => aliases(arg)).toThrow();
  });
  it("fails closed on missing or mismatched replica data", async () => {
    const config = { startMembers: 500, growth: 2, maxSteps: 2, bisect: true };
    await expect(
      scaleRamp(2, 500, config, async () => [{ members: 500, misses: [] }]),
    ).rejects.toThrow();
    await expect(scaleRamp(2, 0, config, async () => [])).rejects.toThrow();
  });
});

it("synchronizes real round barriers over two independent agent sessions", async () => {
  const seen: string[][] = [[], []];
  const agents = await Promise.all(
    seen.map(async (events, index) => {
      const token = agentToken();
      const server = await listenAgent(token, async (peer) => {
        const { members } = await peer.read<{ members: number }>();
        const round = new ScaleRound(
          peer,
          index,
          2,
          { pgAdminUrl: "", redisUrl: "", pgRttMs: 1 },
          "",
          false,
          false,
        );
        const orgs = await round.sync("orgs", index === 0 ? ["one"] : []);
        events.push(...orgs);
        await round.sync("ready");
        await peer.write({ stage: "measured", value: { members, misses: [] } });
      });
      return { server, peer: await connectAgent(server.port, token) };
    }),
  );
  try {
    const result = await measureTogether(
      agents.map((a) => a.peer),
      { task: "ramp", members: 500 },
    );
    expect(result.map((m) => m.members)).toEqual([500, 500]);
    expect(seen).toEqual([["one"], ["one"]]);
    await Promise.all(agents.map((a) => a.server.done));
  } finally {
    for (const a of agents) a.peer.close();
  }
});
it("invalidates a rolling interval with a throughput dip even when calls complete", () => {
  const interval = { event: "cutover", start: 5000, end: 7000 };
  const good = {
    workload: "model" as const,
    issuedAt: 4800,
    endedAt: 6800,
    ok: true,
    deltas: 40,
    latencyMs: 2000,
  };
  expect(transitionEvidence([good], interval, 1, 20).pass).toBe(true);
  expect(transitionEvidence([{ ...good, latencyMs: 3000 }], interval, 1, 20).pass).toBe(false);
  expect(transitionEvidence([good], interval, 2, 20).pass).toBe(false);
  expect(transitionEvidence([good, { ...good, ok: false }], interval, 1, 20).pass).toBe(false);
});
it("unwinds every resource in reverse order, even if a stop fails", async () => {
  const seen: number[] = [];
  const stack = [1, 2, 3].map((id) => async () => {
    seen.push(id);
    if (id === 2) throw new Error("sensitive");
  });
  await expect(cleanup(stack)).rejects.toThrow(/^Scale cleanup failed$/);
  await cleanup(stack);
  expect(seen).toEqual([3, 2, 1]);
});
it("requires the matching baseline path and keeps shortened ramps out of scale", () => {
  expect(() => parseCli(["--profile", "scale"])).toThrow();
  expect(() => parseCli(["--profile", "scale", "--baseline", "one", "--steady", "1s"])).toThrow();
  expect(parseCli(["--profile", "scale", "--baseline", "one"])?.baseline).toBe("one");
  expect(remoteError(new ModelError("aborted", "lost")).code).toBe("aborted");
});

it("refuses deployment database settings at scale entry before any SSH or file access", async () => {
  const prior = process.env.CAPYBARA_DB__URL;
  process.env.CAPYBARA_DB__URL = "existing-deployment";
  try {
    await expect(runScale("unused", "unused")).rejects.toThrow(
      /^Scale refuses external database or cache configuration$/,
    );
  } finally {
    if (prior === undefined) delete process.env.CAPYBARA_DB__URL;
    else process.env.CAPYBARA_DB__URL = prior;
  }
});
