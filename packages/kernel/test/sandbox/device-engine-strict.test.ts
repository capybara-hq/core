import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  deriveEngineKeys,
  engineTag,
  keyConfirm,
  parseEngineInfo,
} from "../../src/sandbox/device-engine-guard/engine-identity.js";
import {
  ByteReader,
  readStrictResponse,
} from "../../src/sandbox/device-engine-guard/engine-wire.js";
import { GuardRefusal } from "../../src/sandbox/device-engine-guard/reasons.js";
import { jsonField, parseStrictJson } from "../../src/sandbox/device-engine-guard/strict-json.js";
import { defaultInfo } from "./device-engine-fakes.js";

const ID = "6f1c2a4e-8d3b-4c5a-9e7f-0a1b2c3d4e5f";

function reasonOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof GuardRefusal ? error.reason : `unexpected: ${String(error)}`;
  }
  return undefined;
}

async function asyncReasonOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return error instanceof GuardRefusal ? error.reason : `unexpected: ${String(error)}`;
  }
  return undefined;
}

const json = (text: string, max = 1024) => parseStrictJson(Buffer.from(text), max);

describe("strict JSON", () => {
  it("parses ordinary JSON, allowing trailing whitespace such as the Engine's newline", () => {
    expect(json('{"a":[1,-2.5e3,true,false,null,"x\\u00e9"],"b":{}}\n')).toEqual({
      a: [1, -2500, true, false, null, "xé"],
      b: {},
    });
  });

  it.each([
    ["a duplicate key", '{"a":1,"a":1}'],
    ["a nested duplicate key", '{"x":{"ID":"1","ID":"1"}}'],
    ["a case-conflicting key", '{"NetworkMode":"none","networkmode":"cap-x"}'],
    ["a case conflict through an escape", '{"ID":"1","\\u0069d":"2"}'],
    ["a non-ASCII key (Go folds U+017F to S)", '{"Hoſtconfig":{}}'],
    ["trailing bytes", '{"a":1} {"a":2}'],
    ["a trailing comma", '{"a":1,}'],
    ["truncation", '{"a":[1,2'],
    ["a lone surrogate", '{"a":"\\ud800"}'],
    ["a raw control character", '{"a":"x\ny"}'],
    ["a leading zero", '{"a":01}'],
    ["an empty body", ""],
    ["a byte-order mark", '﻿{"a":1}'],
  ])("refuses %s", (_name, text) => {
    expect(reasonOf(() => json(text))).toBe("json_invalid");
  });

  it("refuses invalid UTF-8", () => {
    expect(
      reasonOf(() => parseStrictJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 64)),
    ).toBe("json_invalid");
  });

  it("refuses a body over its bound and nesting past its depth", () => {
    expect(reasonOf(() => json(`{"a":"${"x".repeat(2000)}"}`))).toBe("json_invalid");
    expect(reasonOf(() => json(`${"[".repeat(100)}${"]".repeat(100)}`))).toBe("json_invalid");
  });

  it("keeps __proto__ an ordinary key and looks fields up case-insensitively", () => {
    const value = json('{"__proto__":{"polluted":true},"HostConfig":{"NetworkMode":"none"}}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(value as object)).toEqual(["__proto__", "HostConfig"]);
    const lower = json('{"hostconfig":{"networkmode":"none"}}');
    expect(jsonField(jsonField(lower, "HostConfig"), "NetworkMode")).toBe("none");
  });
});

