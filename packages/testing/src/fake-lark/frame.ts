import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import protobuf from "protobufjs";

// Built-in frame schema matching `@larksuiteoapi/node-sdk` (`pbbp2.Frame` / `pbbp2.Header`).
const root = protobuf.Root.fromJSON({
  nested: {
    pbbp2: {
      nested: {
        Header: {
          fields: {
            key: { rule: "required", type: "string", id: 1 },
            value: { rule: "required", type: "string", id: 2 },
          },
        },
        Frame: {
          fields: {
            SeqID: { rule: "required", type: "uint64", id: 1 },
            LogID: { rule: "required", type: "uint64", id: 2 },
            service: { rule: "required", type: "int32", id: 3 },
            method: { rule: "required", type: "int32", id: 4 },
            headers: { rule: "repeated", type: "Header", id: 5 },
            payloadEncoding: { type: "string", id: 6 },
            payloadType: { type: "string", id: 7 },
            payload: { type: "bytes", id: 8 },
            LogIDNew: { type: "string", id: 9 },
          },
        },
      },
    },
  },
});

const Frame = root.lookupType("pbbp2.Frame");

export interface FrameData {
  SeqID: number;
  LogID: number;
  service: number;
  method: number;
  headers: { key: string; value: string }[];
  payload?: Uint8Array;
}

export function encodeFrame(f: FrameData): Buffer {
  return Buffer.from(Frame.encode(Frame.fromObject(f)).finish());
}

export function decodeFrame(b: Uint8Array): FrameData {
  return Frame.toObject(Frame.decode(b), { longs: Number, bytes: Buffer }) as FrameData;
}

export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

export function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function hex(n: number): string {
  return randomBytes(n).toString("hex");
}

/** Collects all elements in a card, expanding `column_set`, `column`, and `form` containers. */
export function walkCard(card: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (els: unknown) => {
    if (!Array.isArray(els)) return;
    for (const e of els) {
      const o = obj(e);
      if (!o) continue;
      out.push(o);
      visit(o.columns);
      visit(o.elements);
    }
  };
  visit(obj(obj(card)?.body)?.elements);
  return out;
}

export function replyJson(
  res: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function failJson(res: ServerResponse, code: number, msg = "error", status = 400): void {
  replyJson(res, { code, msg, data: {} }, status);
}
