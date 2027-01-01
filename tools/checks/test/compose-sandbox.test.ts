import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkComposeSandbox, SANDBOX_MODELS } from "../src/compose-sandbox.js";

/**
 * check:compose-sandbox (spec 2026-12-19 docker-production-transport §7, S3): on the rendered
 * Compose models, neither sandbox-proxy nor the guard publishes a port, the sandbox network stays
 * internal with exactly the kernel roles and the proxy, only the guard mounts the Docker socket,
 * and nothing but those can share a network with the proxy.
 */

const repo = join(import.meta.dirname, "../../..");
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

/** A copy of the shipped compose files with `edit` applied to one of them. */
async function violating(file: string, edit: (text: string) => string) {
  const root = await mkdtemp(join(tmpdir(), "compose-sandbox-"));
  roots.push(root);
  for (const model of SANDBOX_MODELS) {
    for (const f of model) {
      await mkdir(join(root, f, ".."), { recursive: true });
      const text = await readFile(join(repo, f), "utf8");
      await writeFile(join(root, f), f === file ? edit(text) : text);
    }
  }
  return (await checkComposeSandbox(root)).map((f) => `${f.rule}: ${f.message}`);
}

function replaceOnce(text: string, from: string, to: string) {
  if (!text.includes(from)) throw new Error(`fixture anchor missing: ${from}`);
  return text.replace(from, to);
}

