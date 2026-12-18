import type { RpcFrame } from "@capybara-hq/kernel";

/**
 * The checked-in input frames of the `frame-coding` path benchmark (#1519 hardware-derived
 * expectations, gap 3): one real warm call of the `isolation-load` connector fixture
 * (`tool:lookup`) in the isolated arm, recorded on load2 on 2026-12-19 (diag 3d, source
 * `frames-1977068.jsonl#1`; 19 calls had this shape; coordinator ruling). The `dbLease`
 * token is replaced by a placeholder of the same length; bytes are `{"$bytes": base64}`. Fixed
 * inputs, so a benchmark result changes only with the coding code or the host.
 */

/** The recorded call's frame sequence, direction and method. */
export const RECORDED_WARM_SHAPE =
  "out:request:invoke in:request:broker.kv.get out:reply: in:request:broker.net.fetch out:reply: in:request:broker.net.read out:reply: in:request:broker.net.read out:reply: in:request:broker.kv.set out:reply: in:reply:";

/**
 * The frames the inventory counts as frame coding, in order: the invocation the kernel encodes,
 * then the 5 callback requests (`kv.get`, `net.fetch`, `net.read` ×2, `kv.set`) and the answer
 * it decodes.
 */
export const WARM_CALL_FRAMES = [
  {
    v: 1,
    t: "request",
    id: 23,
    method: "invoke",
    payload: {
      callback: "tool:lookup",
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: [
        {
          url: "http://10.213.9.1:45435/mcp",
          key: "key-38",
          diagnosticId: "load-isolated-28",
        },
        {
          orgId: "03fe552b-d30d-4e6b-8b4a-7f333bbf355c",
          accountId: "381f305a-c516-43a3-8256-73998ec99ff2",
          agentId: "isolation-load-agent",
          conversationId: "isolation-load",
          rootConversationId: "isolation-load",
          callId: "a793b76d-7236-42bf-abb7-8a6dbcbfb327",
          idempotencyKey: "9ce0ea90048e9e7e17671d5cc74d2a764c4688451a370b388417fb67fd85e921",
          role: "member",
        },
      ],
      configVersion: "e1d7f58b-4a14-4853-a19a-d3c33465e71c",
      diagnostics: true,
      dbLease: "LEASE_TOKEN_PLACEHOLDER_xxxxxxxxxxxxxxxxxxx",
    },
    timeoutMs: 59999,
  },
  {
    v: 1,
    id: 108,
    t: "request",
    method: "broker.kv.get",
    payload: {
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: ["lookup:key-38"],
    },
    timeoutMs: 60000,
  },
  {
    v: 1,
    id: 109,
    t: "request",
    method: "broker.net.fetch",
    payload: {
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: [
        "http://10.213.9.1:45435/mcp",
        {
          method: "POST",
          headers: [
            ["accept", "application/json, text/event-stream"],
            ["content-type", "application/json"],
            ["mcp-protocol-version", "2025-06-18"],
            ["x-capybara-load-call", "load-isolated-28"],
          ],
          redirect: "follow",
          body: "eyJqc29ucnBjIjoiMi4wIiwiaWQiOjEsIm1ldGhvZCI6InRvb2xzL2NhbGwiLCJwYXJhbXMiOnsibmFtZSI6Imxvb2t1cCIsImFyZ3VtZW50cyI6eyJrZXkiOiJrZXktMzgifX19",
        },
      ],
    },
    timeoutMs: 60000,
  },
  {
    v: 1,
    id: 110,
    t: "request",
    method: "broker.net.read",
    payload: {
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: ["02b19803-8851-40af-94c6-c0d4710514c3"],
    },
    timeoutMs: 60000,
  },
  {
    v: 1,
    id: 111,
    t: "request",
    method: "broker.net.read",
    payload: {
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: ["02b19803-8851-40af-94c6-c0d4710514c3"],
    },
    timeoutMs: 60000,
  },
  {
    v: 1,
    id: 112,
    t: "request",
    method: "broker.kv.set",
    payload: {
      invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
      args: [
        "lookup:key-38",
        "value-of-key-38",
        {
          ttlSeconds: 60,
        },
      ],
    },
    timeoutMs: 60000,
  },
  {
    v: 1,
    id: 23,
    t: "reply",
    payload: {
      value: {
        content: [
          {
            type: "text",
            text: '{"startedAt":1797619426820.6228,"finishedAt":1797619426828.4585,"hits":2,"cached":true,"connectorTiming":{"kvMs":1.0476380000000063,"sqlMs":2.753301000000647,"upstreamMs":4.0170710000002146}}',
          },
        ],
      },
      childPause: {
        loopMaxMs: 0.1358409999993455,
        gcMs: 0.5278339982032776,
        gcCount: 1,
      },
    },
  },
] as unknown as readonly RpcFrame[];

