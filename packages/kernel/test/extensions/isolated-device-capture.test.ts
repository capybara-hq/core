import { expect, it } from "vitest";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";

const connect = {
  origin: "https://api.example.invalid",
  method: "POST",
  path: "/v2/sandboxes/sb7/connect",
  headers: { "X-API-Key": "test-key", "Content-Type": "application/json" },
  query: {},
  body: { timeout: 300, memory: false },
};
const keys = { apiKey: "test-key" };

it("records the decoded request without retaining the key and returns the scripted identity", () => {
  const endpoint = capture("e2b", ["connect"], keys);
  expect(endpoint.receive(connect)).toStrictEqual({ sandboxID: "sb7", state: "running" });
  endpoint.done();
  expect(endpoint.requests).toHaveLength(1);
  expect(JSON.stringify(endpoint.requests)).not.toContain("test-key");
});

it.each([
  ["nested field", { ...connect, body: { timeout: 300, memory: true } }],
  ["undefined extra key", { ...connect, body: { ...connect.body, extension: undefined } }],
  ["target", { ...connect, path: "/v2/sandboxes/sb8/connect" }],
  ["credential", { ...connect, headers: { ...connect.headers, "X-API-Key": "wrong" } }],
])("refuses a changed %s before returning a response", (_, request) => {
  const endpoint = capture("e2b", ["connect"], keys);
  expect(() => endpoint.receive(request)).toThrow("Request mismatch");
});

it("enforces order and detects missing and surplus requests", () => {
  const endpoint = capture("docker", ["start", "pause"]);
  const start = {
    origin: "http://engine.invalid",
    method: "POST",
    path: "/v1.45/containers/c7/start",
    headers: {},
    query: {},
  };
  const pause = { ...start, path: "/v1.45/containers/c7/pause" };
  expect(() => capture("docker", ["start"]).receive(pause)).toThrow("Request mismatch");
  endpoint.receive(start);
  expect(() => endpoint.done()).toThrow("Missing request");
  endpoint.receive(pause);
  endpoint.done();
  expect(endpoint.requests).toStrictEqual([start, pause]);
  expect(() => endpoint.receive(start)).toThrow("Unexpected request");
});
it("checks secure input at the supervisor and the negotiated connection", () => {
  const endpoint = capture("local", ["streamOpen"]);
  const open = {
    deviceId: "d7",
    expectedConnectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
    maxFrameBytes: 65536,
    frame: { type: "stream-open", streamId: "s7", body: { service: "demo.echo" } },
  };
  expect(() =>
    capture("local", ["streamOpen"]).receive({ ...open, expectedConnectionId: "conn8" }),
  ).toThrow("Request mismatch");
  endpoint.receive(open);
  endpoint.done();
  const stdin = capture("docker", ["stdin"], { secureInput: "private!" });
  const input = { destination: "exec7/stdin", bytes: 8, data: "private!" };
  expect(() =>
    capture("docker", ["stdin"], { secureInput: "private!" }).receive({
      ...input,
      data: "redacted",
    }),
  ).toThrow("Request mismatch");
  stdin.receive(input);
  stdin.done();
  expect(JSON.stringify(stdin.requests)).not.toContain("private!");
});

it("fails the whole trace if the sender swallows a mismatch and retries", () => {
  const endpoint = capture("e2b", ["connect"], keys);
  const hidden = Object.defineProperty({ ...connect }, "extra", { value: 42 });
  expect(() => endpoint.receive(hidden)).toThrow("Request mismatch");
  endpoint.receive(connect);
  expect(endpoint.requests).toHaveLength(2);
  expect(() => endpoint.done()).toThrow("Rejected request");
});

it("requires the configured byte length even for multibyte input", () => {
  expect(() => capture("docker", ["stdin"], { secureInput: "é1234567" })).toThrow(
    "invalid test secret",
  );
});

