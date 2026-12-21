import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extensionConfigSources } from "../../src/config/sources.js";
import {
  ConfigError,
  envOverrides,
  loadConfig,
  resolveConfig,
  selectConfigSource,
} from "../../src/index.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { createLogger } from "../../src/log.js";

const MASTER_KEY = Buffer.alloc(32, 1).toString("base64");

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CAPYBARA_DB__URL: "postgres://u:p@localhost/db",
    CAPYBARA_REDIS__URL: "redis://localhost:6379",
    CAPYBARA_MASTER_KEY: MASTER_KEY,
    ...extra,
  };
}

function writeYaml(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "capybara-config-"));
  const file = join(dir, "config.yaml");
  writeFileSync(file, content);
  return file;
}

describe("loadConfig", () => {
  it("file source + env override", async () => {
    const file = writeYaml("http: { port: 9000 }\n");
    const config = await loadConfig(
      baseEnv({ CAPYBARA_CONFIG_FILE: file, CAPYBARA_HTTP__PORT: "9100" }),
    );
    expect(config.http.port).toBe(9100);
  });

  it("file values are used when no override", async () => {
    const file = writeYaml("http: { port: 9000 }\n");
    const config = await loadConfig(baseEnv({ CAPYBARA_CONFIG_FILE: file }));
    expect(config.http.port).toBe(9000);
    expect(config.db.poolMax).toBe(10);
    expect(config.roles).toEqual(["api", "worker", "gateway"]);
  });

  it("roles accept a JSON array or a comma-separated string", async () => {
    expect((await loadConfig(baseEnv({ CAPYBARA_ROLES: '["api"]' }))).roles).toEqual(["api"]);
    expect((await loadConfig(baseEnv({ CAPYBARA_ROLES: "api" }))).roles).toEqual(["api"]);
    expect((await loadConfig(baseEnv({ CAPYBARA_ROLES: " api , worker ," }))).roles).toEqual([
      "api",
      "worker",
    ]);
    const file = writeYaml("roles: gateway,worker\n");
    expect((await loadConfig(baseEnv({ CAPYBARA_CONFIG_FILE: file }))).roles).toEqual([
      "gateway",
      "worker",
    ]);
    await expect(loadConfig(baseEnv({ CAPYBARA_ROLES: "api,db" }))).rejects.toThrow(/roles/);
    await expect(loadConfig(baseEnv({ CAPYBARA_ROLES: "," }))).rejects.toThrow(/roles/);
  });

  it("http.host defaults to every IPv4 interface and narrows from the environment", async () => {
    expect((await loadConfig(baseEnv({}))).http.host).toBe("0.0.0.0");
    expect((await loadConfig(baseEnv({ CAPYBARA_HTTP__HOST: "127.0.0.1" }))).http.host).toBe(
      "127.0.0.1",
    );
  });

  it("nested snake to camel", async () => {
    const config = await loadConfig(baseEnv({ CAPYBARA_DB__POOL_MAX: "20" }));
    expect(config.db.poolMax).toBe(20);
  });

  it("extension config env keeps the kebab-case extension name", async () => {
    const config = await loadConfig(
      baseEnv({ CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__BUCKET: "b" }),
    );
    expect(config.extensionConfig["object-store-s3"]).toEqual({ bucket: "b" });
  });

  it("an env var for a key the schema does not have is an unknown key", async () => {
    await expect(loadConfig(baseEnv({ CAPYBARA_NOT_A_SECTION__BUCKET: "b" }))).rejects.toThrow(
      /unknown config key notASection/,
    );
  });

  describe.each([
    ["autoMode", "CAPYBARA_DEVICES__AUTO_MODE"],
    ["fullAccess", "CAPYBARA_DEVICES__FULL_ACCESS"],
  ] as const)("removed devices.%s", (key, variable) => {
    const value = "private-config-value";
    const expectUnknownKey = async (env: NodeJS.ProcessEnv) => {
      const error = await loadConfig(env).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain(`unknown config key devices.${key}`);
      expect((error as Error).message).not.toContain(value);
    };

    it.each([false, true])("rejects the file key with network mode present=%s", async (current) => {
      const file = writeYaml(
        `devices:\n  ${key}: ${value}\n${current ? "  network: {mode: open}\n" : ""}`,
      );
      await expectUnknownKey(baseEnv({ CAPYBARA_CONFIG_FILE: file }));
    });

    it.each([false, true])("rejects the env key with network mode present=%s", async (current) => {
      await expectUnknownKey(
        baseEnv({
          [variable]: value,
          ...(current && { CAPYBARA_DEVICES__NETWORK__MODE: "open" }),
        }),
      );
    });
  });

  it("ignores unrelated environment variables and reserved prefixes when loading", async () => {
    const config = await loadConfig(
      baseEnv({
        DEVICES__AUTO_MODE: "off",
        CAPYBARA_TEST_DEVICES__FULL_ACCESS: "off",
        CAPYBARA_WEB_DEVICES__AUTO_MODE: "off",
        CAPYBARA_DEVICES__NETWORK__MODE: "open",
      }),
    );
    expect(config.devices.network.mode).toBe("open");
  });

  it("the official marketplace is on by default (spec §5.5)", async () => {
    const config = await loadConfig(baseEnv({}));
    expect(config.marketplaces.official.enabled).toBe(true);
  });

  it("marketplace and catalog keys come from env", async () => {
    const config = await loadConfig(
      baseEnv({
        CAPYBARA_MARKETPLACES__OFFICIAL__ENABLED: "false",
        CAPYBARA_CATALOG__STALE_INSTALL_MINUTES: "5",
      }),
    );
    expect(config.marketplaces.official.enabled).toBe(false);
    expect(config.catalog.staleInstallMinutes).toBe(5);
  });

  it("bad type names the key", async () => {
    await expect(loadConfig(baseEnv({ CAPYBARA_DB__POOL_MAX: "abc" }))).rejects.toThrow(
      /db\.poolMax/,
    );
  });

  it("missing required names the key", async () => {
    const env = baseEnv();
    delete env.CAPYBARA_DB__URL;
    const err = await loadConfig(env).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/db\.url/);
  });

  it("bad master key", async () => {
    await expect(
      loadConfig(baseEnv({ CAPYBARA_MASTER_KEY: Buffer.alloc(16).toString("base64") })),
    ).rejects.toThrow(/masterKey/);
  });

  it("unknown source", async () => {
    await expect(loadConfig(baseEnv({ CAPYBARA_CONFIG_SOURCE: "consul" }))).rejects.toThrow(
      /consul/,
    );
    expect(() => selectConfigSource({ CAPYBARA_CONFIG_SOURCE: "consul" })).toThrow(ConfigError);
  });

  it("JSON values are parsed", async () => {
    const config = await loadConfig(baseEnv({ CAPYBARA_EXTENSIONS: '["a","b"]' }));
    expect(config.extensions).toEqual(["a", "b"]);
  });
});