/** Every frame of the recorded call, with its direction and host wall-clock time. */
export const RECORDED_WARM_FRAMES = [
  {
    dir: "out",
    at: 1797619426820.0037,
    frame: {
      v: 1,
      t: "request",
      id: 23,
      method: "invoke",
      payload: {
        callback: "tool:lookup",
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: [
          {
            url: "http://10.213.9.1:45435/mcp",
            key: "key-38",
            diagnosticId: "load-isolated-28",
          },
          {
            orgId: "03fe552b-d30d-4e6b-8b4a-7f333bbf355c",
            accountId: "381f305a-c516-43a3-8256-73998ec99ff2",
            agentId: "isolation-load-agent",
            conversationId: "isolation-load",
            rootConversationId: "isolation-load",
            callId: "a793b76d-7236-42bf-abb7-8a6dbcbfb327",
            idempotencyKey: "9ce0ea90048e9e7e17671d5cc74d2a764c4688451a370b388417fb67fd85e921",
            role: "member",
          },
        ],
        configVersion: "e1d7f58b-4a14-4853-a19a-d3c33465e71c",
        diagnostics: true,
        dbLease: "LEASE_TOKEN_PLACEHOLDER_xxxxxxxxxxxxxxxxxxx",
      },
      timeoutMs: 59999,
    },
  },
  {
    dir: "in",
    at: 1797619426820.7446,
    frame: {
      v: 1,
      id: 108,
      t: "request",
      method: "broker.kv.get",
      payload: {
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: ["lookup:key-38"],
      },
      timeoutMs: 60000,
    },
  },
  {
    dir: "out",
    at: 1797619426821.1147,
    frame: {
      v: 1,
      t: "reply",
      id: 108,
      payload: "value-of-key-38",
    },
  },
  {
    dir: "in",
    at: 1797619426824.3582,
    frame: {
      v: 1,
      id: 109,
      t: "request",
      method: "broker.net.fetch",
      payload: {
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: [
          "http://10.213.9.1:45435/mcp",
          {
            method: "POST",
            headers: [
              ["accept", "application/json, text/event-stream"],
              ["content-type", "application/json"],
              ["mcp-protocol-version", "2025-06-18"],
              ["x-capybara-load-call", "load-isolated-28"],
            ],
            redirect: "follow",
            body: "eyJqc29ucnBjIjoiMi4wIiwiaWQiOjEsIm1ldGhvZCI6InRvb2xzL2NhbGwiLCJwYXJhbXMiOnsibmFtZSI6Imxvb2t1cCIsImFyZ3VtZW50cyI6eyJrZXkiOiJrZXktMzgifX19",
          },
        ],
      },
      timeoutMs: 60000,
    },
  },
  {
    dir: "out",
    at: 1797619426826.419,
    frame: {
      v: 1,
      t: "reply",
      id: 109,
      payload: {
        status: 200,
        statusText: "OK",
        headers: [
          ["connection", "keep-alive"],
          ["content-length", "88"],
          ["content-type", "application/json"],
          ["date", "Fri, 18 Dec 2026 18:43:46 GMT"],
          ["keep-alive", "timeout=5"],
        ],
        stream: "02b19803-8851-40af-94c6-c0d4710514c3",
      },
    },
  },
  {
    dir: "in",
    at: 1797619426827.0527,
    frame: {
      v: 1,
      id: 110,
      t: "request",
      method: "broker.net.read",
      payload: {
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: ["02b19803-8851-40af-94c6-c0d4710514c3"],
      },
      timeoutMs: 60000,
    },
  },
  {
    dir: "out",
    at: 1797619426827.253,
    frame: {
      v: 1,
      t: "reply",
      id: 110,
      payload: {
        metadata: {
          done: false,
        },
        bytes: {
          $bytes:
            "eyJyZXN1bHQiOnsiY29udGVudCI6W3sidHlwZSI6InRleHQiLCJ0ZXh0IjoidmFsdWUtb2Yta2V5LTM4In1dfSwianNvbnJwYyI6IjIuMCIsImlkIjoxfQ==",
        },
      },
    },
  },
  {
    dir: "in",
    at: 1797619426827.6587,
    frame: {
      v: 1,
      id: 111,
      t: "request",
      method: "broker.net.read",
      payload: {
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: ["02b19803-8851-40af-94c6-c0d4710514c3"],
      },
      timeoutMs: 60000,
    },
  },
  {
    dir: "out",
    at: 1797619426827.8638,
    frame: {
      v: 1,
      t: "reply",
      id: 111,
      payload: {
        done: true,
      },
    },
  },
  {
    dir: "in",
    at: 1797619426828.1228,
    frame: {
      v: 1,
      id: 112,
      t: "request",
      method: "broker.kv.set",
      payload: {
        invocation: "bdd4cb90-1bcc-4d9a-b223-dd88ef9d3c45",
        args: [
          "lookup:key-38",
          "value-of-key-38",
          {
            ttlSeconds: 60,
          },
        ],
      },
      timeoutMs: 60000,
    },
  },
  {
    dir: "out",
    at: 1797619426828.3713,
    frame: {
      v: 1,
      t: "reply",
      id: 112,
      payload: null,
    },
  },
  {
    dir: "in",
    at: 1797619426828.535,
    frame: {
      v: 1,
      id: 23,
      t: "reply",
      payload: {
        value: {
          content: [
            {
              type: "text",
              text: '{"startedAt":1797619426820.6228,"finishedAt":1797619426828.4585,"hits":2,"cached":true,"connectorTiming":{"kvMs":1.0476380000000063,"sqlMs":2.753301000000647,"upstreamMs":4.0170710000002146}}',
            },
          ],
        },
        childPause: {
          loopMaxMs: 0.1358409999993455,
          gcMs: 0.5278339982032776,
          gcCount: 1,
        },
      },
    },
  },
] as const;
