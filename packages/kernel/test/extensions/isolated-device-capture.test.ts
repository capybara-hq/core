import { expect, it } from "vitest";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";

const connect = {
  origin: "https://api.example.invalid",
  method: "POST",
  path: "/v2/sandboxes/sb7/connect",
  headers: { "X-API-Key": "test-key", "Content-Type": "application/json" },
  query: {},
  body: { timeout: 300, memory: false },
};
const keys = { apiKey: "test-key" };

it("records the decoded request without retaining the key and returns the scripted identity", () => {
  const endpoint = capture("e2b", ["connect"], keys);
  expect(endpoint.receive(connect)).toStrictEqual({ sandboxID: "sb7", state: "running" });
  endpoint.done();
  expect(endpoint.requests).toHaveLength(1);
  expect(JSON.stringify(endpoint.requests)).not.toContain("test-key");
});

it.each([
  ["nested field", { ...connect, body: { timeout: 300, memory: true } }],
  ["omitted key", { ...connect, body: { ...connect.body, extension: undefined } }],
  ["target", { ...connect, path: "/v2/sandboxes/sb8/connect" }],
  ["credential", { ...connect, headers: { ...connect.headers, "X-API-Key": "wrong" } }],
])("refuses a changed %s before returning a response", (_, request) => {
  const endpoint = capture("e2b", ["connect"], keys);
  expect(() => endpoint.receive(request)).toThrow("Request mismatch");
});

it("enforces order and detects missing and surplus requests", () => {
  const endpoint = capture("docker", ["start", "pause"]);
  const start = {
    origin: "http://engine.invalid",
    method: "POST",
    path: "/v1.45/containers/c7/start",
    headers: {},
    query: {},
  };
  const pause = { ...start, path: "/v1.45/containers/c7/pause" };
  expect(() => capture("docker", ["start"]).receive(pause)).toThrow("Request mismatch");
  endpoint.receive(start);
  expect(() => endpoint.done()).toThrow("Missing request");
  endpoint.receive(pause);
  endpoint.done();
  expect(endpoint.requests).toStrictEqual([start, pause]);
  expect(() => endpoint.receive(start)).toThrow("Unexpected request");
});
it("checks secure input at the supervisor and the negotiated connection", () => {
  const endpoint = capture("local", ["streamOpen"]);
  const open = {
    deviceId: "d7",
    expectedConnectionId: "conn7",
    maxFrameBytes: 65536,
    frame: { type: "stream-open", streamId: "s7", body: { service: "demo.echo" } },
  };
  expect(() =>
    capture("local", ["streamOpen"]).receive({ ...open, expectedConnectionId: "conn8" }),
  ).toThrow("Request mismatch");
  endpoint.receive(open);
  endpoint.done();
  const stdin = capture("docker", ["stdin"], { secureInput: "private!" });
  const input = { destination: "exec7/stdin", bytes: 8, data: "private!" };
  expect(() =>
    capture("docker", ["stdin"], { secureInput: "private!" }).receive({
      ...input,
      data: "redacted",
    }),
  ).toThrow("Request mismatch");
  stdin.receive(input);
  stdin.done();
  expect(JSON.stringify(stdin.requests)).not.toContain("private!");
});

it("fails the whole trace if the sender swallows a mismatch and retries", () => {
  const endpoint = capture("e2b", ["connect"], keys);
  const hidden = Object.defineProperty({ ...connect }, "extra", { value: 42 });
  expect(() => endpoint.receive(hidden)).toThrow("Request mismatch");
  endpoint.receive(connect);
  expect(endpoint.requests).toHaveLength(2);
  expect(() => endpoint.done()).toThrow("Rejected request");
});

it("requires the configured byte length even for multibyte input", () => {
  expect(() => capture("docker", ["stdin"], { secureInput: "é1234567" })).toThrow(
    "invalid test secret",
  );
});