describe("envOverrides", () => {
  it("keeps strings that do not round-trip as numbers", () => {
    const env = {
      CAPYBARA_EXTENSION_CONFIG__X__A: "0123",
      CAPYBARA_EXTENSION_CONFIG__X__B: "1e3",
      CAPYBARA_EXTENSION_CONFIG__X__C: "12345678901234567890",
      CAPYBARA_EXTENSION_CONFIG__X__D: "1.0",
      CAPYBARA_EXTENSION_CONFIG__X__E: "123456",
      CAPYBARA_EXTENSION_CONFIG__X__F: "true",
    };
    expect(envOverrides(env)).toEqual({
      extensionConfig: {
        x: {
          a: "0123",
          b: "1e3",
          c: "12345678901234567890",
          d: "1.0",
          e: 123456,
          f: true,
        },
      },
    });
  });

  it("ignores CONFIG_* and NACOS_* keys", () => {
    expect(
      envOverrides({
        CAPYBARA_CONFIG_SOURCE: "file",
        CAPYBARA_CONFIG_FILE: "/x",
        CAPYBARA_NACOS_SERVER: "h",
        CAPYBARA_HTTP__PORT: "1",
      }),
    ).toEqual({ http: { port: 1 } });
  });
});

describe("file source errors", () => {
  it("missing file names the path", async () => {
    const err = await loadConfig(baseEnv({ CAPYBARA_CONFIG_FILE: "/nonexistent/c.yaml" })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain("/nonexistent/c.yaml");
  });

  it("malformed YAML does not leak source", async () => {
    const file = writeYaml("db:\n  url: SUPERSECRET123\n bad: [unclosed\n");
    const err = await loadConfig(baseEnv({ CAPYBARA_CONFIG_FILE: file })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain(file);
    expect((err as Error).message).not.toContain("SUPERSECRET123");
  });

  it("list root is rejected", async () => {
    const file = writeYaml("- a\n- b\n");
    await expect(loadConfig(baseEnv({ CAPYBARA_CONFIG_FILE: file }))).rejects.toThrow(
      /root must be a mapping/,
    );
  });
});

describe("envOverrides 插件寻址与冲突", () => {
  it("plugin name segment maps to kebab", () => {
    const o = envOverrides({
      CAPYBARA_EXTENSION_CONFIG__EXAMPLE_COUNTER__STEP: "2",
      CAPYBARA_EXTENSION_CONFIG__EXAMPLE_COUNTER__POOL_SIZE: "3",
    }) as { extensionConfig: Record<string, Record<string, unknown>> };
    expect(o.extensionConfig["example-counter"]?.step).toBe(2);
    expect(o.extensionConfig["example-counter"]?.poolSize).toBe(3);
  });

  it("scalar vs nested conflict", () => {
    const env = { CAPYBARA_DB: "x", CAPYBARA_DB__URL: "postgres://h/d" };
    expect(() => envOverrides(env)).toThrow(ConfigError);
    expect(() => envOverrides(env)).toThrow(/CAPYBARA_DB\b/);
    expect(() => envOverrides(env)).toThrow(/CAPYBARA_DB__URL/);
  });

  it("empty config source means default", async () => {
    const file = writeYaml("http: { port: 9000 }\n");
    const config = await loadConfig(
      baseEnv({ CAPYBARA_CONFIG_SOURCE: "", CAPYBARA_CONFIG_FILE: file }),
    );
    expect(config.http.port).toBe(9000);
  });
});

describe("http.trustProxy", () => {
  const raw = {
    db: { url: "postgres://h/db" },
    redis: { url: "redis://h" },
    masterKey: MASTER_KEY,
  };
  const trust = (env: NodeJS.ProcessEnv) => resolveConfig(raw, env).http.trustProxy;

  it("默认 false；环境变量可给布尔、跳数或 CIDR 列表", () => {
    expect(trust({})).toBe(false);
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: "1" })).toBe(1);
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: "true" })).toBe(true);
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: '["10.0.0.0/8","192.168.1.1"]' })).toEqual([
      "10.0.0.0/8",
      "192.168.1.1",
    ]);
  });

  it("跳数必须是 ≥ 1 的整数；列表不能为空", () => {
    for (const v of ["0", "1.5", "[]", '"10.0.0.0/8"']) {
      expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: v })).toThrow(ConfigError);
    }
  });

  it("accepts a comma-separated string of addresses / CIDRs", () => {
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: "172.18.0.1" })).toEqual(["172.18.0.1"]);
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: " 10.0.0.0/8 , fd00::/8,loopback," })).toEqual([
      "10.0.0.0/8",
      "fd00::/8",
      "loopback",
    ]);
    expect(
      resolveConfig({ ...raw, http: { trustProxy: "192.168.0.0/16,10.1.2.3" } }, {}).http
        .trustProxy,
    ).toEqual(["192.168.0.0/16", "10.1.2.3"]);
  });

  it("accepts contiguous dotted netmasks and refuses /0 in every spelling", () => {
    expect(
      trust({ CAPYBARA_HTTP__TRUST_PROXY: "10.0.0.0/255.0.0.0,192.168.1.0/255.255.255.0" }),
    ).toEqual(["10.0.0.0/255.0.0.0", "192.168.1.0/255.255.255.0"]);
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:10.0.0.0/104" })).toEqual([
      "::ffff:10.0.0.0/104",
    ]);
    for (const v of [
      "0.0.0.0/0.0.0.0",
      "10.0.0.0/255.0.255.0",
      "::ffff:0.0.0.0/96",
      "::ffff:10.0.0.1/90",
      "fd00::/255.0.0.0",
    ]) {
      expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: v }), v).toThrow(ConfigError);
    }
    expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:0.0.0.0/96" })).toThrow(
      /trusts every address/,
    );
    // A mapped prefix below /96 has no IPv4 equivalent: out of range, not "every address".
    expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:10.0.0.0/90" })).toThrow(
      /out-of-range prefix/,
    );
    expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:0.0.0.0/0" })).toThrow(
      /trusts every address/,
    );
    // proxy-addr unwraps a mapped address in any spelling, so detection must parse, not match text.
    for (const v of [
      "::ffff:a00:0/96",
      "0:0:0:0:0:ffff:10.0.0.0/96",
      "0:0:0:0:0:FFFF:0A00:0000/96",
    ]) {
      expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: v }), v).toThrow(/trusts every address/);
    }
    expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:a00:0/90" })).toThrow(
      /out-of-range prefix/,
    );
    expect(trust({ CAPYBARA_HTTP__TRUST_PROXY: "::ffff:a00:0/104" })).toEqual(["::ffff:a00:0/104"]);
  });

  it("refuses malformed entries and /0 prefixes", () => {
    for (const v of ["proxy.local", "10.0.0.0/33", "10.0.0.0/8/1", ",", "0.0.0.0/0", "::/0"]) {
      expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: v }), v).toThrow(ConfigError);
    }
    expect(() => trust({ CAPYBARA_HTTP__TRUST_PROXY: '["10.0.0.1","0.0.0.0/0"]' })).toThrow(
      /trusts every address/,
    );
  });
});

