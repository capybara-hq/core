import { describe, expect, it } from "vitest";
import type { EventPayload } from "../../src/conversations/events.js";
import {
  detectLoop,
  fingerprintStep,
  type LoopFingerprint,
} from "../../src/runtime/loop-detection.js";

const thresholds = {
  sameToolThreshold: 5,
  alternatingCycles: 4,
  repeatedTextThreshold: 4,
  repeatedErrorThreshold: 4,
};

const call = (id: string, input: unknown) => ({
  type: "tool_call" as const,
  id,
  name: "lookup",
  input,
});
const result = (callId: string, content: string, isError = false) => ({
  step: 1,
  callId,
  toolKey: "lookup",
  content,
  isError,
});
const batch: EventPayload<"assistant_message"> = {
  step: 1,
  stopReason: "tool_use",
  content: [call("a", 1), call("b", 2)],
};
const outputs = [result("b", "second"), result("a", "first")];

function step(
  input: unknown,
  content = "ok",
  text = "",
  isError = false,
  id = "a",
): LoopFingerprint {
  const value = fingerprintStep(
    {
      step: 1,
      stopReason: "tool_use",
      content: [{ type: "text", text }, call(id, input)],
    },
    [result(id, content, isError)],
  );
  if (!value) throw new Error("Expected a complete step");
  return value;
}

describe("loop fingerprints", () => {
  it("ignores transport ids and nested key order while preserving array order and types", () => {
    const a = step({ foo: [{ a: 1, b: 2 }, 3] });
    expect(a).toEqual(step({ foo: [{ b: 2, a: 1 }, 3] }, "ok", "", false, "b"));
    expect(a).not.toEqual(step({ foo: [3, { a: 1, b: 2 }] }));
    expect(a).not.toEqual(step({ foo: [{ a: "1", b: 2 }, 3] }));
  });

  it("keeps only bounded digests", () => {
    const secret = "private".repeat(10000);
    const fp = step(secret, secret, secret, true);
    expect(JSON.stringify(fp)).not.toContain("private");
    expect(JSON.stringify(fp).length).toBeLessThan(400);
  });

  it("pairs results by id and counts the ordered batch once", () => {
    const fp = fingerprintStep(batch, outputs);
    if (!fp) throw new Error("Expected batch");
    expect(fp).toEqual(fingerprintStep(batch, [...outputs].reverse()));
    expect(fp).not.toEqual(
      fingerprintStep({ ...batch, content: [...batch.content].reverse() }, outputs),
    );
    expect(detectLoop([fp, fp, fp], thresholds)).toBeNull();
  });

  it("rejects incomplete, duplicate, wrong-step and terminal evidence", () => {
    expect(fingerprintStep(batch, [])).toBeNull();
    expect(fingerprintStep(batch, [result("a", "a"), result("a", "a")])).toBeNull();
    expect(fingerprintStep({ ...batch, step: 2 }, outputs)).toBeNull();
    expect(fingerprintStep({ ...batch, stopReason: "aborted" }, outputs)).toBeNull();
  });

  it("detects text-only and empty tool_use replies without inventing tool calls", () => {
    const reply = (text: string) => {
      const fp = fingerprintStep(
        { ...batch, content: text ? [{ type: "text", text }] : [] },
        [],
      );
      if (!fp) throw new Error("Expected a reply");
      return fp;
    };
    for (const text of ["", "waiting"]) {
      const fp = reply(text);
      expect(detectLoop([fp, fp, fp], thresholds)).toBeNull();
      expect(detectLoop([fp, fp, fp, fp], thresholds)).toBe("repeated_text");
    }
    expect(detectLoop(["1", "2", "3", "4", "5"].map(reply), thresholds)).toBeNull();
    const pair = [reply("waiting"), step(1)];
    expect(detectLoop([...pair, ...pair, ...pair, ...pair], thresholds)).toBeNull();
  });

  it("compares stable output and media evidence, falling back to preview and metadata", () => {
    function stored(id: string, preview: string, size: number, hashes?: [string, string]) {
      const outputId = `output-${id}`;
      const attachmentId = `attachment-${id}`;
      const content = `${preview} ${outputId} {"$output":"${outputId}"} ${attachmentId}`;
      return fingerprintStep(
        { ...batch, content: [call("a", 1)] },
        [
          {
            ...result("a", content),
            outputId,
            media: [{ attachmentId, name: "plot.png", mediaType: "image/png", size }],
          },
        ],
        hashes
          ? new Map([
              [outputId, hashes[0]],
              [attachmentId, hashes[1]],
            ])
          : undefined,
      );
    }
    const a = stored("a", "preview", 100);
    expect(a).toEqual(stored("b", "preview", 100));
    expect(a).not.toEqual(stored("b", "changed", 100));
    expect(a).not.toEqual(stored("b", "preview", 101));
    const b = stored("a", "preview", 100, ["data", "plot"]);
    expect(b).toEqual(stored("b", "preview", 100, ["data", "plot"]));
    expect(b).not.toEqual(stored("b", "preview", 100, ["new", "plot"]));
    expect(b).not.toEqual(stored("b", "preview", 100, ["data", "new"]));
  });
});

