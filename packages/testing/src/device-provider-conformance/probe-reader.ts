import type { DeviceProvider, SandboxHandle } from "@capybara-hq/plugin-sdk";
import { readExecStatus, signal } from "./helpers.js";
import { ProbeReadError } from "./types.js";

/**
 * A background loop that probes `url` every 100 ms and logs one line per probe: `<n> reached`
 * (the body holds `marker`) or `<n> refused`.
 */
export const probeLoop = (url: string, marker: string) =>
  `i=0; while [ $i -lt 1000 ]; do i=$((i+1)); ` +
  `b=$(curl -sS -m 3 '${url}' 2>/dev/null); ` +
  `case "$b" in *'${marker}'*) echo "$i reached";; *) echo "$i refused";; esac; sleep 0.1; done`;

/** The complete probe lines of a {@link probeLoop} output. */
export const probeLines = (text: string) =>
  text
    .split("\n")
    .map((l) => /^(\d+) (reached|refused)$/.exec(l)?.[2])
    .filter((v): v is "reached" | "refused" => v !== undefined);

/**
 * The probe lines logged after `mark` characters of a {@link probeLoop} output, without the probe
 * that may have been in flight at the mark (and a line cut by the mark).
 */
export function linesAfter(text: string, mark: number): ("reached" | "refused")[] {
  let after = text.slice(mark);
  // the mark cut a line: drop that fragment by position
  if (mark > 0 && text[mark - 1] !== "\n") {
    const nl = after.indexOf("\n");
    after = nl < 0 ? "" : after.slice(nl + 1);
  }
  // then exactly one line: the probe that may have been in flight at the mark
  return probeLines(after).slice(1);
}

/** One page per live poll. Only drain a finished probe, within the same read budget. */
export function probeReader(
  provider: Pick<DeviceProvider, "backgroundTail">,
  h: SandboxHandle,
  tag: string,
) {
  let text = "";
  let fromByte = 0;
  let calls = 0;
  const limit = 65_536;
  let remaining = limit;
  async function windowAt(reader: typeof provider, offset: number, maxBytes: number) {
    if (++calls > 1024) throw new ProbeReadError("probe tail call budget exhausted");
    const page = await reader.backgroundTail(h, { tag, fromByte: offset, maxBytes }, signal());
    const bytes = Buffer.byteLength(page.stdout) + Buffer.byteLength(page.stderr);
    remaining -= bytes;
    // These probes emit ASCII stdout only. Byte offsets must also index the accumulated text.
    if (
      page.truncated ||
      bytes !== page.stdout.length ||
      page.stderr !== "" ||
      bytes > maxBytes ||
      remaining < 0 ||
      page.nextByte !== offset + bytes ||
      page.nextByte > limit
    )
      throw new ProbeReadError("probe output truncated or inconsistent byte window");
    return page;
  }
  async function read(reader = provider) {
    const page = await windowAt(reader, fromByte, Math.max(4, remaining));
    text += page.stdout;
    fromByte = page.nextByte;
    return page.stdout.length;
  }
  async function poll(reader = provider) {
    await read(reader);
    return text;
  }
  async function finish() {
    while ((await read()) > 0) {
      // A short page can still have a successor. Only an empty read confirms EOF.
    }
    return text;
  }
  async function challengeNarrowing(
    source: Pick<DeviceProvider, "backgroundStatus">,
    challenge: () => Promise<void>,
  ): Promise<() => Promise<("reached" | "refused")[] | undefined>> {
    // A stale request can widen the network even if rejected. Fix the observation
    // offset before issuing it, and never move that offset after the challenge.
    const state = async () => (await readExecStatus(source, h, tag)).state;
    const before = await state();
    if (before === "exited") {
      // The narrowing may have stopped the command. Its retained pages predate
      // the challenge. Require stable EOF and an independently confirmed exit.
      const stopped = await finish();
      await challenge();
      return async () => {
        if ((await state()) !== "exited" || (await finish()) !== stopped)
          throw new ProbeReadError("inconclusive: stopped probe changed after the stale request");
        return [];
      };
    }
    if (before !== "running")
      throw new ProbeReadError("inconclusive: unknown probe before challenge");
    const mark = await boundary();
    if ((await state()) !== "running")
      throw new ProbeReadError("inconclusive: probe exited during narrowing lookahead");
    await challenge();
    // Refusals queued during the challenge cannot prove that a surviving loop is
    // still restricted. Only the positive evidence of progress needs a later offset.
    const progress = await boundary();
    return () => afterNarrowing(mark, source, progress);
  }
  async function afterNarrowing(
    mark: number,
    source: Pick<DeviceProvider, "backgroundStatus">,
    progress = mark,
  ) {
    const output = await poll();
    const lines = linesAfter(output, mark);
    if (lines.includes("reached")) return lines;
    const advanced = linesAfter(output, progress).length >= 3;
    if (advanced) await throughBoundary(provider);
    const status = await readExecStatus(source, h, tag);
    if (status.state === "exited") {
      const final = await finish();
      if (final.length < mark)
        throw new ProbeReadError("inconclusive: probe ended before the verified offset");
      return linesAfter(final, mark);
    }
    return status.state === "running" && advanced ? linesAfter(text, mark) : undefined;
  }
  // A short page can leave old results queued. Find a verified empty offset without
  // advancing the sequential cursor past evidence or chasing a continuously growing tail.
  async function boundary(reader = provider) {
    if (!(await read(reader))) return fromByte;
    let low = fromByte;
    let high = low;
    for (let stride = 8; ; stride *= 2) {
      const page = await windowAt(reader, high, 4);
      if (page.nextByte === high) break;
      low = page.nextByte;
      high = Math.min(limit, low + stride);
      if (high === limit)
        throw new ProbeReadError("cannot establish probe transition within budget");
    }
    // Never leave a gap beyond EOF. A new reach could fit in the skipped fragment.
    // Each non-empty read proves the stream extends through at least nextByte.
    while (high > low) {
      const mid = Math.floor((low + high) / 2);
      const page = await windowAt(reader, mid, 4);
      if (page.nextByte === mid) high = mid;
      else low = page.nextByte;
    }
    return high;
  }
  // Before accepting a run of refusals, also inspect pages already queued behind
  // them. Keep the end fixed even if the live producer outpaces the reader.
  async function throughBoundary(reader: typeof provider) {
    const end = await boundary(reader);
    while (fromByte < end) {
      if (!(await read(reader))) throw new ProbeReadError("inconclusive: missing buffered output");
    }
    return text;
  }
  async function afterRestart(mark: number, reader = provider) {
    const output = await poll(reader);
    // A reach is forbidden throughout reconstruction, including during lookahead.
    if (probeLines(output).includes("reached")) return ["reached" as const];
    const lines = linesAfter(output, mark);
    if (lines.length < 3) return undefined;
    return linesAfter(await throughBoundary(reader), mark);
  }
  async function afterWidening(mark: number, reader = provider) {
    return linesAfter(await poll(reader), mark).includes("reached") ? true : undefined;
  }
  return {
    poll,
    finish,
    challengeNarrowing,
    afterNarrowing,
    boundary,
    afterRestart,
    afterWidening,
  };
}