describe("auth.setupToken", () => {
  const raw = {
    db: { url: "postgres://h/db" },
    redis: { url: "redis://h" },
    masterKey: MASTER_KEY,
  };

  it("treats an empty value as unset", () => {
    expect(resolveConfig(raw, { CAPYBARA_AUTH__SETUP_TOKEN: "" }).auth.setupToken).toBeUndefined();
    expect(resolveConfig(raw, {}).auth.setupToken).toBeUndefined();
    expect(resolveConfig(raw, { CAPYBARA_AUTH__SETUP_TOKEN: "abc" }).auth.setupToken).toBe("abc");
  });

  it("keeps an all-digit or true / false token a string", () => {
    const token = (v: string) =>
      resolveConfig(raw, { CAPYBARA_AUTH__SETUP_TOKEN: v }).auth.setupToken;
    expect(token("12345678")).toBe("12345678");
    expect(token("true")).toBe("true");
    expect(token("false")).toBe("false");
    // The same from a config file that wrote it unquoted.
    expect(resolveConfig({ ...raw, auth: { setupToken: 12345678 } }, {}).auth.setupToken).toBe(
      "12345678",
    );
  });
});

it("gives mounted secrets precedence over YAML and refuses non-secret file aliases", async () => {
  const env = baseEnv({
    CAPYBARA_CONFIG_FILE: writeYaml("db:\n  url: postgres://yaml/db\n"),
    CAPYBARA_DB__URL_FILE: writeYaml("postgres://file/db\n"),
  });
  delete env.CAPYBARA_DB__URL;
  expect((await loadConfig(env)).db.url).toBe("postgres://file/db");
  expect(() => resolveConfig({}, baseEnv({ CAPYBARA_HTTP__PORT_FILE: "/dev/null" }))).toThrow(
    "unknown config key http.portFile",
  );
});

