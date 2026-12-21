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

/**
 * A TLS listener for the store's reviewed origin that forwards each signed request unchanged
 * (Host, path, headers) to SeaweedFS. A GET of {@link HELD_KEY} sends its headers and first bytes,
 * then holds the rest, so a download stays in flight for as long as the test needs. `held` counts
 * the held downloads, `released` those whose connection the requesting host closed.
 */
export async function gateway(s3: TestS3, rejectEndpoint = false) {
  const { cert, key } = selfSigned([host], ["127.0.0.1"]);
  const counts = { held: 0, released: 0 };
  const traffic = {
    denied: 0,
    started: new Set<string>(),
    aborted: new Set<string>(),
    unsupported: 0,
  };
  const server = createServer({ cert, key }, (req, res) => {
    const path = req.url ?? "/";
    const url = new URL(path, s3.endpoint);
    if (rejectEndpoint) {
      traffic.denied++;
      res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
      return;
    }
    if (url.pathname.endsWith("/deployment/unsupported")) traffic.unsupported++;
    const hold = req.method === "GET" && url.pathname.endsWith(`/${HELD_KEY}`);
    const upstream = request(
      s3.endpoint,
      { method: req.method, path, headers: req.headers },
      (response) => {
        if (
          url.pathname.endsWith("/revoke/partial.bin") &&
          response.statusCode &&
          response.statusCode < 300
        ) {
          if (req.method === "POST" && url.searchParams.has("uploads"))
            traffic.started.add(url.pathname);
          if (req.method === "DELETE" && url.searchParams.has("uploadId"))
            traffic.aborted.add(url.pathname);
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
