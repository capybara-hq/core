import { expect, it } from "vitest";
import { StorageTraffic } from "../storage-gateway.js";
import { createOwned, diagnostic } from "./containers.js";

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
