import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { currentBootId } from "../../src/boot-id.js";
import { digest } from "../../src/exec/operation-types.js";
import { writePrivate } from "../../src/state.js";

export const proof = () => ({
  fence: randomUUID(),
  evidence: { bootId: currentBootId() ?? "", operationIds: ["original"] },
});
// The previous writer committed the exact JSON bytes of both generations and
// emitted PID, token and launch time even on Linux.
export function legacyJournal(
  dir: string,
  identity: unknown = { pid: 2147483000, token: randomUUID(), launchedAtMs: 10005 },
  second?: unknown,
) {
  const file = join(dir, "operation-journal-" + digest("d") + ".json");
  const ref = { instanceId: "d", instanceGeneration: "g", operationId: "original" };
  const entry = {
    ref,
    hash: digest("operation"),
    admitBeforeMs: 11000,
    retainUntilMs: 22000,
    revoked: false,
  };
  const entries = (state: string) => [
    { ...entry, state, identity },
    ...(second
      ? [
          {
            ...entry,
            ref: { ...ref, operationId: "second" },
            hash: digest("second"),
            state,
            identity: second,
          },
        ]
      : []),
  ];
  const tx = {
    id: randomUUID(),
    deviceId: "d",
    generation: "g",
    revision: 1,
    at: 10000,
    predecessor: digest(JSON.stringify({ version: 1, entries: [] })),
  };
  const floor = JSON.stringify({
    version: 1,
    transaction: tx,
    entries: entries("running"),
  });
  const transaction = { ...tx, id: randomUUID(), revision: 2, predecessor: digest(floor) };
  const text = JSON.stringify({
    version: 1,
    transaction,
    entries: entries("completed"),
  });
  writePrivate(file + ".rollback", floor);
  writePrivate(file, text);
  writePrivate(
    file + ".decision",
    JSON.stringify({
      version: 1,
      transaction,
      candidate: digest(text),
      predecessor: digest(floor),
      outputs: [],
    }),
  );
  return file;
}