// Independent sender samples. Only the receiving endpoint decodes the serialized data.
// The 51-byte Docker name uses the lifecycle UUID for readability and uniqueness only.
// It carries no authority. Identity and stop checks require the labels and container ID.
const create = {
  method: "POST",
  origin: "http://engine.invalid",
  path: "/v1.45/containers/create",
  query: { name: "cap-device-d7-g01941f29-7c00-4000-8000-000000000001" },
  headers: { "Content-Type": "application/json" },
  body: {
    Cmd: ["/opt/cap/init"],
    User: "1000:1000",
    WorkingDir: "/workspace",
    Env: ["LANG=C.UTF-8"],
    Image:
      "registry.invalid/sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    Labels: {
      device: "cap-device-d7",
      owner: "kernel",
      role: "instance",
      generation: "01941f29-7c00-4000-8000-000000000001",
      fence: "9",
      binding: "01941f29-7c00-4000-8000-000000000004",
    },
    HostConfig: {
      NetworkMode: "net7",
      Privileged: false,
      CapDrop: ["ALL"],
      CapAdd: [],
      Devices: [],
      SecurityOpt: ["no-new-privileges", "seccomp=builtin", "apparmor=docker-default"],
      PidMode: "",
      UsernsMode: "",
      UTSMode: "",
      IpcMode: "private",
      CgroupnsMode: "private",
      Binds: [],
      PortBindings: {},
      ReadonlyRootfs: true,
      Mounts: [
        { Source: "fs7", Type: "volume", ReadOnly: false, Target: "/workspace" },
        { Source: "skills7", Type: "volume", ReadOnly: true, Target: "/opt/skills" },
        { Source: "services7", Type: "volume", ReadOnly: false, Target: "/var/lib/cap" },
      ],
      Tmpfs: {
        "/tmp": "size=64m,uid=1000,mode=0700,nosuid,nodev",
        "/run/cap": "size=8m,uid=1000,mode=0700,nosuid,nodev",
      },
      MemorySwap: 536870912,
      Memory: 536870912,
      ShmSize: 67108864,
      PidsLimit: 128,
      Runtime: "runc",
      Init: true,
      NanoCpus: 1000000000,
    },
  },
};

it("decodes the exact Docker create before issuing its container id", () => {
  const endpoint = capture("docker", ["create"]);
  expect(endpoint.receiveJson(JSON.stringify(create))).toStrictEqual({ Id: "c7" });
  endpoint.done();
});

it.each(["delete", "extra", "value"])(
  "rejects a serialized HostConfig change (%s) and poisons completion",
  (kind) => {
    const endpoint = capture("docker", ["create"]);
    const request = structuredClone(create);
    const host: Record<string, unknown> = request.body.HostConfig;
    if (kind === "delete") delete host.ReadonlyRootfs;
    if (kind === "extra") host.PublishAllPorts = false;
    if (kind === "value") host.MemorySwap = 1;
    expect(() => endpoint.receiveJson(JSON.stringify(request))).toThrow("Request mismatch");
    expect(() => endpoint.done()).toThrow("Rejected request");
  },
);

// The command keeps its RPC timeout. Only the network lease carries a transport bound.
const localExec = {
  deviceId: "d7",
  expectedConnectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
  maxFrameBytes: 65536,
  frame: {
    type: "req",
    id: "r5",
    deadlineMs: 10000,
    body: {
      op: "exec",
      args: {
        command: "printf ok",
        cwd: "/workspace",
        env: { LANG: "C.UTF-8" },
        timeoutMs: 5000,
        maxOutputBytes: 4096,
        tag: "01d1a949-e568-7000-8000-000000000007",
        actor: { accountId: "a7", conversationId: "conv7", runId: "run7" },
        rules: { writeRoots: ["/workspace"], privateHosts: [], publicNetwork: "open" },
        authoritySource: "auto",
      },
    },
  },
};
it("pins the command source and RPC timeout", () => {
  const endpoint = capture("local", ["exec"]);
  expect(endpoint.receive(localExec)).toMatchObject({ id: "r5" });
  endpoint.done();
});
it("rejects a transport bound on an owner command", () => {
  const frame = { ...localExec.frame, transportBoundMs: 5000 };
  expect(() => capture("local", ["exec"]).receive({ ...localExec, frame })).toThrow(
    "Request mismatch",
  );
});

