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

// biome-ignore lint/suspicious/noShadowRestrictedNames: This fixture exercises a shadowed global.
export function localNames(globalThis: { fetch: () => void }, require: (name: string) => void) {
  const { fetch } = globalThis;
  const local = globalThis;
  fetch();
  local.fetch();
  require(example);
}
