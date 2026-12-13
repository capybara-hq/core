import {
  type BrokeredObjectStore,
  platformOnly,
  type StorageOperation,
  secret,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { invocationUsesConfig } from "../../src/extensions/isolated/child-protocol.js";
import { ChildRegistrationLedger } from "../../src/extensions/isolated/child-registration.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { storageOperation } from "../../src/extensions/isolated/codecs/object-store.js";
import {
  dispatchStorageStep,
  StorageBinding,
} from "../../src/extensions/isolated/object-store-broker.js";
import { reviewedStorageConfig } from "../../src/extensions/isolated/s3-transport.js";

const scope = {
  mode: "deployment",
  role: "worker",
  invocation: "call",
  revision: "rev",
  lane: "lane",
} as const;
const config = {
  endpoint: "https://private.example",
  publicEndpoint: "https://public.example",
  region: "us-east-1",
  forcePathStyle: true,
  bucket: "test-bucket",
  accessKeyId: "ACCESS-CANARY",
  secretAccessKey: "SECRET-CANARY",
};
const fields = {
  endpoint: z.string(),
  publicEndpoint: z.string(),
  region: z.string(),
  forcePathStyle: z.boolean(),
  bucket: z.string(),
  accessKeyId: secret(z.string()),
  secretAccessKey: secret(z.string()),
};
const key = "deployment/test/a b";
const post = {
  method: "presignPut",
  key,
  options: { ttlSeconds: 90, maxSize: 42, contentType: "text/plain" },
} as const;
function fixture(
  op: StorageOperation = post,
  fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 })),
) {
  let live = true;
  let current = true;
  let now = 0;
  const codec = new CodecInvocation(scope, {
    now: () => now,
    parentDeadline: 60_000,
    maxTimeoutMs: 60_000,
    maxReferences: 1,
  });
  const binding = new StorageBinding(
    op,
    reviewedStorageConfig(platformOnly(z.object(fields)), config),
    { fetch },
    () => current,
  );
  const request = binding.request(codec, async () => live);
  const frames: unknown[] = [request];
  const step = async (action: string) => {
    const args = [request.handle, action];
    frames.push(args);
    const progress = await dispatchStorageStep(codec, scope, args, codec.signal);
    frames.push(progress);
    return progress;
  };
  const ledger = new ChildRegistrationLedger(
    undefined,
    undefined,
    async <T>(_domain: string, _method: string, args: unknown[]) =>
      (await step(String(args[1]))) as T,
  );
  const provider: BrokeredObjectStore = {
    transport: "s3",
    async execute(operation, next) {
      if (operation.method === "deletePrefix") {
        for (;;) {
          const progress = await next("listForDeletion");
          if (progress.done) return progress.instruction;
          await next("deletePage");
        }
      }
      const result = await next(operation.method);
      if (!result.done) throw new Error("Expected a terminal");
      return result.instruction;
    },
    async uri(full) {
      return `s3://test-bucket/${full}`;
    },
  };
  ledger.runners().provide("object-store@1", provider);
  const invoke = async () => {
    const response = await ledger.handler("object-store")([request], codec.signal, {});
    frames.push(response);
    return response;
  };
  return {
    binding,
    codec,
    step,
    invoke,
    frames,
    request,
    fetch,
    ledger,
    replace: () => {
      current = false;
    },
    revoke: () => {
      live = false;
    },
    expire: () => {
      now = 60_001;
    },
    close: () => {
      binding.close();
      codec.close();
    },
  };
}

