import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSandboxScopeDeniedError,
  outsideSandboxConsentOf,
  type SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promptsCommand } from "../src/commands/prompts.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import type { DialogResult } from "../src/consent/dialog.js";
import { DialogBudget } from "../src/consent/dialog-budget.js";
import {
  OUTSIDE_DIALOG_MARGIN_MS,
  OUTSIDE_QUEUED_MS,
  OutsideSandboxRefusedError,
  outsideSandboxGate,
} from "../src/consent/outside-sandbox.js";
import { PromptsQueue } from "../src/consent/prompts-queue.js";
import { createRuntimeBackend } from "./helpers/runtime-backend.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-outside-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A dialog the test answers when it likes. */
function heldDialog() {
  let answer!: (r: DialogResult) => void;
  const ask = vi.fn(
    () =>
      new Promise<DialogResult>((r) => {
        answer = r;
      }),
  );
  return { dialog: { ask }, answer: (r: DialogResult) => answer(r), ask };
}

describe("the outside-sandbox dialog is bounded by the call's admission deadline", () => {
  it("an Allow after the deadline turns the switch on and refuses the call, to be retried", async () => {
    let clock = 1_000;
    const consent = new ConsentStore(dir);
    const held = heldDialog();
    const gate = outsideSandboxGate({
      consent,
      dialog: () => held.dialog,
      budget: new DialogBudget(() => clock),
      now: () => clock,
    });
    const call = gate({ admitBeforeMs: 1_000_000 });
    await vi.waitFor(() => expect(held.ask).toHaveBeenCalled());
    // the clock is past the deadline when the owner answers
    clock = 1_000_000;
    held.answer({ answer: "allow" });
    const error = await call.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OutsideSandboxRefusedError);
    expect((error as Error).message).toBe(
      "consent_needed[allowed-late]: The owner allowed running outside the sandbox after the call's deadline; retry the call.",
    );
    expect(consent.readFile().outsideSandbox).toBe("on");
    // the retry runs without a dialog
    await expect(gate({ admitBeforeMs: 2_000_000 })).resolves.toBeUndefined();
    expect(held.ask).toHaveBeenCalledTimes(1);
  });

  it("no answer by the deadline refuses with timeout; the dialog stays open and its answer is kept", async () => {
    const consent = new ConsentStore(dir);
    const held = heldDialog();
    const gate = outsideSandboxGate({
      consent,
      dialog: () => held.dialog,
      budget: new DialogBudget(),
    });
    const admitBeforeMs = Date.now() + OUTSIDE_DIALOG_MARGIN_MS + 50;
    // a second call while the dialog is open waits for the same answer; both are settled
    // together, so neither rejection goes unhandled while the other is awaited
    const settled = await Promise.allSettled([gate({ admitBeforeMs }), gate({ admitBeforeMs })]);
    for (const outcome of settled) {
      expect(outcome.status).toBe("rejected");
      const error = outcome.status === "rejected" ? outcome.reason : undefined;
      expect((error as OutsideSandboxRefusedError).reason).toBe("timeout");
      expect((error as Error).message).toMatch(
        /^consent_needed\[timeout\]: .*before the call's deadline/,
      );
    }
    expect(held.ask).toHaveBeenCalledTimes(1);
    expect(consent.readFile().outsideSandbox).toBe("off");
    held.answer({ answer: "allow" });
    await vi.waitFor(() => expect(consent.readFile().outsideSandbox).toBe("on"));
  });

  it("a dialog nobody answered names its queued prompt, to answer over ssh", async () => {
    const consent = new ConsentStore(dir);
    const queue = new PromptsQueue(dir);
    const ask = vi.fn(
      async (): Promise<DialogResult> => ({
        answer: "timeout",
        prompt: queue.enqueue({ kind: "outside-sandbox" }),
      }),
    );
    const gate = outsideSandboxGate({
      consent,
      dialog: () => ({ ask }),
      budget: new DialogBudget(),
      queue,
    });
    const error = await gate({ admitBeforeMs: Date.now() + 60_000 }).catch((e: unknown) => e);
    const prompt = queue.list()[0]?.id as string;
    expect(prompt).toMatch(/^[0-9a-f]{8}$/);
    expect(error).toMatchObject({ reason: "timeout", prompt, code: "consent_needed" });
    expect((error as Error).message).toContain(`capybara-device prompts allow ${prompt}`);
    expect((error as Error).message).toContain(`consent_needed[timeout prompt=${prompt}]: `);
    // it crosses the wire as a scope denial (the protocol's `denied` kind), its reason readable
    expect(isSandboxScopeDeniedError(error)).toBe(true);
    expect(outsideSandboxConsentOf(error)).toEqual({ reason: "timeout", prompt });
    expect(consent.readFile().outsideSandbox).toBe("off");
  });

  it("while its prompt waits, a queued question refuses the next calls without a dialog", async () => {
    let clock = 1_000_000;
    const consent = new ConsentStore(dir);
    const queue = new PromptsQueue(dir);
    // the dialog was shown and nobody answered it: the question is queued
    const ask = vi.fn(
      async (): Promise<DialogResult> => ({
        answer: "timeout",
        prompt: queue.enqueue({ kind: "outside-sandbox" }),
      }),
    );
    const gate = outsideSandboxGate({
      consent,
      dialog: () => ({ ask }),
      budget: new DialogBudget(() => clock),
      queue,
      now: () => clock,
    });
    const call = () => gate({ admitBeforeMs: clock + 60_000 }).catch((e: unknown) => e);
    const first = (await call()) as OutsideSandboxRefusedError;
    const prompt = queue.list()[0]?.id;
    expect(first).toMatchObject({ reason: "timeout", prompt });
    // the next call names the same prompt, and shows no dialog
    clock += OUTSIDE_QUEUED_MS - 1;
    expect(await call()).toMatchObject({ reason: "timeout", prompt });
    expect(ask).toHaveBeenCalledTimes(1);
    // past the window it asks afresh (the same question keeps its prompt)
    clock += 1;
    expect(await call()).toMatchObject({ reason: "timeout", prompt });
    expect(ask).toHaveBeenCalledTimes(2);
    // answered with prompts deny: the next call asks afresh at once
    queue.take(prompt as string);
    expect(await call()).toMatchObject({ reason: "timeout" });
    expect(ask).toHaveBeenCalledTimes(3);
    // answered with prompts allow: the switch is on, the call runs
    const again = queue.list()[0]?.id as string;
    expect(
      await promptsCommand(
        { command: "prompts", action: "allow", id: again },
        { stateDir: dir, out: () => {}, err: () => {}, lang: "en", ask: async () => "y" },
      ),
    ).toBe(0);
    expect(consent.readFile().outsideSandbox).toBe("on");
    await expect(gate({ admitBeforeMs: clock + 60_000 })).resolves.toBeUndefined();
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("a deadline already past asks nothing", async () => {
    const ask = vi.fn();
    const gate = outsideSandboxGate({
      consent: new ConsentStore(dir),
      dialog: () => ({ ask }),
      budget: new DialogBudget(),
      now: () => 10_000,
    });
    await expect(gate({ admitBeforeMs: 10_000 + OUTSIDE_DIALOG_MARGIN_MS })).rejects.toThrow(
      /^consent_needed\[/,
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it("an aborted call stops waiting; the dialog stays open and its answer is kept", async () => {
    const consent = new ConsentStore(dir);
    const held = heldDialog();
    const gate = outsideSandboxGate({
      consent,
      dialog: () => held.dialog,
      budget: new DialogBudget(),
    });
    const abort = new AbortController();
    const call = gate({ admitBeforeMs: Date.now() + 600_000 }, abort.signal);
    await vi.waitFor(() => expect(held.ask).toHaveBeenCalled());
    abort.abort(new Error("call aborted"));
    await expect(call).rejects.toThrow("call aborted");
    // an already aborted call asks nothing
    await expect(gate({ admitBeforeMs: Date.now() + 600_000 }, abort.signal)).rejects.toThrow(
      "call aborted",
    );
    expect(held.ask).toHaveBeenCalledTimes(1);
    held.answer({ answer: "allow" });
    await vi.waitFor(() => expect(consent.readFile().outsideSandbox).toBe("on"));
  });
});

describe("the runtime backend", () => {
  it("an outside-sandbox call never reaches the worker without the consent gate", async () => {
    const startWorker = vi.fn();
    const backend = createRuntimeBackend({
      fixed: { denyRead: [], protectedWrite: [], home: dir, stateDir: dir },
      stateDir: dir,
      outsideSandbox: async () => {
        throw new OutsideSandboxRefusedError("never");
      },
      startWorker,
    });
    await expect(
      backend.exec(
        {
          scope: { operationId: "o", deviceId: "d", admitBeforeMs: 1 } as SandboxOperationScope,
          args: { command: "true", timeoutMs: 1000, maxOutputBytes: 10 },
        },
        { writeRoots: [], privateHosts: [], publicNetwork: "open", outsideSandbox: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^outside_sandbox_refused\[never\]: /);
    expect(startWorker).not.toHaveBeenCalled();
  });
});
