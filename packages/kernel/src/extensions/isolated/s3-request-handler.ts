import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import type { ExtensionNet } from "@capybara-hq/plugin-sdk";

type RequestHandler = Extract<NonNullable<S3ClientConfig["requestHandler"]>, { handle: unknown }>;

interface SignedRequest {
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  method: string;
  query?: Record<string, string | string[] | null>;
  headers: Record<string, string>;
  body?: unknown;
}

const escapeQuery = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Adapt the official plugin's guarded request handler. No child-provided URL or headers. */
export function s3RequestHandler(
  net: Pick<ExtensionNet, "fetch">,
  check: (url: URL) => void,
): RequestHandler {
  return {
    async handle(
      request: SignedRequest,
      { abortSignal, requestTimeout }: { abortSignal?: unknown; requestTimeout?: number } = {},
    ) {
      const query = Object.entries(request.query ?? {})
        .sort(([a], [b]) => {
          if (a < b) return -1;
          return a > b ? 1 : 0;
        })
        .flatMap(([key, value]) => {
          const encoded = escapeQuery(key);
          if (value === null) return encoded;
          return [value].flat().map((item) => `${encoded}=${escapeQuery(item)}`);
        })
        .join("&");
      const port = request.port === undefined ? "" : `:${request.port}`;
      const url = `${request.protocol}//${request.hostname}${port}${request.path}${query ? `?${query}` : ""}`;

      check(new URL(url));
      const data = request.body as RequestInit["body"] | Readable;
      const body =
        data instanceof Readable
          ? (Readable.toWeb(data) as unknown as ReadableStream<Uint8Array>)
          : data;
      const headers = new Headers(request.headers);
      // Fetch computes the same signed length for fixed bodies. Let it write that header once.
      // A streamed body still needs the length supplied by the SDK.
      if (
        (body != null && !(body instanceof ReadableStream)) ||
        (headers.get("content-length") === "0" &&
          (request.method === "POST" || request.method === "PUT"))
      ) {
        headers.delete("content-length");
      }
      headers.set("accept-encoding", headers.get("accept-encoding") ?? "identity");

      // The object-store API and the multipart uploader both pass native abort signals.
      const signal = abortSignal as AbortSignal | undefined;
      const timeout = requestTimeout ? AbortSignal.timeout(requestTimeout) : undefined;
      // abort-any(short): the bound step and optional SDK timeout cover only this request and body.
      const requestSignal =
        signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
      const init: RequestInit & { duplex?: "half" } = {
        method: request.method,
        headers,
        redirect: "error",
        ...(body !== undefined && { body, duplex: "half" }),
        ...(requestSignal !== undefined && { signal: requestSignal }),
      };
      const response = await net.fetch(url, init);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error("Object storage redirect refused");
      }
      return {
        response: {
          statusCode: response.status,
          reason: response.statusText,
          headers: Object.fromEntries(response.headers),
          // The Node SDK consumes Node streams even though the broker returns a Web stream.
          ...(response.body !== null && {
            body: Readable.fromWeb(response.body as unknown as NodeWebReadableStream<Uint8Array>),
          }),
        },
      };
    },
    updateHttpClientConfig() {},
    httpHandlerConfigs: () => ({}),
  };
}