describe("compose-sandbox", () => {
  it("passes for the shipped compose files", async () => {
    expect(await checkComposeSandbox(repo)).toEqual([]);
  });

  it("fails when sandbox-proxy publishes a port, even on 127.0.0.1", async () => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "    networks:\n      - sandbox\n\n  # The device-engine guard",
        '    ports: ["127.0.0.1:2375:2375"]\n    networks:\n      - sandbox\n\n  # The device-engine guard',
      ),
    );
    expect(out).toEqual([
      expect.stringMatching(/^compose-sandbox-ports: .*sandbox-proxy publishes/),
    ]);
  });

  it("fails when the guard publishes a port or joins a network", async () => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "      - device-engine-key:/var/lib/capybara-device-engine-key\n    network_mode: none\n\n  # One-shot",
        '      - device-engine-key:/var/lib/capybara-device-engine-key\n    ports: ["2375"]\n    networks: [sandbox]\n\n  # One-shot',
      ),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-ports: .*device-engine-guard publishes/),
      ]),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-guard-network: .*device-engine-guard/),
      ]),
    );
  });

  it("fails when the sandbox network is not internal", async () => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(t, "  sandbox:\n    internal: true\n", "  sandbox: {}\n"),
    );
    expect(out).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-internal: /)]),
    );
  });

  it("fails when another service joins the sandbox network (web, or an overlay's service)", async () => {
    const base = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "    networks:\n      - frontend\n      - objectstore\n      - devices\n",
        "    networks:\n      - frontend\n      - objectstore\n      - devices\n      - sandbox\n",
      ),
    );
    expect(base).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-members: .*web/)]),
    );
    const overlay = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "    networks: [extension-engine, extension-engine-backend]",
        "    networks: [extension-engine, extension-engine-backend, sandbox]",
      ),
    );
    expect(overlay).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-members: .*extension-engine-proxy/),
      ]),
    );
  });

  it("fails when sandbox-proxy shares another network (where lanes or sandboxes could reach it)", async () => {
    const out = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "services:\n",
        "services:\n  sandbox-proxy:\n    networks: [extension-engine]\n",
      ),
    );
    expect(out).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-reach: .*extension-engine/)]),
    );
  });

  it("fails when a network or the project takes a cap- name the guard's network rule admits", async () => {
    const named = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "  sandbox:\n    internal: true\n",
        "  sandbox:\n    internal: true\n    name: cap-sandbox\n",
      ),
    );
    expect(named).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-reach: .*cap-sandbox/)]),
    );
    const project = await violating("docker/compose.yaml", (t) =>
      replaceOnce(t, "name: capybara\n", "name: cap-prod\n"),
    );
    expect(project).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-reach: .*cap-prod/)]),
    );
  });

  it("fails when any service but the guard mounts the Docker socket", async () => {
    const proxy = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "      - device-engine-guard-socket:/run/capybara-device-engine-guard\n    configs:",
        "      - device-engine-guard-socket:/run/capybara-device-engine-guard\n      - /var/run/docker.sock:/var/run/docker.sock\n    configs:",
      ),
    );
    expect(proxy).toEqual([expect.stringMatching(/^compose-sandbox-socket: .*sandbox-proxy/)]);
    const longForm = await violating("docker/isolation-host/compose.isolation-host.yaml", (t) =>
      replaceOnce(
        t,
        "  worker:\n    environment: *isolation-env\n    volumes: [*postgres-socket]\n",
        "  worker:\n    environment: *isolation-env\n    volumes:\n      - *postgres-socket\n      - type: bind\n        source: /run/docker.sock\n        target: /docker.sock\n",
      ),
    );
    expect(longForm).toEqual(
      expect.arrayContaining([expect.stringMatching(/^compose-sandbox-socket: .*worker/)]),
    );
  });

  it("fails when the guard no longer mounts the Docker socket or is missing", async () => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(t, "      - /var/run/docker.sock:/var/run/docker.sock\n", ""),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-socket: .*device-engine-guard does not mount/),
      ]),
    );
  });

  it.each([
    [
      "docker/compose.yaml",
      "sandbox-proxy",
      "    # Read-only: the config is a file bind mount, and HAProxy writes nothing at run time.\n    read_only: true\n",
    ],
    [
      "docker/compose.yaml",
      "device-engine-guard",
      "    # mount, readable by uid 10003 on the host (docs/deploy/README.md, First start).\n    read_only: true\n",
    ],
    [
      "docker/compose.extension-isolation.yaml",
      "extension-engine-guard",
      '    user: "10002:10002"\n    restart: unless-stopped\n    read_only: true\n',
    ],
  ])("fails when %s drops read_only on %s", async (file, service, anchor) => {
    const out = await violating(file, (t) =>
      replaceOnce(t, anchor, anchor.replace("read_only: true", "read_only: false")),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^compose-sandbox-read-only: ${service} `)),
      ]),
    );
  });

  it("fails when an overlay turns read_only off again", async () => {
    const out = await violating("docker/isolation-host/compose.isolation-host.yaml", (t) =>
      `${t.trimEnd()}\n`.replace(
        /\nservices:\n/,
        "\nservices:\n  sandbox-proxy:\n    read_only: false\n",
      ),
    );
    expect(out).toEqual([
      expect.stringMatching(/^compose-sandbox-read-only: sandbox-proxy .*overlays/),
    ]);
  });

  /** An overlay service the shipped files do not have, added to the isolation overlay. */
  const intruder = (lines: string) =>
    violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(t, "services:\n", `services:\n  intruder:\n    image: busybox\n${lines}`),
    );

  it.each([
    ['    network_mode: "service:api"\n', "service:api shares api's network namespace"],
    ["    network_mode: host\n", "the host reaches every bridge network"],
    ['    network_mode: "container:abc"\n', "another container's namespace"],
  ])("counts %j as reaching the sandbox network (%s)", async (lines) => {
    expect(await intruder(lines)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-members: .*extra: intruder/),
      ]),
    );
  });

  it("fails when another service mounts the guard's socket volume", async () => {
    expect(
      await intruder(
        "    volumes: [device-engine-guard-socket:/run/capybara-device-engine-guard]\n",
      ),
    ).toEqual([expect.stringMatching(/^compose-sandbox-guard-socket: intruder /)]);
  });

  it.each(["/var/run", "/run/", "/var", "/"])(
    "fails when a service mounts %s, a parent of the Docker socket",
    async (source) => {
      expect(await intruder(`    volumes: ["${source}:/host"]\n`)).toEqual([
        expect.stringMatching(/^compose-sandbox-socket: intruder mounts/),
      ]);
    },
  );

  it("fails when the guard mounts a parent directory instead of the socket itself", async () => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "      - /var/run/docker.sock:/var/run/docker.sock\n",
        "      - /var/run:/var/run\n",
      ),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-socket: device-engine-guard mounts \/var\/run/),
      ]),
    );
  });

  it.each([
    "2",
    "${CAPYBARA_DEVICE_ENGINE_GUARD_SCALE:-2}",
    "${CAPYBARA_DEVICE_ENGINE_GUARD_SCALE}",
  ])("fails when the guard may run more than one replica (replicas: %s)", async (replicas) => {
    const out = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "      replicas: ${CAPYBARA_DEVICE_ENGINE_GUARD_SCALE:-1}\n    image: *api-image\n    entrypoint:",
        `      replicas: ${replicas}\n    image: *api-image\n    entrypoint:`,
      ),
    );
    expect(out).toEqual([expect.stringMatching(/^compose-sandbox-replicas: device-engine-guard /)]);
  });

  it.each([
    ['    group_add: ["10005"]\n', /^compose-sandbox-groups: intruder joins 10005/],
    [
      '    group_add: ["${CAPYBARA_DOCKER_GID}"]\n',
      /^compose-sandbox-groups: intruder joins the Docker socket's group/,
    ],
    ['    group_add: ["10004"]\n', /^compose-sandbox-groups: intruder joins 10004/],
  ])("fails when another service joins a guard group (%j)", async (lines, rule) => {
    expect(await intruder(lines)).toEqual([expect.stringMatching(rule)]);
  });

  it("fails when sandbox-proxy or the guard gain or lose a group", async () => {
    const proxy = await violating("docker/compose.yaml", (t) =>
      replaceOnce(t, '    group_add: ["10005"]\n', '    group_add: ["10005", "0"]\n'),
    );
    expect(proxy).toEqual([expect.stringMatching(/^compose-sandbox-groups: sandbox-proxy .*"0"/)]);
    const guard = await violating("docker/compose.yaml", (t) =>
      t.replace(/ {4}group_add: \["\$\{CAPYBARA_DOCKER_GID:[^\n]*\n/, '    group_add: ["10005"]\n'),
    );
    expect(guard).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^compose-sandbox-groups: device-engine-guard does not join the Docker socket's group/,
        ),
        expect.stringMatching(/^compose-sandbox-groups: device-engine-guard joins 10005/),
      ]),
    );
  });

  it("fails when any service sets the guard's test-only source opt-out", async () => {
    const map = await violating("docker/compose.yaml", (t) =>
      replaceOnce(
        t,
        "      DEVICE_ENGINE_KEY: /var/lib/capybara-device-engine-key/k\n",
        '      DEVICE_ENGINE_KEY: /var/lib/capybara-device-engine-key/k\n      DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS: "true"\n',
      ),
    );
    expect(map).toEqual([
      expect.stringMatching(/^compose-sandbox-test-source: device-engine-guard /),
    ]);
    expect(
      await intruder(
        "    environment:\n      - DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS=false\n",
      ),
    ).toEqual([expect.stringMatching(/^compose-sandbox-test-source: intruder /)]);
  });

  it.each([
    [
      "an extra capability",
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n',
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID", "SYS_ADMIN"]\n',
    ],
    [
      "a missing capability",
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n',
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE"]\n',
    ],
    [
      "no cap_drop ALL",
      '    cap_drop: ["ALL"]\n    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n',
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n',
    ],
    [
      "a missing no-new-privileges",
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n    security_opt: ["no-new-privileges:true"]\n',
      '    cap_add: ["CHOWN", "FOWNER", "DAC_OVERRIDE", "FSETID"]\n',
    ],
  ])("fails when the guard's volume one-shot has %s", async (_, from, to) => {
    const out = await violating("docker/compose.yaml", (t) => replaceOnce(t, from, to));
    expect(out).toEqual([
      expect.stringMatching(/^compose-sandbox-one-shot-caps: device-engine-guard-volumes /),
    ]);
  });

  it("fails when an overlay adds a capability to the one-shot", async () => {
    // Compose appends an overlay's cap_add to the base list.
    expect(
      await violating("docker/compose.extension-isolation.yaml", (t) =>
        replaceOnce(
          t,
          "  device-engine-guard-volumes:\n    volumes:\n",
          '  device-engine-guard-volumes:\n    cap_add: ["SETUID"]\n    volumes:\n',
        ),
      ),
    ).toEqual([
      expect.stringMatching(/^compose-sandbox-one-shot-caps: device-engine-guard-volumes .*SETUID/),
    ]);
  });

  it("fails when extension-engine-guard mounts a single socket file instead of a read-only socket directory", async () => {
    const out = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "      - type: bind\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n        target: /run/extension-engine\n        read_only: true\n        bind:\n          create_host_path: false\n",
        "      - type: bind\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET:?Set the dedicated Engine socket}\n        target: /run/extension-engine/engine.sock\n        bind:\n          create_host_path: false\n",
      ),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^compose-sandbox-extension-socket: extension-engine-guard /),
      ]),
    );
  });

  it("fails when extension-engine-guard mounts the socket directory writable or allows host path creation", async () => {
    const writable = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "        target: /run/extension-engine\n        read_only: true\n",
        "        target: /run/extension-engine\n",
      ),
    );
    expect(writable).toEqual([
      expect.stringMatching(
        /^compose-sandbox-extension-socket: extension-engine-guard .*read_only: true/,
      ),
    ]);
    const createsHostPath = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "        target: /run/extension-engine\n        read_only: true\n        bind:\n          create_host_path: false\n",
        "        target: /run/extension-engine\n        read_only: true\n",
      ),
    );
    expect(createsHostPath).toEqual([
      expect.stringMatching(
        /^compose-sandbox-extension-socket: extension-engine-guard .*create_host_path: false/,
      ),
    ]);
  });

  it.each(["/run", "/var/run"])(
    "fails when extension-engine-guard mounts %s onto /run/extension-engine",
    async (source) => {
      const out = await violating("docker/compose.extension-isolation.yaml", (t) =>
        replaceOnce(
          t,
          "        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n",
          `        source: ${source}\n`,
        ),
      );
      expect(out).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^compose-sandbox-socket: extension-engine-guard mounts /),
          expect.stringMatching(/^compose-sandbox-extension-socket: extension-engine-guard /),
        ]),
      );
    },
  );

  it.each([
    [
      "a fallback default",
      "${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:-/run/capybara-isolation-engine/socket}",
    ],
    ["an optional variable without :?", "${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR}"],
    ["a parent traversal suffix", "${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set dir}/.."],
    ["a nested suffix", "${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set dir}/sub"],
    ["a literal dedicated socket directory", "/run/capybara-isolation-engine/socket"],
    ["the dedicated Engine runtime parent", "/run/capybara-isolation-engine"],
  ])(
    "fails when extension-engine-guard mounts %s onto /run/extension-engine",
    async (_label, source) => {
      const out = await violating("docker/compose.extension-isolation.yaml", (t) =>
        replaceOnce(
          t,
          "        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n",
          `        source: ${source}\n`,
        ),
      );
      expect(out).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^compose-sandbox-extension-socket: extension-engine-guard /),
        ]),
      );
    },
  );

  it("fails when extension-engine-guard mounts /run/extension-engine without type: bind", async () => {
    const out = await violating("docker/compose.extension-isolation.yaml", (t) =>
      replaceOnce(
        t,
        "      - type: bind\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n",
        "      - type: volume\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n",
      ),
    );
    expect(out).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^compose-sandbox-extension-socket: extension-engine-guard .*type: bind/,
        ),
      ]),
    );
  });

  it.each([
    [
      "the required variable at /run/extension-engine",
      "    volumes:\n      - type: bind\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n        target: /run/extension-engine\n        read_only: true\n",
    ],
    [
      "the required variable at an arbitrary target",
      "    volumes:\n      - type: bind\n        source: ${CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR:?Set the dedicated Engine socket directory}\n        target: /other\n        read_only: true\n",
    ],
    [
      "the literal dedicated socket directory at an arbitrary target",
      '    volumes: ["/run/capybara-isolation-engine/socket:/other:ro"]\n',
    ],
    [
      "the literal dedicated Engine runtime parent at an arbitrary target",
      '    volumes: ["/run/capybara-isolation-engine:/other:ro"]\n',
    ],
    [
      "the /var/run alias of the dedicated socket directory at an arbitrary target",
      '    volumes: ["/var/run/capybara-isolation-engine/socket:/other:ro"]\n',
    ],
    [
      "a duplicate-slash spelling of the dedicated socket directory at an arbitrary target",
      '    volumes: ["/run//capybara-isolation-engine///socket:/other:ro"]\n',
    ],
    [
      "a dot-segment spelling of the dedicated socket directory at an arbitrary target",
      '    volumes: ["/run/./capybara-isolation-engine/socket:/other:ro"]\n',
    ],
    [
      "a /var/run duplicate-slash spelling of the dedicated Engine runtime parent",
      '    volumes: ["/var/run//capybara-isolation-engine:/other:ro"]\n',
    ],
  ])("fails when another service mounts %s", async (_label, lines) => {
    const out = await intruder(lines);
    expect(out).toEqual([expect.stringMatching(/^compose-sandbox-extension-socket: intruder /)]);
  });
});
