import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkComposeEnv, unknownKernelEnv } from "../src/compose-env.js";

/** Rule `compose-env`: kernel services get only CAPYBARA_* variables the kernel config knows. */

const repo = join(import.meta.dirname, "../../..");
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

async function check(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), "compose-env-"));
  roots.push(root);
  await mkdir(join(root, "docker"), { recursive: true });
  await writeFile(join(root, "docker/compose.yaml"), yaml);
  return (await checkComposeEnv(root)).map((f) => [f.line, f.message]);
}

describe("compose-env", () => {
  it("checks file secret paths without reading files from the host", () => {
    const env = { CAPYBARA_MASTER_KEY_FILE: "/run/secrets/master_key" };
    expect(unknownKernelEnv(env)).toEqual([]);
    expect(unknownKernelEnv({ ...env, CAPYBARA_MASTER_KEY: "direct" })).toEqual([
      expect.stringMatching(/conflicting environment variables/),
    ]);
    expect(unknownKernelEnv({ CAPYBARA_HTTP__PORT_FILE: "/run/secrets/port" })).toEqual([
      "unknown config key http.portFile",
    ]);
  });

  it("passes for the repository's compose files and overlays", async () => {
    expect(await checkComposeEnv(repo)).toEqual([]);
  });

  it("fails on an unknown CAPYBARA_ variable in init (the isolation-host regression)", async () => {
    const yaml = [
      "services:",
      "  init:",
      "    environment:",
      '      CAPYBARA_INIT_BOOTSTRAP_APPROVE: "false"',
      "",
    ].join("\n");
    expect(await check(yaml)).toEqual([
      [
        4,
        expect.stringMatching(
          /service init .*CAPYBARA_INIT_BOOTSTRAP_APPROVE: unknown config key initBootstrapApprove/,
        ),
      ],
    ]);
  });

  it("follows anchors and merge keys, and the list form", async () => {
    const yaml = [
      "x-env: &env",
      "  CAPYBARA_REDIS__URL: redis://valkey:6379",
      "  CAPYBARA_HTTP__NOPE: x",
      "services:",
      "  api:",
      "    environment:",
      "      <<: *env",
      "      CAPYBARA_DB__URL: postgres://u@h/db",
      "  worker:",
      "    environment:",
      "      - CAPYBARA_NOT_A_KEY=1",
      "",
    ].join("\n");
    const found = await check(yaml);
    expect(found).toEqual([
      [
        3,
        expect.stringMatching(/service api .*CAPYBARA_HTTP__NOPE: unknown config key http\.nope/),
      ],
      [
        11,
        expect.stringMatching(/service worker .*CAPYBARA_NOT_A_KEY: unknown config key notAKey/),
      ],
    ]);
  });

  it("accepts known keys, records and the prefixes the kernel ignores; skips other services", async () => {
    const yaml = [
      "services:",
      "  init:",
      "    environment:",
      "      CAPYBARA_DB__URL: ${X:-postgres://u@h/db}",
      "      CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: '${Y:-[]}'",
      "      CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT: http://s3:8333",
      "      CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN: http://s3:8333",
      "      CAPYBARA_INIT_ADMIN_LOGIN: admin",
      '      INIT_BOOTSTRAP_APPROVE: "false"',
      "  web:",
      "    environment:",
      "      CAPYBARA_WEB_ANYTHING: x",
      "",
    ].join("\n");
    expect(await check(yaml)).toEqual([]);
  });

  it("reports a variable whose path conflicts with another's", () => {
    expect(
      unknownKernelEnv({ CAPYBARA_DB: '{"url":"postgres://x"}', CAPYBARA_DB__POOL_MAX: "5" }),
    ).toEqual([expect.stringMatching(/CAPYBARA_DB/)]);
  });
});
