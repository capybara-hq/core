// Build packages/kernel with tsc -b in the pinned reader worktree from docs/deploy/upgrade.md.
// Then run this generator with tsx from the release checkout, passing that worktree's path.
import { deepEqual, ok } from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  HISTORY_EVENT_TYPES,
  HISTORY_READER_COMMIT,
  loadHistoryReader,
  reasonsFor,
} from "../../../scripts/export-0210-history.js";
import type { reconstructRequest } from "../../../src/evals/reconstruct.js";
import type { CaseSnapshot } from "../../../src/evals/snapshot.js";
import { selectionFixtures } from "./0210-selection.js";

const [worktree] = process.argv.slice(2);
ok(worktree, "Pass the pinned reader worktree with its dependencies installed");
const reader = await loadHistoryReader(worktree);
const { reconstructRequest: reconstruct } = (await import(
  pathToFileURL(resolve(worktree, "packages/kernel/dist/evals/reconstruct.js")).href
)) as { reconstructRequest: typeof reconstructRequest };

const file = new URL("./0210-history.json", import.meta.url);
const { model, snapshot } = JSON.parse(await readFile(file, "utf8")) as {
  model: Parameters<typeof reconstruct>[2]["model"];
  snapshot: CaseSnapshot;
};
const baseline = snapshot.events.flatMap(({ type, seq }) => {
  if (type !== "model_call") return [];
  const { request, drift, meta } = reconstruct(snapshot, seq, { model });
  deepEqual(drift, []);
  ok(request.tools.length === 2);
  return [
    {
      seq,
      bytes: JSON.stringify({
        system: request.system,
        messages: request.messages,
        tools: request.tools,
      }),
      context: meta.permissionContext,
    },
  ];
});
const { removable, additional } = selectionFixtures(snapshot);
const selection = Object.fromEntries(
  [
    ...snapshot.events.map((event) => ({ id: snapshot.conversationId, event })),
    ...additional,
    ...removable,
  ]
    .filter(({ event }) => HISTORY_EVENT_TYPES.includes(event.type))
    .map(({ id, event }) => [`${id}:${event.seq}`, reasonsFor(event, reader)]),
);
await writeFile(
  file,
  `${JSON.stringify({ baselineCommit: HISTORY_READER_COMMIT, model, snapshot, baseline, selection }, null, 2)}\n`,
);
