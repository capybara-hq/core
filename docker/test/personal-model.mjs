import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const hash = (s) => createHash("sha256").update(s).digest("hex");

const model = JSON.parse(readFileSync(process.argv[2], "utf8"));
const roles = ["api", "worker", "gateway"];
for (const role of roles) {
  const kernel = model.services[role];
  assert.equal(kernel.environment.CAPYBARA_EXTENSION_HOST__PERSONAL_STORAGE, "true");
  assert(
    !Object.keys(kernel.environment).some(
      (k) => k.includes("__ISOLATION") || k.includes("AUTO_APPROVE"),
    ),
  );
  for (const slot of ["control", "standard"]) {
    const name = `store-${role}-${slot}`;
    const service = model.services[name];
    assert(service);
    assert.deepEqual(service.command, [kernel.environment.CAPYBARA_DEPLOYMENT__ID, role, slot]);
    assert.equal(service.network_mode, "none");
    assert.equal(service.user, "10001:10001");
    assert.equal(service.read_only, true);
    assert.equal(service.volumes.length, 1);
    assert.equal(service.volumes[0].source, name);
    assert.equal(service.volumes[0].read_only, true);
    assert(
      kernel.volumes.some(
        (v) =>
          v.source === name && v.target === `/run/capybara/personal-store/${slot}` && !v.read_only,
      ),
    );
    assert(!service.secrets && !service.environment && !service.ports);
  }
}
assert.equal(Object.keys(model.services).filter((n) => n.startsWith("store-")).length, 6);
assert.deepEqual(
  Object.values(model.services)
    .flatMap((s) => s.ports ?? [])
    .map((p) => [p.host_ip, p.published]),
  [["127.0.0.1", "3080"]],
);

// Build an inspect fixture independent of the host Docker context.
const plugins = "/var/lib/capybara/plugins";
assert(readFileSync("docker/kernel.Dockerfile", "utf8").split("\n").includes(`VOLUME ${plugins}`));
const containers = {},
  images = {},
  resources = {};
for (const [name, s] of Object.entries(model.services)) {
  const slot = name.startsWith("store-");
  const role = roles.includes(name);
  const entry = slot ? ["/slot"] : ["/fixture"];
  images[s.image] ??= {
    Id: `sha256:${hash(s.image)}`,
    Config: {
      Volumes: [...roles, "init", "ipc-init"].includes(name) ? { [plugins]: {} } : {},
      Entrypoint: entry,
      Env: role ? [`CAPYBARA_ROLES=${name}`] : [],
    },
  };
  const image = images[s.image];
  const args = [...(s.entrypoint ?? entry), ...(s.command ?? [])].map((a) =>
    a.replaceAll("$$", "$"),
  );
  const id = hash(name);
  const labels = {
    ...s.labels,
    "com.docker.compose.project": model.name,
    "com.docker.compose.service": name,
  };
  containers[id] = {
    Name: `/${model.name}-${name}-1`,
    Id: id,
    Image: image.Id,
    Path: args.shift(),
    Args: args,
    Config: {
      Image: s.image,
      Labels: labels,
      Entrypoint: s.entrypoint ?? entry,
      Cmd: s.command,
      User: s.user,
      Env: [
        ...image.Config.Env,
        ...Object.entries(s.environment ?? {}).map(([k, v]) => `${k}=${v}`),
      ],
    },
    State: { Running: true, Status: "running", Health: { Status: "healthy" } },
    HostConfig: {
      ...(slot ? { Binds: [`${model.name}_${name}:/ipc:ro`] } : {}),
      ...(name === "ipc-init"
        ? { Binds: s.volumes.map((v) => `${model.name}_${v.source}:${v.target}:rw`) }
        : {}),
      NetworkMode: s.network_mode ?? `${model.name}_${Object.keys(s.networks)[0]}`,
      ReadonlyRootfs: s.read_only,
      // Docker Engine 29 reports the canonical name of a requested capability.
      CapAdd: s.cap_add?.map((cap) => `CAP_${cap}`),
      CapDrop: s.cap_drop,
      SecurityOpt: s.security_opt,
      IpcMode: s.ipc,
      Memory: +s.mem_limit,
      MemorySwap: +s.memswap_limit,
      PidsLimit: s.pids_limit,
      CpuPeriod: s.cpu_period,
      CpuQuota: s.cpu_quota,
      Ulimits: [
        { Name: "core", Soft: 0, Hard: 0 },
        { Name: "nofile", Soft: 128, Hard: 128 },
      ],
      PortBindings:
        name === "web" ? { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "3080" }] } : {},
    },
    NetworkSettings: {
      Networks: Object.fromEntries(
        Object.keys(s.networks ?? {}).map((n) => [`${model.name}_${n}`, {}]),
      ),
    },
    Mounts: (s.volumes ?? []).map((v) => ({
      ...(slot ? { Mode: "ro", Propagation: "" } : {}),
      ...(name === "ipc-init" ? { Mode: "rw", Propagation: "" } : {}),
      Name: `${model.name}_${v.source}`,
      Source: v.source,
      Driver: "local",
      Type: v.type,
      Destination: v.target,
      RW: !v.read_only,
    })),
  };
  for (const Destination of Object.keys(image.Config.Volumes)) {
    containers[id].Mounts.push({
      Name: hash(name + Destination),
      Driver: "local",
      Type: "volume",
      Destination,
      RW: true,
    });
  }
}
for (const kind of ["volume", "network"]) {
  resources[kind] = {};
  for (const [k, v] of Object.entries(model[`${kind}s`])) {
    resources[kind][v.name] = {
      Name: v.name,
      CreatedAt: "fixture",
      Driver: kind === "volume" ? "local" : "bridge",
      Labels: {
        ...v.labels,
        "com.docker.compose.project": model.name,
        [`com.docker.compose.${kind}`]: k,
      },
    };
  }
}
writeFileSync(
  process.argv[3],
  JSON.stringify({ container: containers, image: images, ...resources }),
);
