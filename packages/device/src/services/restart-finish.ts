import { dirname, join } from "node:path";
import type { LocalRestartChallenge } from "@capybara-hq/plugin-sdk";
import { type Credential, syncDir, writePrivate } from "../state.js";
import { matchesDelivery } from "./restart-delivery.js";
import { inspectFinishProjection, stagedIdentity } from "./restart-evidence.js";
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
  const { candidate, observedBootId, delivery } = row;
  const { exitIdentity, staged } = candidate;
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
  let finish = row.finish;
  const assertRow = (expected: Journal) => {
    const actual = read(journal, cred);
    check(actual && encode(actual) === encode(expected));
  };
  if (first.side === "before") {
    check(!finish?.identity);
    let pin: string | undefined;
    writePrivate(
      placement,
      first.bytes,
      (st) => {
        pin = stagedIdentity(st);
      },
      () => {
        check(pin);
        // Each retry from the exact exit state stages a new file. Bind it before rename.
        finish = { afterDigest: first.afterDigest, startedAt: last, staged: pin };
        const pending = { ...row, finish };
        const guard = (expected: Journal) => {
          assertRow(expected);
          check(inspect(first.afterDigest).side === "before");
          valid();
        };
        writePrivate(journal, encode(pending), undefined, () => guard(row));
        guard(pending);
      },
    );
  } else {
    check(finish && first.staged === finish.staged);
    syncDir(stateDir);
    syncDir(dirname(placement));
  }
  valid();
  check(finish);
  const pending = { ...row, finish };
  const after = inspect(finish.afterDigest);
  check(after.side === "after" && after.staged === finish.staged);
  const identity = after.identity;
  const ensureAfter = () => {
    const current = inspect(after.afterDigest);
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