it("requires the full five-second transport bound on a network lease", () => {
  const frame = {
    type: "req",
    id: "r24",
    deadlineMs: 10000,
    transportBoundMs: 5000,
    body: {
      op: "service.network",
      service: "demo.echo",
      epoch: "e7",
      revision: 2,
      expiresAt: 2000000000000,
      scopes: [],
    },
  };
  const endpoint = capture("local", ["network"]);
  endpoint.receive({ ...localExec, frame });
  endpoint.done();
  expect(() =>
    capture("local", ["network"]).receive({
      ...localExec,
      frame: { ...frame, transportBoundMs: 50 },
    }),
  ).toThrow("Request mismatch");
});

const secrets = {
  secretEnv: "env-only",
  secureInput: "in-only!",
  envdToken: "token",
  userAuth: "user",
};
const dockerExec = {
  origin: "http://engine.invalid",
  method: "POST",
  path: "/v1.45/containers/c7/exec",
  headers: { "Content-Type": "application/json" },
  query: {},
  body: {
    User: "1000:1000",
    WorkingDir: "/workspace",
    Env: ["LANG=C.UTF-8", "DEMO_KEY=env-only"],
    Cmd: [
      "/opt/cap/supervisor",
      "exec",
      "01d1a949-e568-7000-8000-000000000007",
      "5000",
      "printf ok",
    ],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Privileged: false,
  },
};
const dockerInput = { destination: "exec7/stdin", bytes: 8, data: "in-only!" };
const envdExec = {
  origin: "https://49983-sb7.example.invalid",
  method: "POST",
  path: "/process.Process/Start",
  headers: {
    "Content-Type": "application/connect+json",
    "X-Access-Token": "token",
    Authorization: "user",
  },
  query: {},
  body: {
    stdin: true,
    process: {
      cmd: "/opt/cap/supervisor",
      cwd: "/workspace",
      envs: { LANG: "C.UTF-8", DEMO_KEY: "env-only" },
      args: ["exec", "01d1a949-e568-7000-8000-000000000007", "5000", "printf ok"],
    },
  },
};
const envdInput = {
  origin: "https://49983-sb7.example.invalid",
  method: "POST",
  path: "/process.Process/SendInput",
  headers: { "Content-Type": "application/json", "X-Access-Token": "token", Authorization: "user" },
  query: {},
  body: { process: { pid: 78 }, input: { stdin: "in-only!" } },
};
function assertRedacted(trace: unknown) {
  const text = JSON.stringify(trace);
  expect(text).not.toContain(secrets.secretEnv);
  expect(text).not.toContain(secrets.secureInput);
}
it("keeps the local secret in the admitted env without adding an unsupported stdin field", () => {
  const endpoint = capture("local", ["secretExec"], secrets);
  const request = structuredClone(localExec);
  Object.assign(request.frame.body.args.env, { DEMO_KEY: "env-only" });
  endpoint.receive(request);
  endpoint.done();
  assertRedacted(endpoint.requests);
});
it.each([
  ["docker", dockerExec, dockerInput],
  ["e2b", envdExec, envdInput],
] as const)("checks both destinations and redacts the %s trace", (profile, exec, input) => {
  const endpoint = capture(profile, ["secretExec", "stdin"], secrets);
  endpoint.receiveJson(JSON.stringify(exec));
  expect(() => endpoint.done()).toThrow("Missing request");
  endpoint.receiveJson(JSON.stringify(input));
  endpoint.done();
  assertRedacted(endpoint.requests);
});
it.each([
  [
    "swapped env",
    { ...dockerExec, body: { ...dockerExec.body, Env: ["LANG=C.UTF-8", "DEMO_KEY=in-only!"] } },
  ],
  ["missing env", { ...dockerExec, body: { ...dockerExec.body, Env: ["LANG=C.UTF-8"] } }],
  [
    "misplaced env",
    { ...dockerExec, body: { ...dockerExec.body, Env: ["LANG=C.UTF-8", "OTHER=env-only"] } },
  ],
  [
    "misplaced stdin",
    {
      ...dockerExec,
      body: { ...dockerExec.body, Env: [...dockerExec.body.Env, "INPUT=in-only!"] },
    },
  ],
])("rejects %s without echoing either secret", (_, wrong) => {
  const endpoint = capture("docker", ["secretExec", "stdin"], secrets);
  expect(() => endpoint.receiveJson(JSON.stringify(wrong))).toThrow(
    /^Request mismatch at docker\.secretExec$/,
  );
  expect(() => endpoint.done()).toThrow("Rejected request");
  assertRedacted(endpoint.requests);
});
it.each([{ data: "env-only" }, { data: "" }, { destination: "exec8/stdin" }])(
  "rejects swapped, empty or misdirected stdin %#",
  (change) => {
    const endpoint = capture("docker", ["secretExec", "stdin"], secrets);
    endpoint.receive(dockerExec);
    expect(() => endpoint.receiveJson(JSON.stringify({ ...dockerInput, ...change }))).toThrow(
      /^Request mismatch at docker\.stdin$/,
    );
    expect(() => endpoint.done()).toThrow("Rejected request");
    assertRedacted(endpoint.requests);
  },
);

