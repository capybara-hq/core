import { generateKeyPairSync, verify } from "node:crypto";
import { getEventListeners } from "node:events";
import {
  PUSH_TOKEN_PLACEHOLDER as marker,
  type PushDeliveryEndpoint,
  PUSH_PROJECT_PLACEHOLDER as projectMarker,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { PushBroker, PushDeliveryBinding } from "../../src/extensions/isolated/push-broker.js";
import { NetDeniedError } from "../../src/net/public-address.js";

const endpoint: PushDeliveryEndpoint = {
  id: "delivery",
  origin: "https://push.example.com",
  method: "POST",
  path: `/device/${marker}`,
  token: { kind: "path-segment" },
  credential: { scheme: "bearer", field: "credential" },
  purpose: { en: "Send to the device", zh: "投递到设备" },
};

const template = {
  endpointId: endpoint.id,
  origin: endpoint.origin,
  path: endpoint.path,
  method: endpoint.method,
  headers: [["content-type", "application/json"]],
  body: { title: "Notice" },
};

function deliveryInvocation(binding: PushDeliveryBinding) {
  const codec = new CodecInvocation(
    {
      invocation: "invocation",
      revision: "revision",
      mode: "deployment",
      orgId: undefined,
      role: "worker",
    },
    { maxTimeoutMs: 1000, maxReferences: 1, parentDeadline: performance.now() + 1000 },
  );
  codec.bindLane({ ...codec.scope, lane: "lane" });
  const requester = codec.laneScope();
  const handle = codec.issueHandle(binding);
  return { codec, requester, handle };
}

function fixture() {
  const retired = new AbortController();
  const lease = new AbortController();
  const open = vi.fn(() => "device/token");
  const authorize = vi.fn(async () => ({ signal: lease.signal, generation: 1 }));
  const rewritten = vi.fn();
  const fetch = vi.fn(
    (_url: string, _init: RequestInit) =>
      new Response("device%2Ftoken secret-value", {
        headers: {
          "set-cookie": "device/token",
          "x-result": "secret-value",
          "x-vendor-debug": "arbitrary",
          "retry-after": "30",
          "apns-id": "request-1",
          "apns-unique-id": "request-2",
          "x-rate-limit-reset": "40",
        },
      }),
  );
  const binding = new PushDeliveryBinding(open);
  const { codec, requester, handle } = deliveryInvocation(binding);
  const broker = new PushBroker({
    revision: "revision",
    schema: z.object({ credential: z.string().meta({ secret: true, platformOnly: true }) }),
    endpoints: [endpoint],
    config: () => ({ credential: "secret-value" }),
    retired: retired.signal,
    authorize,
    network: async () => true,
    fetch: async (url, init, consume) => consume(fetch(url, init)),
    rewritten,
  });
  return {
    broker,
    codec,
    requester,
    handle,
    fetch,
    open,
    authorize,
    rewritten,
    retired,
    lease,
    binding,
  };
}

it("validates the complete template before reading credentials or the registration", async () => {
  const f = fixture();
  try {
    for (const change of [
      { origin: "https://elsewhere.example.com" },
      { headers: [["Forwarded", "host=other.example.com"]] },
      { body: { misplaced: marker } },
      { path: `/device/other/${marker}` },
    ]) {
      await expect(
        f.broker.deliver(
          f.codec,
          f.requester,
          f.handle,
          { ...template, ...change },
          f.codec.signal,
        ),
      ).rejects.toThrow("refused");
    }
    expect(f.open).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});

it("uses the handle once, encodes the segment, and returns a sanitized response", async () => {
  const f = fixture();
  try {
    await expect(
      f.broker.deliver(f.codec, f.requester, f.handle, template, f.codec.signal),
    ).resolves.toEqual({
      status: 200,
      headers: [
        ["apns-id", "request-1"],
        ["apns-unique-id", "request-2"],
        ["content-type", "text/plain;charset=UTF-8"],
        ["retry-after", "30"],
        ["x-rate-limit-reset", "40"],
      ],
      body: "[REDACTED] [REDACTED]",
    });
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://push.example.com/device/device%2Ftoken",
      expect.objectContaining({ headers: expect.any(Headers), method: "POST" }),
    );
    expect(new Headers(f.fetch.mock.calls[0]?.[1].headers).get("authorization")).toBe(
      "Bearer secret-value",
    );
    expect(f.rewritten).toHaveBeenCalled();
    await expect(
      f.broker.deliver(f.codec, f.requester, f.handle, template, f.codec.signal),
    ).rejects.toThrow("refused");
    expect(f.fetch).toHaveBeenCalledOnce();
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});

it("follows the grant and the revision only until the codec ends (plan 2.7a-4)", async () => {
  const f = fixture();
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  try {
    const before = [listeners(f.retired.signal), listeners(f.lease.signal)];
    const confirmed = new Promise<void>((resolve, reject) => {
      f.fetch.mockImplementationOnce((_url: string, init: RequestInit) => {
        // a grant revoked mid-delivery reaches the request at once
        f.lease.abort(new Error("grant revoked"));
        if (init.signal?.aborted) resolve();
        else reject(new Error("the request did not follow the grant"));
        return new Response("ok");
      });
    });
    await f.broker
      .deliver(f.codec, f.requester, f.handle, template, f.codec.signal)
      .catch(() => {});
    await confirmed;
    f.codec.close();
    expect([listeners(f.retired.signal), listeners(f.lease.signal)]).toEqual(before);
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});

it("rejects a registration handle from a different lane in the same invocation", async () => {
  const f = fixture();
  try {
    await expect(
      f.broker.deliver(
        f.codec,
        { ...f.requester, lane: "sibling" },
        f.handle,
        template,
        f.codec.signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(f.open).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    await expect(
      f.broker.deliver(f.codec, f.requester, f.handle, template, f.codec.signal),
    ).resolves.toBeDefined();
    f.lease.abort();
    await expect(f.binding.confirmResponse?.()).rejects.toBeDefined();
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});

it("refuses deployment fields that do not keep the credential platform-only", () => {
  const life = new AbortController();
  expect(
    () =>
      new PushBroker({
        revision: "revision",
        schema: z.object({ credential: z.string().meta({ secret: true }) }),
        endpoints: [endpoint],
        config: vi.fn(),
        retired: life.signal,
        authorize: vi.fn(),
        network: vi.fn(),
        fetch: vi.fn(),
        rewritten: vi.fn(),
      }),
  ).toThrow("refused");
});

it("sends Basic and replaces a JSON array slot without exposing a fragmented echo", async () => {
  const jpush: PushDeliveryEndpoint = {
    ...endpoint,
    path: "/push",
    token: { kind: "body-field", pointer: "/audience/registration_id/0" },
    credential: { scheme: "basic", userField: "app", passwordField: "credential" },
  };
  const life = new AbortController();
  const open = new PushDeliveryBinding(() => "abc");
  const invocation = deliveryInvocation(open);
  const broker = new PushBroker({
    revision: "revision",
    schema: z.object({
      app: z.string().meta({ platformOnly: true }),
      credential: z.string().meta({ secret: true, platformOnly: true }),
    }),
    endpoints: [jpush],
    config: () => ({ app: "fixture-app", credential: "fixture-password" }),
    retired: life.signal,
    authorize: async () => ({ generation: 1, signal: life.signal }),
    network: async () => true,
    fetch: async (url, init, consume) => {
      expect(url).toBe("https://push.example.com/push");
      expect(new Headers(init.headers).get("authorization")).toBe(
        `Basic ${Buffer.from("fixture-app:fixture-password").toString("base64")}`,
      );
      expect(JSON.parse(String(init.body))).toEqual({
        audience: { registration_id: ["abc"] },
      });
      return consume(
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of [
                '{"error":"ab',
                "c fixture-pass",
                'word","escaped":"a\\u0062c"}',
              ]) {
                controller.enqueue(Buffer.from(chunk));
              }
              controller.close();
            },
          }),
        ),
      );
    },
    rewritten: vi.fn(),
  });
  try {
    await expect(
      broker.deliver(
        invocation.codec,
        invocation.requester,
        invocation.handle,
        {
          ...template,
          path: jpush.path,
          body: { audience: { registration_id: [marker] } },
        },
        invocation.codec.signal,
      ),
    ).resolves.toMatchObject({
      body: '{"error":"[REDACTED] [REDACTED]","escaped":"[REDACTED]"}',
    });
  } finally {
    life.abort();
    invocation.codec.close();
  }
});

function tokenParts(jwt: string) {
  const [header, payload, signature] = jwt.split(".");
  if (!header || !payload || !signature) throw new Error("Expected a JWT");
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")),
    claims: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    data: Buffer.from(`${header}.${payload}`),
    signature: Buffer.from(signature, "base64url"),
  };
}

