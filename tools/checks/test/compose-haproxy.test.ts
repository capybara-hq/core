import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkComposeHaproxyRepo,
  checkExtensionGuardImagePin,
  checkHaproxyImagePin,
  checkProxyConfigFile,
} from "../src/compose-haproxy.js";

const dir = fileURLToPath(new URL("../fixtures/compose-haproxy/", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("compose-haproxy", () => {
  it("rejects a mutable extension guard tag and an optional digest suffix", () => {
    expect(
      checkExtensionGuardImagePin(join(dir, "mutable-extension-guard.yaml")).map(
        ({ rule, line }) => [rule, line],
      ),
    ).toEqual([["compose-extension-guard-image-pin", 3]]);
  });

  it("rejects inline content for the read-only Engine proxies", () => {
    expect(
      checkProxyConfigFile(
        join(dir, "inline-extension-proxy.yaml"),
        "extension-engine-proxy-haproxy",
        "./extension-engine-proxy/haproxy.cfg",
      ).map(({ rule }) => rule),
    ).toEqual(["compose-haproxy-file"]);
    expect(
      checkProxyConfigFile(
        join(dir, "inline-sandbox-proxy.yaml"),
        "sandbox-proxy-haproxy",
        "./sandbox-proxy/haproxy.cfg",
      ).map(({ rule }) => rule),
    ).toEqual(["compose-haproxy-file"]);
  });

  it("requires the shipped configs and pinned HAProxy images in the repository", () => {
    expect(
      checkHaproxyImagePin(join(dir, "unpinned.yaml"), "extension-engine-proxy").map(
        ({ rule }) => rule,
      ),
    ).toEqual(["compose-haproxy-image-pin"]);
    expect(checkComposeHaproxyRepo(repoRoot)).toEqual([]);
  });
});