it("redacts malformed wire input and poisons completion", () => {
  const endpoint = capture("docker", ["secretExec"], secrets);
  expect(() => endpoint.receiveJson('{"broken":"env-only in-only!"')).toThrow(
    /^Malformed request$/,
  );
  expect(() => endpoint.done()).toThrow("Rejected request");
  assertRedacted(endpoint.requests);
});

it("refuses secure input in the local environment or as a new frame field", () => {
  for (const args of [
    { ...localExec.frame.body.args, env: { LANG: "C.UTF-8", DEMO_KEY: secrets.secureInput } },
    {
      ...localExec.frame.body.args,
      env: { LANG: "C.UTF-8", DEMO_KEY: secrets.secretEnv },
      stdin: secrets.secureInput,
    },
  ]) {
    const endpoint = capture("local", ["secretExec"], secrets);
    const frame = { ...localExec.frame, body: { op: "exec", args } };
    expect(() => endpoint.receiveJson(JSON.stringify({ ...localExec, frame }))).toThrow(
      /^Request mismatch at local\.secretExec$/,
    );
    assertRedacted(endpoint.requests);
  }
});

it("rejects E2B environment and stdin substitutions independently", () => {
  const exec = capture("e2b", ["secretExec"], secrets);
  const swapped = structuredClone(envdExec);
  swapped.body.process.envs.DEMO_KEY = secrets.secureInput;
  expect(() => exec.receiveJson(JSON.stringify(swapped))).toThrow(
    /^Request mismatch at e2b\.secretExec$/,
  );
  const input = capture("e2b", ["secretExec", "stdin"], secrets);
  input.receiveJson(JSON.stringify(envdExec));
  const wrong = structuredClone(envdInput);
  wrong.body.input.stdin = secrets.secretEnv;
  expect(() => input.receiveJson(JSON.stringify(wrong))).toThrow(
    /^Request mismatch at e2b\.stdin$/,
  );
  assertRedacted([exec.requests, input.requests]);
});

it("binds E2B discovery to the allocation UUID, even when the device name is reused", () => {
  const marker = "cap-alloc-01941f29-7c00-4000-8000-000000000007";
  const lookup = (value: string) =>
    JSON.stringify({
      origin: "https://api.example.invalid",
      method: "GET",
      path: "/v2/sandboxes",
      headers: { "X-API-Key": "test-key" },
      query: {
        metadata: `capybara-sandbox-name=${value}`,
        state: "running,paused",
        limit: "2",
      },
    });
  for (const wrong of ["cap-device-d7-g7", "cap-alloc-01941f29-7c00-7000-8000-000000000008"]) {
    expect(() => capture("e2b", ["lookup"], keys).receiveJson(lookup(wrong))).toThrow(
      "Request mismatch",
    );
  }
  const endpoint = capture("e2b", ["lookup"], keys);
  expect(endpoint.receiveJson(lookup(marker))).toStrictEqual([
    { sandboxID: "sb7", metadata: { "capybara-sandbox-name": marker } },
  ]);
  endpoint.done();
});