it("signs APNs JWTs in the kernel and caps reuse at 40 minutes", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const life = new AbortController();
  let now = 0;
  let team = "TEAM000001";
  const tokens: string[] = [];
  const broker = new PushBroker({
    revision: "revision",
    schema: z.object({
      privateKey: z.string().meta({ secret: true, platformOnly: true }),
      team: z.string().meta({ platformOnly: true }),
      keyId: z.string().meta({ platformOnly: true }),
    }),
    endpoints: [
      {
        ...endpoint,
        credential: {
          scheme: "apns-provider-token",
          privateKeyField: "privateKey",
          teamIdField: "team",
          keyIdField: "keyId",
        },
      },
    ],
    config: () => ({ team, keyId: "KEY0000001", privateKey: privatePem.replaceAll("\n", "\\n") }),
    retired: life.signal,
    authorize: async () => ({ signal: life.signal, generation: 1 }),
    network: async () => true,
    fetch: async (_url, init, consume) => {
      const tok = new Headers(init.headers).get("authorization")?.split(" ")[1];
      if (!tok) throw new Error("Expected a signed provider token");
      tokens.push(tok);
      return consume(new Response(tok));
    },
    rewritten: vi.fn(),
    clock: () => now,
    wallClock: () => 1_800_000_000_000 + now,
  });
  const deliver = async () => {
    const call = deliveryInvocation(new PushDeliveryBinding(() => "device"));
    try {
      return await broker.deliver(
        call.codec,
        call.requester,
        call.handle,
        template,
        call.codec.signal,
      );
    } finally {
      call.codec.close();
    }
  };
  try {
    await expect(deliver()).resolves.toMatchObject({ body: "[REDACTED]" });
    now = 39 * 60_000;
    await deliver();
    expect(tokens[1]).toBe(tokens[0]);
    now = 40 * 60_000;
    await deliver();
    expect(tokens[2]).not.toBe(tokens[0]);
    team = "TEAM000002";
    broker.configChanged();
    await deliver();
    const signed = tokenParts(tokens.at(-1) ?? "");
    expect(signed.header).toMatchObject({ alg: "ES256", kid: "KEY0000001" });
    expect(signed.claims).toEqual({ iss: team, iat: 1_800_002_400 });
    expect(
      verify(
        "sha256",
        signed.data,
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        signed.signature,
      ),
    ).toBe(true);
  } finally {
    life.abort();
  }
});

