import { randomBytes } from "node:crypto";
import { FakeAgentServices } from "../helpers/fake-agent-services.js";
import { completeFrame, type FakeEngine, jsonReply, multiplexed } from "./device-engine-fakes.js";

/** The agent's canonical JSON (image contract v2): keys sorted at every level, no whitespace. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function frame(value: unknown) {
  const body = Buffer.from(canonical(value));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

type Status = "created" | "running" | "paused" | "exited";
interface Container {
  id: string;
  name: string;
  body: Record<string, unknown>;
  status: Status;
}

/**
 * A device Engine with Docker's semantics for the requests the Docker transport sends (volumes,
 * containers by name, execs), answering inspects in dockerd 29's shape (empty lists null,
 * `ReadOnly: false` dropped), and an in-container agent that answers the v2 frames over the
 * attached exec's tunnel. It sits behind the real guard, so every request it sees passed it.
 */
/** The HostConfig fields dockerd 29.10 answers for the profile's create beyond its own (probed). */
const DOCKERD_HOST_DEFAULTS: Record<string, unknown> = {
  Binds: null,
  ContainerIDFile: "",
  LogConfig: { Type: "local", Config: {} },
  PortBindings: {},
  RestartPolicy: { Name: "no", MaximumRetryCount: 0 },
  AutoRemove: false,
  VolumeDriver: "",
  VolumesFrom: null,
  ConsoleSize: [0, 0],
  CapAdd: null,
  Dns: null,
  DnsOptions: null,
  DnsSearch: null,
  ExtraHosts: null,
  GroupAdd: null,
  Cgroup: "",
  Links: null,
  OomScoreAdj: 0,
  PublishAllPorts: false,
  Isolation: "",
  CpuShares: 0,
  CgroupParent: "",
  BlkioWeight: 0,
  BlkioWeightDevice: null,
  BlkioDeviceReadBps: null,
  BlkioDeviceWriteBps: null,
  BlkioDeviceReadIOps: null,
  BlkioDeviceWriteIOps: null,
  CpuPeriod: 0,
  CpuQuota: 0,
  CpuRealtimePeriod: 0,
  CpuRealtimeRuntime: 0,
  CpusetCpus: "",
  CpusetMems: "",
  Devices: null,
  DeviceCgroupRules: null,
  DeviceRequests: null,
  MemoryReservation: 0,
  MemorySwappiness: null,
  OomKillDisable: false,
  Ulimits: null,
  CpuCount: 0,
  CpuPercent: 0,
  IOMaximumIOps: 0,
  IOMaximumBandwidth: 0,
  MaskedPaths: [
    "/proc/acpi",
    "/proc/asound",
    "/proc/interrupts",
    "/proc/kcore",
    "/proc/keys",
    "/proc/latency_stats",
    "/proc/sched_debug",
    "/proc/scsi",
    "/proc/timer_list",
    "/proc/timer_stats",
    "/sys/devices/virtual/powercap",
    "/sys/firmware",
  ],
  ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
};