describe("extension deployment file overrides", () => {
  const key = "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__SECRET_ACCESS_KEY";
  const fileKey = key + "_FILE";
  const raw = {
    extensionConfig: { "object-store-s3": { secretAccessKey: "base", bucket: "keep" } },
  };
  it.each(["true", "0123", "123", '{"token":"literal"}', "x\n"])(
    "preserves literal %j and env provenance",
    (value) => {
      const dir = mkdtempSync(join(tmpdir(), "extension-files-"));
      try {
        const path = join(dir, "secret");
        writeFileSync(path, value + "\r\n");
        const env = baseEnv({ [fileKey]: path });
        expect(resolveConfig(raw, env).extensionConfig).toEqual({
          "object-store-s3": { secretAccessKey: value, bucket: "keep" },
        });
        rmSync(path);
        expect(extensionConfigSources(raw, env, "nacos")).toEqual({
          "object-store-s3": { secretAccessKey: "env", bucket: "nacos" },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("rejects conflicts before reading either input", () => {
    const read = () => resolveConfig(raw, baseEnv({ [fileKey]: "/missing", [key]: "sensitive" }));
    expect(read).toThrow(`conflicting environment variables: ${fileKey} and ${key}`);
  });
  it("refuses missing, non-regular, empty, invalid UTF-8 and oversized files", () => {
    const dir = mkdtempSync(join(tmpdir(), "extension-files-"));
    try {
      const path = join(dir, "secret");
      const read = (name: string) => resolveConfig(raw, baseEnv({ [fileKey]: name }));
      expect(() => read(path)).toThrow(`cannot read secret file for ${fileKey} (ENOENT)`);
      expect(() => read(dir)).toThrow("expected a regular file");
      writeFileSync(path, "\n");
      expect(() => read(path)).toThrow("empty secret file");
      writeFileSync(path, Buffer.from([0xff]));
      expect(() => read(path)).toThrow("cannot read secret file");
      writeFileSync(path, Buffer.alloc(65537, 97));
      expect(() => read(path)).toThrow("exceeds 64 KiB");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("redacts file values and reuses them without reopening files on reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "extension-files-"));
    try {
      const path = join(dir, "secret");
      const value = "do-not-log-extension-key";
      writeFileSync(path, value);
      const env = baseEnv({ [fileKey]: path });
      const log = createLogger("info", { write: () => {} });
      const config = resolveConfig(raw, env);
      rmSync(path);
      const service = new KernelConfigService({ config, env }, log);
      expect(log.redact(value)).not.toContain(value);
      await service.apply({ ...raw, log: { level: "debug" } });
      expect(service.get().log.level).toBe("debug");
      expect(service.get().extensionConfig["object-store-s3"]).toMatchObject({
        secretAccessKey: value,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