it("single-flights Google's exchange, pins the project and exchange URL, and discards revoked results", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const life = new AbortController();
  let current = new AbortController();
  let generation = 1;
  const exchangeUrl = "https://oauth.example.com/token";
  const scope = "https://provider.example.com/messaging";
  const project = "example.com:fixture-project";
  const json = JSON.stringify({
    type: "service_account",
    project_id: project,
    client_email: "push@example.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://unreviewed.example.com/token",
  });
  const fcm: PushDeliveryEndpoint = {
    ...endpoint,
    path: `/v1/projects/${projectMarker}/messages:send`,
    token: { kind: "body-field", pointer: "/message/token" },
    credential: {
      scheme: "google-service-account",
      accountField: "account",
      exchange: { origin: new URL(exchangeUrl).origin, path: "/token", scope },
    },
  };
  const sendTemplate = { ...template, path: fcm.path, body: { message: { token: marker } } };
  let returned: () => void = () => {};
  let started: () => void = () => {};
  const exchanges: string[] = [];
  const deliveries: string[] = [];
  const resetConnections = vi.fn();
  const broker = new PushBroker({
    revision: "revision",
    schema: z.object({ account: z.string().meta({ secret: true, platformOnly: true }) }),
    endpoints: [fcm],
    config: () => ({ account: json }),
    retired: life.signal,
    authorize: async () => ({ signal: current.signal, generation }),
    network: async () => true,
    fetch: async (url, init, consume) => {
      if (url === exchangeUrl) {
        const assertion = new URLSearchParams(String(init.body)).get("assertion") ?? "";
        exchanges.push(assertion);
        const pause = new Promise<void>((resolve) => {
          returned = resolve;
        });
        started();
        await pause;
        return consume(
          Response.json({
            access_token: "fixture-google-token",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
      }
      expect(url).toBe(
        `https://push.example.com/v1/projects/${encodeURIComponent(project)}/messages:send`,
      );
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-google-token");
      deliveries.push(String(init.body));
      return consume(new Response("ok"));
    },
    rewritten: vi.fn(),
    resetConnections,
  });
  const deliver = async () => {
    const call = deliveryInvocation(new PushDeliveryBinding(() => "fixture-device"));
    try {
      return await broker.deliver(
        call.codec,
        call.requester,
        call.handle,
        sendTemplate,
        call.codec.signal,
      );
    } finally {
      call.codec.close();
    }
  };
  try {
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = deliver();
    const second = deliver();
    await firstStarted;
    expect(exchanges).toHaveLength(1);
    current.abort();
    const revoked = Promise.allSettled([first, second]);
    returned();
    expect((await revoked).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(resetConnections).toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);

    generation++;
    current = new AbortController();
    const nextStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const next = deliver();
    const sibling = deliver();
    await nextStarted;
    returned();
    await Promise.all([next, sibling]);
    expect(exchanges).toHaveLength(2);
    expect(deliveries).toEqual(
      Array.from({ length: 2 }, () => '{"message":{"token":"fixture-device"}}'),
    );
    const signed = tokenParts(exchanges[1] ?? "");
    expect(signed.header).toMatchObject({ alg: "RS256" });
    expect(signed.claims).toMatchObject({ aud: exchangeUrl, scope, iss: "push@example.com" });
    expect(verify("sha256", signed.data, publicKey, signed.signature)).toBe(true);
  } finally {
    returned();
    life.abort();
  }
});

/** A broker on Google's exchange whose exchanges and delivery statuses a test drives. */
function googleBroker() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const life = new AbortController();
  const exchangeUrl = "https://oauth.example.com/token";
  const fcm: PushDeliveryEndpoint = {
    ...endpoint,
    path: `/v1/projects/${projectMarker}/messages:send`,
    token: { kind: "body-field", pointer: "/message/token" },
    credential: {
      scheme: "google-service-account",
      accountField: "account",
      exchange: { origin: new URL(exchangeUrl).origin, path: "/token", scope: "https://x/scope" },
    },
  };
  const json = JSON.stringify({
    type: "service_account",
    project_id: "fixture-project",
    client_email: "push@example.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  const state = {
    now: 0,
    exchanges: 0,
    /** The next delivery responses' statuses (200 when empty). */
    statuses: [] as number[],
    /** Set to hold the next exchange until released. */
    hold: undefined as undefined | { started: () => void; release: Promise<void> },
  };
  const broker = new PushBroker({
    revision: "revision",
    schema: z.object({ account: z.string().meta({ secret: true, platformOnly: true }) }),
    endpoints: [fcm],
    config: () => ({ account: json }),
    retired: life.signal,
    authorize: async () => ({ signal: life.signal, generation: 1 }),
    network: async () => true,
    fetch: async (url, _init, consume) => {
      if (url === exchangeUrl) {
        state.exchanges++;
        const hold = state.hold;
        state.hold = undefined;
        if (hold) {
          hold.started();
          await hold.release;
        }
        // the same access token each time: a late result is the rejected token itself
        return consume(
          Response.json({
            access_token: "fixture-google-token",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
      }
      return consume(new Response("", { status: state.statuses.shift() ?? 200 }));
    },
    rewritten: vi.fn(),
    clock: () => state.now,
  });
  const sendTemplate = { ...template, path: fcm.path, body: { message: { token: marker } } };
  const deliver = async (binding = new PushDeliveryBinding(() => "fixture-device")) => {
    const call = deliveryInvocation(binding);
    try {
      return await broker.deliver(
        call.codec,
        call.requester,
        call.handle,
        sendTemplate,
        call.codec.signal,
      );
    } finally {
      call.codec.close();
    }
  };
  return { state, deliver, life };
}

it.each([401, 403])(
  "drops the derived token after a %s response, so the next delivery exchanges again",
  async (status) => {
    const { state, deliver, life } = googleBroker();
    try {
      await deliver();
      await deliver();
      expect(state.exchanges).toBe(1);
      state.statuses.push(status);
      await expect(deliver()).resolves.toMatchObject({ status });
      expect(state.exchanges).toBe(1);
      await deliver();
      expect(state.exchanges).toBe(2);
    } finally {
      life.abort();
    }
  },
);

it("drops the derived token a delivery used when its provider classifies the response as auth", async () => {
  const { state, deliver, life } = googleBroker();
  try {
    const binding = new PushDeliveryBinding(() => "fixture-device");
    await deliver(binding);
    await deliver();
    expect(state.exchanges).toBe(1);
    // the provider read the 200 response as an expired credential (e.g. a vendor error body)
    binding.credentialRejected?.();
    await deliver();
    expect(state.exchanges).toBe(2);
  } finally {
    life.abort();
  }
});

it("keeps a newer token when an earlier delivery's rejection arrives late", async () => {
  const { state, deliver, life } = googleBroker();
  try {
    const earlier = new PushDeliveryBinding(() => "fixture-device");
    await deliver(earlier);
    state.statuses.push(401);
    await deliver();
    await deliver();
    expect(state.exchanges).toBe(2);
    // a report about the first token: the second one was not refused
    earlier.credentialRejected?.();
    await deliver();
    expect(state.exchanges).toBe(2);
  } finally {
    life.abort();
  }
});

it("keeps an exchange in flight when a rejection lands from refilling the cache", async () => {
  const { state, deliver, life } = googleBroker();
  try {
    const earlier = new PushDeliveryBinding(() => "fixture-device");
    await deliver(earlier);
    expect(state.exchanges).toBe(1);
    // the cached token expires; the next delivery starts an exchange and waits on it
    state.now = 2 * 60 * 60_000;
    let release = () => {};
    let started = () => {};
    const exchangeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    state.hold = {
      started,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    const late = deliver();
    await exchangeStarted;
    // the earlier delivery's provider reports the credential rejected while the exchange runs
    earlier.credentialRejected?.();
    release();
    await late;
    expect(state.exchanges).toBe(2);
    // the late result (the same token bytes) did not go back into the cache
    await deliver();
    expect(state.exchanges).toBe(3);
  } finally {
    life.abort();
  }
});

it("enforces the header budget after the broker adds authorization", async () => {
  const f = fixture();
  const overhead = Buffer.byteLength(JSON.stringify([...template.headers, ["x-padding", ""]]));
  const headers = [...template.headers, ["x-padding", "a".repeat(8 * 1024 - overhead - 8)]];
  try {
    await expect(
      f.broker.deliver(f.codec, f.requester, f.handle, { ...template, headers }, f.codec.signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.fetch).not.toHaveBeenCalled();
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});

it("records CONNECT incompatibility in host-only state and returns a generic RPC refusal", async () => {
  const f = fixture();
  f.fetch.mockImplementation(() => {
    throw new NetDeniedError("egress.proxy_unsupported", "push.example.com", "Unsupported CONNECT");
  });
  try {
    await expect(
      f.broker.deliver(f.codec, f.requester, f.handle, template, f.codec.signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(f.binding.proxyUnsupported).toBe(true);
    expect(f.binding.confirmResponse).toBeUndefined();
  } finally {
    f.codec.close();
    f.retired.abort();
  }
});