export function startDockerSim(engine: FakeEngine, agentDigest: string) {
  const volumes = new Map<string, Record<string, unknown>>();
  const containers = new Map<string, Container>();
  const execs = new Map<string, { container: Container; cmd: string[]; user: string }>();
  const files = new Map<string, Buffer>();
  const empty = (status = 204) => `HTTP/1.1 ${status} Status\r\nContent-Length: 0\r\n\r\n`;
  const missing = () => jsonReply(404, { message: "No such object" });
  const services = new FakeAgentServices();
  /** A container's networks: its NetworkMode and its named endpoints. */
  const networksOf = (c: Container) => {
    const host = c.body.HostConfig as Record<string, unknown>;
    const endpoints = (c.body.NetworkingConfig as { EndpointsConfig?: object } | undefined)
      ?.EndpointsConfig;
    return [...new Set([String(host.NetworkMode), ...Object.keys(endpoints ?? {})])];
  };
  const healthy = (c: Container) =>
    c.status === "running" && c.body.Healthcheck !== undefined && sim.health === "healthy";
  const sim = {
    incarnation: "one",
    volumes,
    containers,
    files,
    /** The answer of every running container's readiness probe. */
    health: "healthy" as "healthy" | "starting" | "unhealthy",
    /** Called with every request before the sim answers it. */
    onRequest: undefined as ((method: string, path: string) => void) | undefined,
    networksOf,
    /**
     * Whether a running container can reach anything outside the Engine host: directly, on a
     * network that is not internal, or through a serving proxy (the egress image's container)
     * that shares one of its networks and itself sits on a network that is not internal.
     */
    egressPath(name: string, egressImage: string): boolean {
      const c = containers.get(name);
      if (!c || c.status !== "running") return false;
      const external = (n: string) =>
        n !== "none" && engine.networks.get(n)?.Internal !== true && engine.networks.has(n);
      const own = networksOf(c);
      if (own.some(external)) return true;
      return [...containers.values()].some(
        (proxy) =>
          proxy !== c &&
          proxy.body.Image === egressImage &&
          healthy(proxy) &&
          networksOf(proxy).some((n) => own.includes(n)) &&
          networksOf(proxy).some(external),
      );
    },
    /** The commands the agent started (exec and background.start), with their frames. */
    commands: [] as { sub: string; frame: Record<string, unknown> }[],
    /** The frames the agent received, by subcommand. */
    frames: [] as { sub: string; frame: Record<string, unknown> }[],
    /** Edits every container inspect answer (a hostile Engine). */
    inspectHook: undefined as ((info: Record<string, unknown>) => void) | undefined,
    /** Overrides one agent answer; undefined keeps the simulated one. */
    agent: undefined as ((sub: string, value: unknown) => unknown) | undefined,
    inspect(c: Container) {
      const body = c.body;
      const host = body.HostConfig as Record<string, unknown>;
      const mounts = (host.Mounts as Record<string, unknown>[]) ?? [];
      return {
        Id: c.id,
        Name: `/${c.name}`,
        Image: `sha256:${"c".repeat(64)}`,
        State: {
          Status: c.status,
          Running: c.status === "running" || c.status === "paused",
          Paused: c.status === "paused",
          ...(body.Healthcheck !== undefined &&
            c.status === "running" && {
              Health: { Status: sim.health, FailingStreak: 0, Log: [] },
            }),
        },
        Config: {
          Image: body.Image,
          User: body.User ?? "",
          Cmd: body.Cmd,
          ...(body.Healthcheck !== undefined && { Healthcheck: body.Healthcheck }),
          Entrypoint: null,
          Env: [...((body.Env as string[]) ?? []), "PATH=/usr/bin"],
          WorkingDir: body.WorkingDir,
          Labels: body.Labels ?? {},
        },
        HostConfig: {
          ...DOCKERD_HOST_DEFAULTS,
          ...host,
          Mounts: mounts.map((m) =>
            Object.fromEntries(Object.entries(m).filter(([k, v]) => k !== "ReadOnly" || v)),
          ),
        },
        AppArmorProfile: "docker-default",
        Mounts: mounts.map((m) => ({
          Type: "volume",
          Name: m.Source,
          Destination: m.Target,
          Driver: (volumes.get(String(m.Source))?.Driver as string) ?? "local",
          RW: m.ReadOnly !== true,
        })),
        NetworkSettings: {
          Networks: Object.fromEntries(
            networksOf(c).map((n) => [
              n,
              {
                NetworkID: "f".repeat(64),
                IPAddress: n.endsWith("-net") ? "172.20.0.3" : "172.30.0.9",
              },
            ]),
          ),
        },
      };
    },
  };
  engine.reply = (r) => {
    const [path = "", query = ""] = r.path.split("?");
    const q = new URLSearchParams(query);
    const p = path.slice("/v1.44".length);
    const body = r.body.length ? JSON.parse(r.body.toString()) : undefined;
    if (/^upgrade: *tcp$/im.test(r.head)) return undefined;
    sim.onRequest?.(r.method, p);
    if (r.method === "POST" && p === "/networks/create") {
      if (engine.networks.has(body.Name)) return jsonReply(409, { message: "network exists" });
      engine.networks.set(body.Name, {
        Driver: body.Driver ?? "bridge",
        Scope: "local",
        EnableIPv4: true,
        EnableIPv6: body.EnableIPv6 ?? false,
        Internal: body.Internal ?? false,
        Attachable: false,
        Ingress: false,
        ConfigFrom: { Network: "" },
        ConfigOnly: false,
        Options: {
          ...(body.Options ?? {}),
          "com.docker.network.enable_ipv4": "true",
          "com.docker.network.enable_ipv6": "false",
        },
        IPAM: { Driver: "default", Options: {}, Config: [{ Subnet: "172.20.0.0/16" }] },
        Labels: body.Labels ?? {},
        Containers: {},
      });
      return jsonReply(201, { Id: randomBytes(32).toString("hex"), Warning: "" });
    }
    const net = /^\/networks\/([^/]+)$/.exec(p)?.[1];
    if (r.method === "DELETE" && net) {
      if (!engine.networks.has(net)) return missing();
      if ([...containers.values()].some((c) => networksOf(c).includes(net)))
        return jsonReply(403, { message: "error while removing network: has active endpoints" });
      engine.networks.delete(net);
      return empty();
    }
    const image = /^\/images\/(.+)\/json$/.exec(p)?.[1];
    if (r.method === "GET" && image && engine.images.has(image))
      return jsonReply(200, {
        Id: `sha256:${"c".repeat(64)}`,
        RepoDigests: [image],
        Config: { Cmd: ["/opt/cap/init"], Entrypoint: null, Volumes: null },
      });
    if (r.method === "POST" && p === "/images/create") {
      const image = q.get("fromImage") ?? "";
      engine.images.add(image);
      const lines = [
        { status: "Pulling" },
        { status: `Status: Downloaded newer image for ${image}` },
      ];
      return jsonReply(200, lines.map((line) => JSON.stringify(line)).join("\n"));
    }
    if (r.method === "POST" && p === "/volumes/create") {
      if (!volumes.has(body.Name))
        volumes.set(body.Name, {
          Name: body.Name,
          Driver: body.Driver ?? "local",
          Labels: body.Labels ?? {},
          Options: body.DriverOpts ?? null,
          Scope: "local",
        });
      return jsonReply(201, volumes.get(body.Name));
    }
    let m = /^\/volumes\/([^/]+)$/.exec(p);
    if (m) {
      const name = m[1] as string;
      if (!volumes.has(name)) return missing();
      if (r.method === "GET") return jsonReply(200, volumes.get(name));
      for (const c of containers.values())
        if (
          (c.body.HostConfig as { Mounts: { Source: string }[] }).Mounts.some(
            (x) => x.Source === name,
          )
        )
          return jsonReply(409, { message: "volume in use" });
      volumes.delete(name);
      return empty();
    }
    if (r.method === "POST" && p === "/containers/create") {
      const name = q.get("name") ?? "";
      if (containers.has(name)) return jsonReply(409, { message: "Conflict" });
      const c = { id: randomBytes(32).toString("hex"), name, body, status: "created" as Status };
      containers.set(name, c);
      return jsonReply(201, { Id: c.id, Warnings: [] });
    }
    m = /^\/containers\/([^/]+)(?:\/([a-z]+))?$/.exec(p);
    if (m) {
      // By name or by full Id, as dockerd resolves a container reference.
      const ref = m[1] as string;
      const c = containers.get(ref) ?? [...containers.values()].find((x) => x.id === ref);
      if (!c) return missing();
      const verb = m[2];
      if (r.method === "GET" && verb === "json") {
        const info = sim.inspect(c) as Record<string, unknown>;
        sim.inspectHook?.(info);
        return jsonReply(200, info);
      }
      if (r.method === "DELETE" && !verb) {
        if (c.status === "running" && q.get("force") !== "true")
          return jsonReply(409, { message: "running" });
        containers.delete(c.name);
        return empty();
      }
      const moves: Record<string, [Status[], Status]> = {
        start: [["created", "exited"], "running"],
        pause: [["running"], "paused"],
        unpause: [["paused"], "running"],
        stop: [["running"], "exited"],
        kill: [["running"], "exited"],
      };
      const move = verb ? moves[verb] : undefined;
      if (r.method === "POST" && move) {
        if (!move[0].includes(c.status)) return jsonReply(409, { message: "state" });
        c.status = move[1];
        return empty();
      }
      if (r.method === "POST" && verb === "exec") {
        if (c.status !== "running") return jsonReply(409, { message: "not running" });
        const id = randomBytes(32).toString("hex");
        execs.set(id, { container: c, cmd: body.Cmd, user: body.User });
        return jsonReply(201, { Id: id });
      }
    }
    m = /^\/exec\/([^/]+)\/json$/.exec(p);
    if (m && r.method === "GET") {
      const id = m[1] as string;
      const exec = execs.get(id);
      if (!exec) return missing();
      return jsonReply(200, {
        ID: id,
        ContainerID: exec.container.id,
        Running: false,
        ExitCode: null,
        OpenStdin: true,
        ProcessConfig: {
          tty: false,
          entrypoint: exec.cmd[0],
          arguments: exec.cmd.slice(1),
          privileged: false,
          user: exec.user,
        },
        Pid: 0,
      });
    }
    return undefined;
  };
  engine.tunnel = (request, stdin) => {
    const bytes = completeFrame(stdin);
    if (!bytes) return undefined;
    const id = /\/exec\/([^/]+)\/start$/.exec(request.path)?.[1] ?? "";
    const exec = execs.get(id);
    execs.delete(id);
    const sub = exec?.cmd[1] ?? "";
    const f = JSON.parse(bytes.toString()) as Record<string, unknown>;
    sim.frames.push({ sub, frame: f });
    function service() {
      if (f.incarnation !== sim.incarnation)
        return {
          t: "result",
          ok: false,
          error: { code: "invalid_frame", message: "Invalid field: incarnation" },
        };
      const value = services.run(sub, exec?.cmd[2] ?? "", f, sim.incarnation);
      return { t: "result", ok: true, value };
    }
    const result = sub.startsWith("service.") ? service() : answer(sub, f);
    const value = sim.agent?.(sub, result) ?? result;
    return multiplexed([2, "diagnostics\n"], [1, frame(value)]);
  };
  const commands = sim.commands;
  function answer(sub: string, f: Record<string, unknown>) {
    const ok = (value: unknown) => ({ t: "result", ok: true, value });
    if (f.agentDigest !== agentDigest)
      return { t: "result", ok: false, error: { code: "agent_digest_mismatch", message: "" } };
    const path = String(f.path ?? "");
    switch (sub) {
      case "settle":
        return ok({ incarnation: sim.incarnation, swept: 0 });
      case "harden":
        return ok({ hardened: true, incarnation: sim.incarnation });
      case "version":
        return ok({ contract: 2, treeSha256: agentDigest, ptraceScope: 1, workspaceChecked: true });
      case "file.write": {
        const data = Buffer.from(String(f.bytes), "base64");
        files.set(path, data);
        return ok({ written: data.length });
      }
      case "file.read": {
        const data = files.get(path);
        if (!data) return ok({ bytes: null });
        const max = Number(f.maxBytes);
        return ok({
          bytes: data.subarray(0, max).toString("base64"),
          truncated: data.length > max,
        });
      }
      case "file.stat": {
        const data = files.get(path);
        return ok(data ? { size: data.length, isDir: false } : null);
      }
      case "list": {
        const names = [...files.keys()]
          .filter((k) => k.startsWith(`${path}/`))
          .map((k) => k.slice(path.length + 1).split("/")[0] as string);
        const unique = [...new Set(names)].sort();
        return ok({
          entries: unique.map((name) => ({ name, isDir: !files.has(`${path}/${name}`) })),
          truncated: false,
        });
      }
      case "exec":
      case "background.start":
        commands.push({ sub, frame: f });
        return ok({
          accepted: true,
          pid: 42,
          startTime: 1234,
          bootId: "boot",
          incarnation: sim.incarnation,
          startedAt: "2026-12-19T00:00:00.000Z",
        });
      case "status":
        return ok({ state: "exited", exitCode: 0, startedAt: "2026-12-19T00:00:00.000Z" });
      case "tail":
        return ok(
          Number(f.offset) === 0
            ? {
                chunks: [{ stream: "stdout", text: "ok\n" }],
                next: 3,
                done: true,
                truncated: false,
              }
            : { chunks: [], next: Number(f.offset), done: true, truncated: false },
        );
      case "kill":
        services.run("kill", "", f);
        return ok({ killed: f.tags, stopped: f.tags });
      case "scan":
        return ok(
          [...files.keys()]
            .filter((k) => k.startsWith(`${path}/`) && k.endsWith("/AGENTS.md"))
            .map((k) => k.slice(0, -"/AGENTS.md".length))
            .map((dir) => ({ path: dir, suggestedName: dir.slice(dir.lastIndexOf("/") + 1) })),
        );
      default:
        return { t: "result", ok: false, error: { code: "unknown_subcommand", message: "" } };
    }
  }
  return sim;
}
