// Run with pnpm exec tsx apps/web/scripts/check-embed-webkit.ts after installing Playwright WebKit.
// Use real sockets: Playwright route interception masks WebKit's sandboxed fetch failure.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { webkit } from "@playwright/test";
import { preflightPluginUi, proxyPluginUi } from "../src/lib/plugin-ui-proxy";

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const kernel = createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<!doctype html><title>embed</title>");
});
let externalHits = 0;
const external = createServer((_req, res) => {
  externalHits++;
  res.setHeader("access-control-allow-origin", "*");
  res.end("outside");
});
const web = createServer(async (req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html");
    res.end('<iframe sandbox="allow-scripts allow-forms" src="/plugin-ui/browser/page"></iframe>');
    return;
  }
  const request = new Request(`${origin}${req.url}`, {
    method: req.method ?? "GET",
    headers: { host: new URL(origin).host, authorization: req.headers.authorization ?? "" },
  });
  const response = await (req.method === "OPTIONS" ? preflightPluginUi : proxyPluginUi)(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});
const browser = await webkit.launch();
const origin = await listen(web);
try {
  process.env.CAPYBARA_KERNEL_URL = await listen(kernel);
  delete process.env.CAPYBARA_HTTP__PUBLIC_URL;
  const outside = await listen(external);
  const page = await browser.newPage();
  await page.goto(origin);
  const frame = page.frames()[1];
  assert(frame);
  const result = await frame.evaluate(async (url) => {
    const local = await fetch("/plugin-ui/browser/stream-ticket", {
      method: "POST",
      headers: { authorization: "Bearer fixture.test" },
    }).then(
      (r) => r.status,
      () => 0,
    );
    const violation = new Promise<string>((resolve) => {
      document.addEventListener("securitypolicyviolation", (e) => resolve(e.effectiveDirective), {
        once: true,
      });
    });
    const outside = await fetch(url).then(
      (r) => r.status,
      () => 0,
    );
    return { origin: self.origin, local, outside, directive: outside ? null : await violation };
  }, outside);
  assert.deepEqual(result, { origin: "null", local: 200, outside: 0, directive: "connect-src" });
  assert.equal(externalHits, 0);
} finally {
  await browser.close();
  for (const server of [web, external, kernel]) server.close();
}
