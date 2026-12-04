import { expect } from "vitest";
import { acctTopic, type Hint, type HintKind } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { asUser, cookieJar } from "./http.js";
import { PW, type TestKernel } from "./runs.js";
import { openSse, type SseClient, type SseMessage } from "./sse.js";

/**
 * Account invalidation stream helpers for publisher tests: open a person's `me/stream`, wait for
 * the exact hints a write should send, and prove the absence of hints with a sentinel on the
 * stream's own account topic (one publisher and one subscriber connection keep the order, so a
 * hint the stream would have got arrives before its sentinel).
 */

/** A person's stream and the message index its assertions start from. */
export interface HintWatch {
  s: SseClient;
  accountId: string;
  from: number;
}

/** Opens the stream of `orgId` for the session in `cookie` (whose account is `accountId`). */
export async function openHintWatch(
  k: Pick<TestKernel, "port">,
  cookie: string,
  accountId: string,
  orgId: string,
): Promise<HintWatch> {
  const s = await openSse(`http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/me/stream`, { cookie });
  expect(s.status).toBe(200);
  return { s, accountId, from: s.messages.length };
}

/** Logs `login` in (a fresh session) and opens its stream of `orgId`. */
export async function watchHints(
  k: Pick<TestKernel, "http" | "port">,
  login: string,
  accountId: string,
  orgId: string,
): Promise<HintWatch> {
  const jar = cookieJar();
  const res = await asUser(
    k.http,
    jar,
  )({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return openHintWatch(k, jar.header() as string, accountId, orgId);
}

export const hintsOf = (msgs: SseMessage[]): HintKind[] =>
  msgs.filter((m) => m.event === "hint").map((m) => (JSON.parse(m.data as string) as Hint).kind);

/** Moves the watch's mark to now (hints so far are not asserted). */
export function mark(w: HintWatch): void {
  w.from = w.s.messages.length;
}

/** Waits until `w` received `kinds` (in order) since its mark, asserts nothing else came, re-marks. */
export async function expectHints(w: HintWatch, kinds: HintKind[]): Promise<void> {
  await w.s.until(
    (m) => hintsOf(m.slice(w.from)).length >= kinds.length,
    5_000,
    `hints ${kinds.join(", ")}`,
  );
  expect(hintsOf(w.s.messages.slice(w.from))).toEqual(kinds);
  mark(w);
}

/** Checks the exact hints through a sentinel after all publishers for the step have finished. */
export async function expectHintsWithSentinel(
  k: Pick<TestKernel, "app">,
  w: HintWatch,
  kinds: HintKind[],
  sentinel: HintKind,
): Promise<void> {
  await k.app.get(InvalidationHints).publish([acctTopic(w.accountId)], { kind: sentinel });
  await expectHints(w, [...kinds, sentinel]);
}

/** Proves `w` got no hint since its mark: a `sentinel` on its own account topic arrives alone. */
export function expectNoHints(
  k: Pick<TestKernel, "app">,
  w: HintWatch,
  sentinel: HintKind,
): Promise<void> {
  return expectHintsWithSentinel(k, w, [], sentinel);
}
