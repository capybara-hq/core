import { type IncomingHttpHeaders, request } from "node:http";
import { createServer, request as tlsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { PresignedUpload } from "@capybara-hq/plugin-sdk";
import { expect } from "vitest";
import { selfSigned } from "../../kernel/test/net/self-signed.js";
import type { TestS3 } from "../src/containers.js";
export const host = "storage.isolation.test";
/** The download of this key stops after its first bytes until the listener closes. */
export const HELD_KEY = "revoke/held.bin";
const HELD_AFTER_BYTES = 32 * 1024;
/** The 5 s revocation bound: a revoked grant refuses new calls within it after the commit. */
export const REVOCATION_BOUND_MS = 5_000;

export type Gateway = Awaited<ReturnType<typeof gateway>>;

// Observe attempts before forwarding, including bucket-level DeleteObjects.
// Multipart evidence is recorded only after successful S3 responses.
export class StorageTraffic {
  denied = 0;
  unsupported = 0;
  private invalid = false;
  private deletes = 0;
  private lastStatus: number | null = null;
  private readonly started = new Set<string>();
  private readonly aborted = new Set<string>();
  request(method: string | undefined, url: URL) {
    if (
      method === "DELETE" &&
      url.pathname.endsWith("/revoke/partial.bin") &&
      url.searchParams.has("uploadId")
    )
      this.deletes++;
    if (
      url.pathname.endsWith("/deployment/unsupported") ||
      (method === "POST" && url.searchParams.has("delete"))
    )
      this.unsupported++;
  }
  response(method: string | undefined, url: URL, status: number, body = "") {
    if (!url.pathname.endsWith("/revoke/partial.bin")) return;
    if (method === "DELETE" && url.searchParams.has("uploadId")) this.lastStatus = status;
    if (status < 200 || status >= 300) return;
    const creating = method === "POST" && url.searchParams.has("uploads");
    if (!creating && !(method === "DELETE" && url.searchParams.has("uploadId"))) return;
    const id = creating
      ? /<UploadId>([^<]+)<\/UploadId>/.exec(body)?.[1]
      : url.searchParams.get("uploadId");
    if (!id) {
      this.invalid = true;
      return;
    }
    const key = JSON.stringify([url.pathname, id]);
    if (creating) {
      if (this.started.has(key)) this.invalid = true;
      this.started.add(key);
    } else {
      if (!this.started.has(key)) this.invalid = true;
      else this.aborted.add(key);
    }
  }
  get initiated() {
    return this.started.size;
  }
  multipart() {
    return {
      initiated: this.initiated,
      deletes: this.deletes,
      lastStatus: this.lastStatus,
      matched: this.aborted.size,
      invalid: this.invalid,
    };
  }
  complete() {
    return !this.invalid && this.initiated > 0 && this.aborted.size === this.initiated;
  }
}

/**
 * A TLS listener for the store's reviewed origin that forwards each signed request unchanged
 * (Host, path, headers) to SeaweedFS. A GET of {@link HELD_KEY} sends its headers and first bytes,
 * then holds the rest, so a download stays in flight for as long as the test needs. `held` counts
 * the held downloads, `released` those whose connection the requesting host closed.
 */
export async function gateway(s3: TestS3, rejectEndpoint = false) {
  const { cert, key } = selfSigned([host], ["127.0.0.1"]);
  const counts = { held: 0, released: 0 };
  const traffic = new StorageTraffic();
  const server = createServer({ cert, key }, (req, res) => {
    const path = req.url ?? "/";
    const url = new URL(path, s3.endpoint);
    if (rejectEndpoint) {
      traffic.denied++;
      res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
      return;
    }
    traffic.request(req.method, url);
    const hold = req.method === "GET" && url.pathname.endsWith(`/${HELD_KEY}`);
    const upstream = request(
      s3.endpoint,
      { method: req.method, path, headers: req.headers },
      (response) => {
        if (url.pathname.endsWith("/revoke/partial.bin")) {
          let xml = "";
          if (req.method === "POST" && url.searchParams.has("uploads")) {
            // Only the small initiation response contains an UploadId.
            response.on("data", (chunk: Buffer) => {
              if (xml.length < 16384) xml += chunk.toString("utf8", 0, 16384 - xml.length);
            });
          }
          response.once("end", () =>
            traffic.response(req.method, url, response.statusCode ?? 502, xml),
          );
        }
        res.writeHead(response.statusCode ?? 502, response.headers);
        if (!hold || response.statusCode !== 200) {
          response.pipe(res);
          return;
        }
        counts.held++;
        res.once("close", () => {
          counts.released++;
          response.destroy();
        });
        let sent = 0;
        response.on("data", (chunk: Buffer) => {
          if (sent >= HELD_AFTER_BYTES) {
            response.pause();
            return;
          }
          sent += chunk.length;
          res.write(chunk);
        });
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    ca: cert,
    net: { hosts: { [`${host}:443`]: { address: "127.0.0.1", port } }, ca: cert },
    counts,
    traffic,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** What a browser gets from a presigned URL: the request goes to the listener as `host`. */
export function browser(
  gw: Gateway,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: Buffer },
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const target = new URL(url);
  if (target.host !== host || target.protocol !== "https:") {
    throw new Error(`presigned URL outside the reviewed origin: ${target.origin}`);
  }
  return new Promise((resolve, reject) => {
    const req = tlsRequest(
      {
        host: "127.0.0.1",
        port: gw.port,
        servername: host,
        ca: gw.ca,
        method: init.method,
        path: `${target.pathname}${target.search}`,
        headers: { host, ...init.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.end(init.body);
  });
}

/** Uploads `bytes` through a presigned POST form, as a browser would. */
export async function upload(
  gw: Gateway,
  signed: PresignedUpload,
  bytes: Buffer,
  contentType: string,
) {
  expect(signed.method).toBe("POST");
  const form = new FormData();
  for (const [name, value] of Object.entries(signed.fields ?? {})) form.append(name, value);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: contentType }), "upload.bin");
  const encoded = new Request("https://form.invalid/", { method: "POST", body: form });
  return browser(gw, signed.url, {
    method: "POST",
    headers: { ...signed.headers, "content-type": encoded.headers.get("content-type") ?? "" },
    body: Buffer.from(await encoded.arrayBuffer()),
  });
}
