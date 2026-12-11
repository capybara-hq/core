import { randomBytes } from "node:crypto";
import {
  connectorEndpointJsonSchema,
  credentialOrigin,
  credentialOrigins,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { isolatedEndpointSchema } from "../../src/extensions/isolated/admission.js";
import {
  CONNECTOR_CHUNK_BYTES,
  CONNECTOR_ENDPOINT_BYTES,
  CONNECTOR_LIST_LIMITS,
  CONNECTOR_PAGE_BYTES,
  CONNECTOR_RESULT_BYTES,
  ConnectorListAssembly,
  connectorChunk,
  connectorCredential,
  connectorElicitation,
  connectorOpenReply,
  connectorPage,
  connectorRequest,
  connectorResultOrStream,
  connectorResultReply,
  connectorToolResult,
  jsonBytes,
  readConnectorStream,
} from "../../src/extensions/isolated/codecs/connector.js";
import { CODEC_CONTROL_BYTES } from "../../src/extensions/isolated/codecs/framing.js";

// The connector@1 codecs (plan task 3.2d): request and page bounds, oversized entries, catalog caps,
// result streams, and the values that may cross as auth().

const handle = () => randomBytes(32).toString("base64url");

describe("connector requests", () => {
  it("refuses a forged handle, an extra field and oversized values", () => {
    const valid = { orgId: "org", handle: handle(), list: "tools" };
    expect(connectorRequest("list", valid)).toEqual(valid);
    for (const forged of ["", "short", `${handle()}x`, handle().replace(/.$/, "*"), 42]) {
      expect(() => connectorRequest("list", { ...valid, handle: forged })).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
    }
    expect(() => connectorRequest("list", { ...valid, extra: true })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
    expect(() => connectorRequest("list", { ...valid, cursor: "1".repeat(65) })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
    const callbacks = { auth: handle(), unauthorized: handle() };
    expect(() =>
      connectorRequest("open", {
        orgId: "org",
        endpoint: { notes: "n".repeat(CONNECTOR_ENDPOINT_BYTES) },
        callbacks,
      }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
    expect(() =>
      connectorRequest("open", { orgId: "org", endpoint: {}, callbacks: { auth: "forged" } }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
    expect(() =>
      connectorRequest("callTool", {
        orgId: "org",
        handle: handle(),
        name: "big",
        input: { text: "i".repeat(CONNECTOR_PAGE_BYTES) },
      }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
  });

  it("crosses a plugin's ToolError as its message and kind only", () => {
    expect(() =>
      connectorOpenReply({ error: { message: "Reconnect.", kind: "unavailable" } }),
    ).toThrow(new ToolError("Reconnect.", { kind: "unavailable" }));
    expect(() =>
      connectorOpenReply({ error: { message: "x", kind: "error", stack: "at child" } }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
    expect(() => connectorOpenReply({ handle: "forged", has: {} })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
  });
});

describe("connector pages", () => {
  it("fills each page up to one Control frame and flags an entry larger than any page", () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ name: `t${i}`, d: "x".repeat(20_000) }));
    let offset = 0;
    const pages: unknown[][] = [];
    while (offset < items.length) {
      const page = connectorPage(items, offset);
      if ("tooLarge" in page) throw new Error("unexpected");
      expect(jsonBytes(page.items) ?? Infinity).toBeLessThanOrEqual(CONNECTOR_PAGE_BYTES);
      expect(CONNECTOR_PAGE_BYTES).toBeLessThan(CODEC_CONTROL_BYTES);
      pages.push(page.items);
      offset = page.end;
    }
    expect(pages.flat()).toEqual(items);
    expect(pages.length).toBeGreaterThan(1);
    expect(connectorPage([{ d: "x".repeat(CONNECTOR_PAGE_BYTES) }], 0)).toEqual({
      tooLarge: true,
    });
  });

  it("assembles pages, checking every entry and refusing a list past the caps", () => {
    const tools = new ConnectorListAssembly("tools");
    expect(tools.add({ items: [{ name: "a" }], next: "1.1" })).toBe("1.1");
    expect(tools.add({ items: [{ name: "b" }] })).toBeUndefined();
    expect(tools.items.map((tool) => tool.name)).toEqual(["a", "b"]);

    // an entry that fails the item shape
    expect(() =>
      new ConnectorListAssembly("resources").add({ items: [{ name: "no uri" }] }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
    // an entry too large for one page: an actionable error
    expect(() => new ConnectorListAssembly("tools").add({ tooLarge: true })).toThrow(ToolError);
    // a cursor that does not move would page forever
    const looping = new ConnectorListAssembly("tools");
    looping.add({ items: [{ name: "a" }], next: "1.1" });
    expect(() => looping.add({ items: [{ name: "b" }], next: "1.1" })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
    // past the count cap
    const counted = new ConnectorListAssembly("tools", { items: 3, bytes: 1_000_000 });
    expect(() =>
      counted.add({ items: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }] }),
    ).toThrow(/more than 3 tools/);
    // past the byte cap, across pages
    const sized = new ConnectorListAssembly("prompts", { items: 100, bytes: 200 });
    sized.add({ items: [{ name: "p", arguments: [], description: "d".repeat(100) }], next: "1.1" });
    expect(() =>
      sized.add({ items: [{ name: "q", arguments: [], description: "d".repeat(100) }] }),
    ).toThrow(/add up to more than/);
    // the shipped caps
    expect(CONNECTOR_LIST_LIMITS.tools.items).toBe(1_000);
    // a plugin's ToolError while listing
    expect(() =>
      new ConnectorListAssembly("tools").add({ error: { message: "Denied.", kind: "error" } }),
    ).toThrow(new ToolError("Denied."));
  });
});

describe("connector results", () => {
  it("inlines a result that fits a page and streams a larger one, checked by size", async () => {
    const small = { content: [{ type: "text", text: "ok" }] };
    expect(connectorResultOrStream(small, () => "unused")).toEqual({ result: small });
    const big = { content: [{ type: "text", text: "y".repeat(3 * CONNECTOR_CHUNK_BYTES + 7) }] };
    let kept: Uint8Array | undefined;
    const reply = connectorResultOrStream(big, (bytes) => {
      kept = bytes;
      return "r1";
    });
    expect(reply).toEqual({ stream: { id: "r1", bytes: kept?.byteLength } });
    const stream = connectorResultReply(reply);
    if (!("stream" in stream)) throw new Error("expected a stream");
    const read = await readConnectorStream(stream.stream.bytes, async (offset) =>
      connectorChunk(kept as Uint8Array, offset),
    );
    expect(connectorToolResult(read)).toEqual(big);
    // a chunk past the declared size, or a stream that ends short, is invalid
    await expect(
      readConnectorStream(10, async () => ({
        chunk: Buffer.from("x".repeat(11)).toString("base64"),
      })),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(readConnectorStream(10, async () => ({ chunk: "!!" }))).rejects.toMatchObject({
      code: "invalid",
    });
    expect(() =>
      connectorResultOrStream({ text: "z".repeat(CONNECTOR_RESULT_BYTES) }, () => "r"),
    ).toThrow(expect.objectContaining({ code: "overloaded" }));
    expect(() => connectorToolResult({ content: [{ type: "video", uri: "x" }] })).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
  });
});

describe("connector callbacks", () => {
  it("lets only a connector reference or nothing cross as auth()", () => {
    const ref = `ccr_${randomBytes(32).toString("base64url")}`;
    expect(connectorCredential({ secretRef: ref })).toEqual({ secretRef: ref });
    expect(connectorCredential({})).toEqual({});
    for (const raw of [
      { secretRef: "Bearer tok" },
      { headers: { Authorization: "Bearer tok" } },
      { secretRef: ref, query: { api_key: "k" } },
    ]) {
      expect(() => connectorCredential(raw)).toThrow(expect.objectContaining({ code: "invalid" }));
    }
  });

  it("bounds an elicitation the child relays", () => {
    expect(
      connectorElicitation({ mode: "url", message: "m", url: "https://x", elicitationId: "e" }),
    ).toEqual({ mode: "url", message: "m", url: "https://x", elicitationId: "e" });
    expect(() =>
      connectorElicitation({
        mode: "form",
        message: "m",
        requestedSchema: { big: "s".repeat(70_000) },
      }),
    ).toThrow(expect.objectContaining({ code: "invalid" }));
  });
});

describe("connector endpoint schemas", () => {
  const endpoint = z
    .object({
      url: credentialOrigin(z.url()),
      specUrl: z.url().optional(),
      headers: z.record(z.string(), z.string()).default({}),
    })
    .strict();

  it("compiles a registered endpoint schema and reads the credential origins from it", () => {
    const json = connectorEndpointJsonSchema(endpoint);
    const compiled = isolatedEndpointSchema(json);
    expect(compiled.safeParse({ url: "https://api.example.com/mcp" }).data).toEqual({
      url: "https://api.example.com/mcp",
      headers: {},
    });
    expect(compiled.safeParse({ url: "https://a.example", other: 1 }).success).toBe(false);
    expect(compiled.safeParse({ url: "https://a.example", headers: { a: 1 } }).success).toBe(false);
    expect(
      credentialOrigins(json, {
        url: "https://api.example.com/mcp",
        specUrl: "https://doc.example",
      }),
    ).toEqual(["https://api.example.com"]);
  });

  it("refuses executable or unbounded schema features", () => {
    expect(() =>
      isolatedEndpointSchema({
        type: "object",
        properties: { a: { type: "string", pattern: "x" } },
      }),
    ).toThrow();
    expect(() =>
      isolatedEndpointSchema({
        type: "object",
        propertyNames: { type: "string", pattern: "^a" },
        additionalProperties: { type: "string" },
      }),
    ).toThrow();
    expect(() => isolatedEndpointSchema({ type: "string" })).toThrow();
  });
});
