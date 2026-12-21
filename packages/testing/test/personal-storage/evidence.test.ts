import { expect, it } from "vitest";
import { resolveUpstreamTarget } from "../../../kernel/src/extensions/isolated/pg-upstream-target.js";
import { StorageTraffic } from "../storage-gateway.js";
import { createOwned, roleMounts, slotMount } from "./containers.js";
import {
  commandFailure,
  diagnostic,
  MultipartEvidence,
  refusal,
  roleFailure,
  safeReport,
} from "./diagnostics.ts";

it("counts a bucket DeleteObjects request even though no key appears in its URL", () => {
  const traffic = new StorageTraffic();
  traffic.request("POST", new URL("https://store.test/bucket/?delete=&x-id=DeleteObjects"));
  expect(traffic.unsupported).toBe(1);
});

it("requires a successful abort for each upload ID, even for the same key", () => {
  const traffic = new StorageTraffic();
  const url = "https://store.test/bucket/kernel/org/revoke/partial.bin";
  for (const id of ["first", "second+id"]) {
    traffic.response(
      "POST",
      new URL(`${url}?uploads`),
      200,
      `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
    );
  }
  traffic.response("DELETE", new URL(`${url}?uploadId=first`), 204);
  traffic.response("DELETE", new URL(`${url}?uploadId=second%2Bid`), 403);
  expect(traffic.complete()).toBe(false);
  traffic.response("DELETE", new URL(`${url}?uploadId=second%2Bid`), 204);
  expect(traffic.complete()).toBe(true);
});

it("rejects an unrelated successful abort even if the counts match", () => {
  const traffic = new StorageTraffic();
  const key = "https://store.test/bucket/kernel/org/revoke/partial.bin";
  traffic.response("POST", new URL(`${key}?uploads`), 200, "<UploadId>first</UploadId>");
  traffic.response("DELETE", new URL(`${key}?uploadId=other`), 204);
  expect(traffic.complete()).toBe(false);
});

it("removes only the named and labeled resource when creation times out", async () => {
  for (const kind of ["container", "volume", "image"] as const) {
    const calls: string[][] = [];
    const fake = async (...args: string[]) => {
      calls.push(args);
      if (calls.length === 1) throw new Error("timeout");
      return "other\nps6-owned";
    };
    const stack = new AsyncDisposableStack();
    await expect(
      createOwned(stack, fake, kind, "ps6-owned", "ps6=run", ["create"]),
    ).rejects.toThrow("timeout");
    await stack.disposeAsync();
    expect(calls[1]).toContain("label=ps6=run");
    expect(calls[2]?.at(-1)).toBe("ps6-owned");
    expect(calls[2]).not.toContain("other");
  }
});

it("keeps only a known diagnostic category", () => {
  expect(diagnostic("Error: Cannot find module /secret/token")).toBe("missing module");
  expect(diagnostic("unknown secret")).toBe("unknown failure");
});

it("mounts the SCRAM socket read-only on the role and only IPC on either supervisor", async () => {
  const socketDir = "/tmp/ps6-example/pg";
  const mounts = roleMounts("/tmp/ps6-example", socketDir);
  expect(mounts).toContain(`type=bind,src=${socketDir},dst=/var/run/postgresql,readonly`);
  for (const slot of ["control", "standard"]) {
    expect(slotMount(slot)).toEqual(["--mount", `type=volume,src=${slot},dst=/ipc,readonly`]);
  }
  const socket = "/var/run/postgresql/.s.PGSQL.5432";
  const url = "postgresql://127.0.0.1:32781/test";
  expect(await resolveUpstreamTarget({ url, socket, allowInsecureLoopback: false })).toEqual({
    kind: "socket",
    path: socket,
    port: 5432,
  });
});

it("reports only fixed stages and reasons, never a bootstrap path or rejected value", () => {
  const err = new Error(
    'invalid bootstrap manifest /private/key: marketplace: required when an entry has source "npm"',
  );
  expect(roleFailure(err, "startup")).toBe("bootstrap manifest: invalid manifest");
  const nested = new Error("Extension policy inventory is unavailable during startup", {
    cause: new Error("Unexpected storage archive /private/file"),
  });
  expect(roleFailure(nested, "startup")).toBe("bootstrap pin: archive mismatch");
  const socket = new Error("ENOENT: secret /private/socket");
  socket.stack =
    "Error: private\n    at checkDirectory (file:///private/secret/personal-store.js:180:7)";
  expect(roleFailure(socket, "startup")).toBe("storage slot: missing file or socket");
  expect(roleFailure(new Error("postgres://user:password@host/private"), "config")).toBe(
    "config: unknown failure",
  );
});

it("rejects untrusted diagnostic suffixes and keeps gate refusals separate from causes", () => {
  expect(safeReport("database: verification failed")).toBe("database: verification failed");
  expect(safeReport("database: verification failed private")).toBe("unknown failure");
  expect(commandFailure(new Error("invalid storage key: private"))).toBe("invalid storage key");
  const message = "Object storage readiness failed during backend";
  expect(refusal(`${message} private`)).toBe(message);
  const wrapper = new Error("another issue", { cause: new Error(message) });
  expect(refusal(wrapper.message)).toBeUndefined();
  expect(roleFailure(wrapper, "startup")).not.toContain(message);
});

it("distinguishes an absent DELETE from an unanswered, rejected or mismatched abort", () => {
  const traffic = new StorageTraffic();
  const key = "https://store.test/bucket/kernel/org/revoke/partial.bin";
  traffic.response("POST", new URL(`${key}?uploads`), 200, "<UploadId>private</UploadId>");
  const target = new URL(`${key}?uploadId=private`);
  expect(traffic.multipart()).toEqual({
    initiated: 1,
    deletes: 0,
    lastStatus: null,
    matched: 0,
    invalid: false,
  });
  traffic.request("DELETE", target);
  expect(traffic.multipart()).toMatchObject({ deletes: 1, lastStatus: null });
  traffic.response("DELETE", target, 403);
  expect(traffic.multipart()).toMatchObject({ lastStatus: 403, matched: 0 });
  expect(traffic.complete()).toBe(false);
  const other = new URL(`${key}?uploadId=other`);
  traffic.request("DELETE", other);
  traffic.response("DELETE", other, 204);
  expect(traffic.multipart()).toEqual({
    initiated: 1,
    deletes: 2,
    lastStatus: 204,
    matched: 0,
    invalid: true,
  });
  expect(traffic.complete()).toBe(false);
});

it("keeps begin outcomes at revocation separate from later outcomes and cleanup warnings", () => {
  const evidence = new MultipartEvidence();
  evidence.step({ action: "uploadPart", ok: true });
  const before = evidence.snapshot();
  evidence.step({ action: "beginMultipart", ok: true });
  evidence.step({ action: "beginMultipart", ok: false });
  const msg = "Object storage multipart cleanup failed";
  evidence.log({ level: "warn", msg: "Object storage request failed", plugin: "object-store-s3" });
  evidence.log({ level: "warn", msg, plugin: "other" });
  evidence.log({ level: "info", msg, plugin: "object-store-s3" });
  evidence.log({
    level: "warn",
    msg: "Object storage multipart cleanup failed",
    plugin: "object-store-s3",
    key: "private",
  });
  expect(before).toEqual({ begun: 0, beginFailed: 0, cleanupFailed: 0 });
  expect(evidence.snapshot()).toEqual({ begun: 1, beginFailed: 1, cleanupFailed: 1 });
});
