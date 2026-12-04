import type { IncomingMessage } from "node:http";

export function brokered(
  ctx: { net: { fetch(url: string): Promise<Response> } },
  _message?: IncomingMessage,
) {
  return ctx.net.fetch("https://example.invalid");
}

export function injected(fetch: (url: string) => Promise<Response>) {
  return fetch("https://example.invalid");
}

// fetch("https://example.invalid") in documentation is allowed.
export const example = 'import("node:net")';
