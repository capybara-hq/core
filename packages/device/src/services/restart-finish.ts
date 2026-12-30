import { dirname, join } from "node:path";
import type { LocalRestartChallenge } from "@capybara-hq/plugin-sdk";
import { type Credential, syncDir, writePrivate } from "../state.js";
import { matchesDelivery } from "./restart-delivery.js";
import { inspectFinishProjection } from "./restart-evidence.js";
import { check, encode, type Journal, positive, read, scopeOf } from "./restart-journal-codec.js";

type Input = {
  stateDir: string;
  cred: Credential;
  platform: NodeJS.Platform;
  currentBootId: string | undefined;
  now: () => number;
};

/** Under service serialization and the state lock. Only the finish challenge
 * can authorize this write. Failed directory sync may leave any rename visible. */
export function finishRestart(
  input: Input,
  probe: Extract<LocalRestartChallenge, { decisionId: string }>,
  journal: string,
  enrollment: () => string,
) {
  const { cred, stateDir } = input;
  const row = read(journal, cred);
  check(probe.phase === "finish" && row?.phase === "captured" && row.delivery?.rows[0]);
  const { candidate, observedBootId, delivery, exitIdentity, staged } = row;
  check(exitIdentity && staged && delivery.decisionId === probe.decisionId);
  check(probe.observedBootId === observedBootId && matchesDelivery(probe, candidate));
  check(JSON.stringify(scopeOf(probe.scope, cred)) === JSON.stringify(row.scope));
  let last = row.finish?.startedAt ?? delivery.recordedAt;
  const valid = () => {
    check(enrollment() === row.enrollment);
    const at = input.now();
    check(positive(at) && at >= last);
    last = at;
  };
  valid();
  const placement = join(cred.dir, "placements", `${candidate.service}.json`);
  const inspect = (afterDigest?: string) =>
    inspectFinishProjection(
      { ...input, deviceDir: cred.dir },
      candidate,
      observedBootId,
      delivery.decisionId,
      exitIdentity,
      staged,
      afterDigest,
    );
  const first = inspect(row.finish?.afterDigest);
  const finish = row.finish ?? { afterDigest: first.afterDigest, startedAt: last };
  const pending = { ...row, finish };
  const assertRow = (expected: Journal) => {
    const actual = read(journal, cred);
    check(actual && encode(actual) === encode(expected));
  };
  if (!row.finish) {
    writePrivate(journal, encode(pending), undefined, () => {
      assertRow(row);
      check(inspect().side === "before");
      valid();
    });
  } else syncDir(stateDir);
  valid();
  if (first.side === "before") {
    check(!finish.identity);
    writePrivate(placement, first.bytes, undefined, () => {
      assertRow(pending);
      check(inspect(finish.afterDigest).side === "before");
      valid();
    });
  } else syncDir(dirname(placement));
  valid();
  const after = inspect(finish.afterDigest);
  check(after.side === "after");
  const identity = after.identity;
  const ensureAfter = () => {
    const current = inspect(finish.afterDigest);
    check(current.side === "after" && current.identity === identity);
    valid();
  };
  const terminal = { ...row, finish: { ...finish, identity } };
  if (finish.identity) check(finish.identity === identity);
  else
    writePrivate(journal, encode(terminal), undefined, () => {
      assertRow(pending);
      ensureAfter();
    });
  assertRow(terminal);
  ensureAfter();
}
