import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { envForProvenance, envOverrides } from "../../src/config/env.js";
import { ConfigError } from "../../src/config/types.js";

describe("envOverrides 冲突检测的边界", () => {
  it("同前缀但不是父子路径的键不冲突：CAPYBARA_DB__URL 与 CAPYBARA_DB__URL_EXTRA", () => {
    expect(envOverrides({ CAPYBARA_DB__URL: "postgres://x", CAPYBARA_DB__URL_EXTRA: "y" })).toEqual(
      { db: { url: "postgres://x", urlExtra: "y" } },
    );
  });

  it("顶层名互为字符串前缀不冲突：CAPYBARA_LOG 与 CAPYBARA_LOGGING__X", () => {
    expect(envOverrides({ CAPYBARA_LOG: "a", CAPYBARA_LOGGING__X: "b" })).toEqual({
      log: "a",
      logging: { x: "b" },
    });
  });

  it("配置来源变量先于冲突检测被忽略：CAPYBARA_CONFIG_SOURCE / CAPYBARA_NACOS_SERVER", () => {
    // 若忽略发生在冲突检测之后，NACOS_SERVER（nacosServer）与 NACOS_SERVER__PORT（nacosServer.port）会被判冲突
    expect(
      envOverrides({
        CAPYBARA_CONFIG_SOURCE: "nacos",
        CAPYBARA_CONFIG_SOURCE__X: "x",
        CAPYBARA_NACOS_SERVER: "127.0.0.1:8848",
        CAPYBARA_NACOS_SERVER__PORT: "8848",
        CAPYBARA_HTTP__PORT: "8080",
      }),
    ).toEqual({ http: { port: 8080 } });
  });

  it("CAPYBARA_GATEWAY__INTERNAL_URL is a config path; the compose-only CAPYBARA_GATEWAY_PORT stays ignored", () => {
    expect(
      envOverrides({
        CAPYBARA_GATEWAY__INTERNAL_URL: "http://10.0.0.5:8080",
        CAPYBARA_GATEWAY_PORT: "8081",
        CAPYBARA_GATEWAY_TRUST_PROXY: "false",
      }),
    ).toEqual({ gateway: { internalUrl: "http://10.0.0.5:8080" } });
  });

  it("整段 JSON 与逐字段同时设置判冲突", () => {
    expect(() =>
      envOverrides({ CAPYBARA_DB: '{"url":"postgres://x"}', CAPYBARA_DB__POOL_MAX: "5" }),
    ).toThrow(ConfigError);
  });
});

it("rejects overlapping parent JSON and normalized aliases in either order", () => {
  for (const pair of [
    [
      ["CAPYBARA_DEVICES__NETWORK", '{"default":"open"}'],
      ["CAPYBARA_DEVICES__NETWORK__MODE", "open"],
    ],
    [
      ["CAPYBARA_DEVICES__NETWORK__MODE", "invalid"],
      ["CAPYBARA_devices__network__mode", "open"],
    ],
  ]) {
    expect(() => envOverrides(Object.fromEntries(pair))).toThrow(ConfigError);
    expect(() => envOverrides(Object.fromEntries(pair.reverse()))).toThrow(ConfigError);
  }
});

it.each(["info", "debug"])("keeps the last log level when the second alias sets %s", (level) => {
  expect(envOverrides({ CAPYBARA_LOG__LEVEL: "info", CAPYBARA_log__level: level })).toEqual({
    log: { level },
  });
  expect(envOverrides({ CAPYBARA_log__level: level, CAPYBARA_LOG__LEVEL: "info" })).toEqual({
    log: { level: "info" },
  });
});

it.each([
  ["DEVICES", '{"network":{"mode":"open"}}', "{}"],
  ["DEVICES__NETWORK", '{"hosts":[]}', '{"mode":"open"}'],
  ["DEVICES__NETWORK__MODE", "open", "allowlist"],
  ["DEVICES__NETWORK__HOSTS", "[]", '["a.example"]'],
  ["DEVICES__ALLOWED_PROFILES", '["request-approval"]', '["request-approval","full-access"]'],
])(
  "rejects normalized aliases for %s before either can overwrite a permission input",
  (path, first, second) => {
    const upper = `CAPYBARA_${path}`;
    const lower = `CAPYBARA_${path.toLowerCase()}`;
    for (const value of [first, second]) {
      expect(() => envOverrides({ [upper]: first, [lower]: value })).toThrow(
        /conflicting environment variables/,
      );
      expect(() => envOverrides({ [lower]: value, [upper]: first })).toThrow(
        /conflicting environment variables/,
      );
    }
  },
);

it("checks each JSON variable for retired keys even when a later alias replaces it", () => {
  expect(() =>
    envOverrides({
      CAPYBARA_SANDBOX__LIMITS: '{"egress":"none"}',
      CAPYBARA_sandbox__limits: '{"cpu":1}',
    }),
  ).toThrow("retired config key sandbox.limits.egress");
});

it("loads only schema secrets from files and refuses ambiguous or unavailable values", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-secret-"));
  try {
    const file = join(dir, "secret");
    const env = { CAPYBARA_DB__URL_FILE: file };
    expect(() => envOverrides(env)).toThrow(ConfigError);
    for (const empty of ["", " \r\n"]) {
      writeFileSync(file, empty);
      expect(() => envOverrides(env)).toThrow(ConfigError);
    }
    writeFileSync(file, "private-bad-key");
    expect(() => envOverrides({ CAPYBARA_MASTER_KEY_FILE: file })).toThrow(
      /^invalid secret file for CAPYBARA_MASTER_KEY_FILE$/,
    );
    writeFileSync(file, " 123 \r\n");
    expect(envOverrides(env)).toEqual({ db: { url: " 123 " } });
    expect(() => envOverrides({ ...env, CAPYBARA_DB__URL: "" })).toThrow(/conflicting/);
    expect(() => envOverrides({ ...env, CAPYBARA_DB: "{}" })).toThrow(/conflicting/);
    expect(envOverrides({ CAPYBARA_HTTP__PORT_FILE: file })).toEqual({ http: { portFile: file } });
    writeFileSync(file, '["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]\n');
    expect(envOverrides({ CAPYBARA_MASTER_KEY_PREVIOUS_FILE: file })).toEqual({
      masterKeyPrevious: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it("bounds secret files and rejects invalid UTF-8 and non-regular sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "secret-reader-"));
  try {
    const file = join(dir, "file");
    const read = (path: string) => envOverrides({ CAPYBARA_DB__URL_FILE: path });
    expect(() => read(file)).toThrow(/ENOENT/);
    expect(envForProvenance({ CAPYBARA_DB__URL_FILE: file })).toEqual({ db: { url: true } });
    expect(() => read(dir)).toThrow(/regular file/);
    writeFileSync(file, Buffer.from([0xff]));
    expect(() => read(file)).toThrow(ConfigError);
    writeFileSync(file, "x\n\n");
    expect(read(file)).toEqual({ db: { url: "x\n" } });
    writeFileSync(file, "a".repeat(65537));
    expect(() => read(file)).toThrow(/64 KiB/);
    if (process.platform !== "win32") {
      const fifo = join(dir, "fifo");
      execFileSync("mkfifo", [fifo]);
      expect(() => read(fifo)).toThrow(/regular file/);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