describe("isolated object-store control", () => {
  it("requires a platform-only destination and both secret markers", () => {
    expect(() => reviewedStorageConfig(z.object(fields), config)).toThrow();
    expect(() =>
      reviewedStorageConfig(platformOnly(z.object({ ...fields, accessKeyId: z.string() })), config),
    ).toThrow();
    expect(() =>
      reviewedStorageConfig(platformOnly(z.object(fields)), {
        ...config,
        endpoint: "https://user@other.test",
      }),
    ).toThrow();
  });
  it("rejects invalid control data before dispatch", () => {
    for (const bad of [
      { ...post, key: "deployment/a${" },
      { ...post, key: "/a" },
      { ...post, key: "kernel/not-an-org/k" },
      { ...post, key: "deployment/../x" },
      { ...post, key: `deployment/${"界".repeat(340)}` },
      { ...post, endpoint: "https://other.example" },
      { ...post, options: { ...post.options, ttlSeconds: 604801 } },
      { method: "get", key, range: { start: 2, end: 1 } },
      { method: "put", key, body: "no", contentType: "text/plain" },
      { method: "list", prefix: "", limit: 1 },
      { method: "list", prefix: "deployment/", limit: 1001 },
    ])
      expect(() => storageOperation(bad)).toThrow();
  });
  it("signs only after single-use redemption without sending either credential or form into the child", async () => {
    const f = fixture();
    try {
      expect(invocationUsesConfig("object-store")).toBe(false);
      expect(f.ledger.declarations).toEqual([
        { kind: "object-store", id: "object-store", transport: "s3", uri: true },
      ]);
      await expect(f.binding.redeem(f.codec, f.request.handle)).rejects.toThrow();
      const instruction = await f.invoke();
      expect(JSON.stringify(f.frames)).not.toMatch(/CANARY|Policy|Signature|https:/);
      const signed = (await f.binding.redeem(f.codec, instruction)) as {
        url: string;
        method: string;
        fields: Record<string, string>;
      };
      expect(signed.method).toBe("POST");
      expect(new URL(signed.url).origin).toBe(config.publicEndpoint);
      const policy = JSON.parse(Buffer.from(signed.fields.Policy ?? "", "base64").toString());
      expect(policy.conditions).toEqual(
        expect.arrayContaining([
          { key },
          { bucket: config.bucket },
          ["content-length-range", 0, 42],
          ["eq", "$Content-Type", "text/plain"],
        ]),
      );
      expect(JSON.stringify(signed)).not.toContain(config.secretAccessKey);
      await expect(f.binding.redeem(f.codec, instruction)).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("signs the exact GET, response type, disposition and TTL for the browser only", async () => {
    const f = fixture({
      method: "presignGet",
      key,
      options: { ttlSeconds: 30, downloadName: "你好", responseContentType: "image/png" },
    });
    try {
      const url = new URL((await f.binding.redeem(f.codec, await f.invoke())) as string);
      expect(url.origin).toBe(config.publicEndpoint);
      expect(decodeURIComponent(url.pathname)).toBe(`/test-bucket/${key}`);
      expect(url.searchParams.get("response-content-disposition")).toContain(
        "attachment; filename=",
      );
      expect(url.searchParams.get("response-content-type")).toBe("image/png");
      expect(url.searchParams.get("X-Amz-Expires")).toBe("30");
      expect(JSON.stringify(f.frames)).not.toMatch(/CANARY|Signature|https:/);
    } finally {
      f.close();
    }
  });
  it.each(["revoke", "replace", "expire"] as const)("fences an instruction on %s", async (stop) => {
    const f = fixture();
    try {
      const instruction = await f.invoke();
      f[stop]();
      await expect(f.binding.redeem(f.codec, instruction)).rejects.toThrow();
    } finally {
      f.close();
    }
  });
  it("rejects mismatched scopes, operations, forged results and raw signing requests", async () => {
    const f = fixture();
    try {
      for (const mismatch of [
        { role: "api" as const },
        { lane: "other" },
        { revision: "other" },
        { invocation: "other" },
      ])
        await expect(
          dispatchStorageStep(
            f.codec,
            { ...scope, ...mismatch },
            [f.request.handle, "presignPut"],
            f.codec.signal,
          ),
        ).rejects.toThrow();
      await expect(f.step("sign")).rejects.toThrow();
      await expect(f.binding.redeem(f.codec, "https://other.example")).rejects.toThrow();
      await expect(f.step("delete")).rejects.toThrow();
      expect(f.fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("requires the exact unsigned URI", async () => {
    const f = fixture({ method: "uri", key });
    try {
      await expect(
        f.binding.redeem(f.codec, "https://example.test/?signature=x"),
      ).rejects.toThrow();
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBe(
        `s3://test-bucket/${key}`,
      );
    } finally {
      f.close();
    }
  });
  it("routes only the bound delete through guarded fetch and never returns the signed request", async () => {
    const f = fixture({ method: "delete", key });
    try {
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBeUndefined();
      const [url, init] = f.fetch.mock.calls[0] ?? [];
      expect(new URL(String(url)).origin).toBe(config.endpoint);
      expect(init?.method).toBe("DELETE");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toContain("AWS4-HMAC-SHA256");
      expect(JSON.stringify(f.frames)).not.toMatch(/CANARY|Signature|https:/);
    } finally {
      f.close();
    }
  });

  it("re-lists after each batch and accounts only for confirmed deletes", async () => {
    let page = 0;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("<DeleteResult/>");
      const items =
        page < 2 ? `<Contents><Key>deployment/test/${page}</Key><Size>7</Size></Contents>` : "";
      page++;
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
      );
    });
    const f = fixture({ method: "deletePrefix", prefix: "deployment/test/" }, fetch);
    try {
      await expect(f.binding.redeem(f.codec, await f.invoke())).resolves.toBe(2);
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
        "GET",
        "POST",
        "GET",
        "POST",
        "GET",
      ]);
    } finally {
      f.close();
    }
  });
  it("never lets the child nominate a deletion page or delete an out-of-scope item", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>deployment/sibling</Key><Size>1</Size></Contents></ListBucketResult>",
        ),
    );
    const f = fixture({ method: "deletePrefix", prefix: "deployment/test/" }, fetch);
    try {
      await expect(f.invoke()).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(f.step("deletePage")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });
  it("rejects redirects without exposing vendor errors", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(config.secretAccessKey, {
          status: 307,
          headers: { location: "https://other.example" },
        }),
    );
    const f = fixture({ method: "head", key }, fetch);
    try {
      await expect(f.invoke()).rejects.toThrow("Isolated RPC handler failed");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.frames)).not.toContain("CANARY");
    } finally {
      f.close();
    }
  });
});