describe("loop suffixes", () => {
  const a = step("a", "one");
  const b = step("b", "two");
  it("applies the configured threshold to the consecutive tail only", () => {
    expect(detectLoop([a, a, a, a], thresholds)).toBeNull();
    expect(detectLoop([b, a, a, a, a, a], thresholds)).toBe("same_tool");
    expect(detectLoop([a, a, a, a, a, b], thresholds)).toBeNull();
    expect(detectLoop([b, b], { ...thresholds, sameToolThreshold: 2 })).toBe("same_tool");
  });

  it("requires complete distinct cycles and stable results in each position", () => {
    expect(detectLoop([a, b, a, b, a, b, a], thresholds)).toBeNull();
    expect(detectLoop([b, a, b, a, b, a, b, a, b], thresholds)).toBe("alternating");
    expect(detectLoop([a, b, a, b, a, b, a, step("b", "new")], thresholds)).toBeNull();
    expect(detectLoop([a, a, a, a], { ...thresholds, alternatingCycles: 2 })).toBeNull();
  });

  it("matches trimmed nonempty text independently of changing failures", () => {
    const history = [1, 2, 3, 4].map((i) => step(i, String(i), i === 1 ? " try " : "try", true));
    expect(detectLoop(history.slice(1), thresholds)).toBeNull();
    expect(detectLoop(history, thresholds)).toBe("repeated_text");
    expect(
      detectLoop(
        [1, 2, 3, 4].map((i) => step(i, String(i), "  ", true)),
        thresholds,
      ),
    ).toBeNull();
  });

  it("recognizes the same error for different arguments", () => {
    const history = [1, 2, 3, 4].map((i) => step(i, "failed", "", true));
    expect(detectLoop(history.slice(1), thresholds)).toBeNull();
    expect(detectLoop(history, thresholds)).toBe("repeated_error");
  });

  it("credits progress by a successful sibling in a batch with a recurring error", () => {
    const history = [1, 2, 3, 4, 5].map((i) => {
      const fp = fingerprintStep(batch, [result("a", "failed", true), result("b", String(i))]);
      if (!fp) throw new Error("Expected complete batch");
      return fp;
    });
    expect(detectLoop(history, thresholds)).toBeNull();
  });

  it("allows polling and successful work with boilerplate", () => {
    expect(
      detectLoop(
        [1, 2, 3, 4, 5].map((i) => step("status", String(i), "working")),
        thresholds,
      ),
    ).toBeNull();
    expect(
      detectLoop(
        [1, 2, 3, 4, 5].map((i) => step(i, "ok", "working")),
        thresholds,
      ),
    ).toBeNull();
  });
});