describe("the /info parse", () => {
  const info = (value: unknown) => Buffer.from(JSON.stringify(value));

  it("reads the canonical ID and the measured facts", () => {
    const parsed = parseEngineInfo(
      info({
        ...defaultInfo(ID),
        SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=userns"],
      }),
    );
    expect(parsed.id).toBe(ID);
    expect(parsed.facts).toEqual({
      seccomp: true,
      apparmor: true,
      cgroupV2: true,
      runsc: true,
      userns: true,
    });
    const legacy = "ABCD:EFGH:IJKL:MNOP:QRST:UVWX:YZ23:4567:ABCD:EFGH:IJKL:MNOP";
    expect(parseEngineInfo(info({ ...defaultInfo(legacy) })).id).toBe(legacy);
  });

  it("reads runsc as registered only with --oci-seccomp as its last word on seccomp", () => {
    // gVisor ignores the container's seccomp profile unless runsc runs with --oci-seccomp.
    const runsc = (runtimeArgs: unknown) =>
      parseEngineInfo(
        info({
          ...defaultInfo(ID),
          Runtimes: {
            runsc: {
              path: "/usr/local/bin/runsc",
              ...(runtimeArgs !== undefined && { runtimeArgs }),
            },
          },
        }),
      ).facts.runsc;
    expect(runsc(["--oci-seccomp"])).toBe(true);
    expect(runsc(["--platform=systrap", "--oci-seccomp=true"])).toBe(true);
    expect(runsc(["-oci-seccomp"])).toBe(true);
    expect(runsc(undefined)).toBe(false);
    expect(runsc([])).toBe(false);
    expect(runsc(["--oci-seccomp", "--oci-seccomp=false"])).toBe(false);
    expect(runsc(["--oci-seccomp=0"])).toBe(false);
    expect(runsc(["--debug"])).toBe(false);
  });

  it("refuses runsc runtime args that are not strings", () => {
    expect(
      reasonOf(() =>
        parseEngineInfo(
          info({ ...defaultInfo(ID), Runtimes: { runsc: { path: "runsc", runtimeArgs: [1] } } }),
        ),
      ),
    ).toBe("info_invalid");
  });

  it("reports missing daemon defaults as false facts", () => {
    const parsed = parseEngineInfo(
      info({
        ID,
        SecurityOptions: ["name=seccomp,profile=unconfined"],
        CgroupVersion: "1",
        Runtimes: { runc: { path: "runc" } },
      }),
    );
    expect(parsed.facts).toEqual({
      seccomp: false,
      apparmor: false,
      cgroupV2: false,
      runsc: false,
      userns: false,
    });
  });

  it.each([
    ["a missing ID", { ...defaultInfo(ID), ID: undefined }],
    ["an ID only in another case", { ...defaultInfo(ID), ID: undefined, Id: ID }],
    ["a non-canonical ID", { ...defaultInfo(ID), ID: `${ID} ` }],
    ["an upper-case UUID", { ...defaultInfo(ID), ID: ID.toUpperCase() }],
    ["a numeric ID", { ...defaultInfo(ID), ID: 7 }],
    ["SecurityOptions that are not strings", { ...defaultInfo(ID), SecurityOptions: [1] }],
    ["Runtimes that is not an object", { ...defaultInfo(ID), Runtimes: ["runsc"] }],
    ["a body that is not an object", [ID]],
  ])("refuses %s", (_name, value) => {
    expect(reasonOf(() => parseEngineInfo(info(value)))).toBe("info_invalid");
  });

  it("refuses duplicate and case-conflicting ID keys", () => {
    expect(reasonOf(() => parseEngineInfo(Buffer.from(`{"ID":"${ID}","ID":"${ID}"}`)))).toBe(
      "json_invalid",
    );
    expect(reasonOf(() => parseEngineInfo(Buffer.from(`{"ID":"${ID}","id":"${ID}"}`)))).toBe(
      "json_invalid",
    );
  });

  it("refuses a body over 4 MiB", () => {
    const big = Buffer.from(
      JSON.stringify({ ...defaultInfo(ID), Padding: "x".repeat(4 * 1024 * 1024) }),
    );
    expect(reasonOf(() => parseEngineInfo(big))).toBe("json_invalid");
  });
});

describe("the strict HTTP response read", () => {
  async function read(raw: string, max = 1024) {
    const stream = new PassThrough();
    const reader = new ByteReader(stream);
    stream.end(raw);
    return readStrictResponse(reader, max);
  }
  const ok = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";

  it("reads a Content-Length and a chunked response", async () => {
    expect((await read(ok)).body.toString()).toBe("{}");
    const chunkedReply =
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n1\r\n}\r\n0\r\n\r\n";
    const response = await read(chunkedReply);
    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe("{}");
  });

  it.each([
    [
      "both Content-Length and chunked",
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}",
    ],
    [
      "two Content-Length headers",
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
    ],
    ["a non-numeric Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: +2\r\n\r\n{}"],
    [
      "a transfer coding other than chunked",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n",
    ],
    [
      "a chunk extension",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2;x=y\r\n{}\r\n0\r\n\r\n",
    ],
    [
      "a trailer",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-A: 1\r\n\r\n",
    ],
    ["no framing (close-delimited)", "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}"],
    ["a truncated body", "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{}"],
    ["bytes after the message", `${ok}HTTP/1.1 200 OK\r\n`],
    ["HTTP/1.0", "HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}"],
    ["a folded header", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n X: y\r\n\r\n{}"],
    ["a bare LF", "HTTP/1.1 200 OK\nContent-Length: 2\n\n{}"],
    ["a 101 upgrade", "HTTP/1.1 101 Switching Protocols\r\nUpgrade: tcp\r\n\r\n"],
    ["a body over the bound", `HTTP/1.1 200 OK\r\nContent-Length: 2000\r\n\r\n${"x".repeat(2000)}`],
    ["an endless header block", `HTTP/1.1 200 OK\r\nX: ${"y".repeat(70_000)}`],
  ])("refuses %s", async (_name, raw) => {
    expect(await asyncReasonOf(() => read(raw))).toBe("engine_response_invalid");
  });
});

describe("the engine key and tags", () => {
  it("derives distinct subkeys and binds the nonce and the tag", () => {
    const k = Buffer.alloc(32, 7);
    const keys = deriveEngineKeys(k);
    expect(keys.cmp.equals(keys.kc)).toBe(false);
    const tag = engineTag(keys.cmp, ID);
    expect(tag).toHaveLength(32);
    expect(tag.equals(engineTag(keys.cmp, `${ID.slice(0, -1)}0`))).toBe(false);
    expect(tag.equals(engineTag(deriveEngineKeys(Buffer.alloc(32, 8)).cmp, ID))).toBe(false);
    const nonce = Buffer.alloc(32, 1);
    expect(
      keyConfirm(keys.kc, nonce, tag).equals(keyConfirm(keys.kc, Buffer.alloc(32, 2), tag)),
    ).toBe(false);
  });
});
