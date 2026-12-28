import type { ConversationEvent } from "./conversations";

type Turn = Extract<ConversationEvent, { type: "external_turn" }>["payload"];
type Input = Extract<ConversationEvent, { type: "external_user_message" }>;
type Reading = NonNullable<Turn["contextWindow"]>;

function validId(id: string | undefined): id is string {
  return typeof id === "string" && id.trim().length > 0;
}

function reading(pair: Reading | undefined): Reading | undefined {
  if (!pair || !Object.hasOwn(pair, "used") || !Object.hasOwn(pair, "total")) return;
  const { used, total } = pair;
  if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(total) && total > 0)
    return { used, total };
}

function sameTerminal(a: Turn, b: Turn): boolean {
  const left = reading(a.contextWindow);
  const right = reading(b.contextWindow);
  return (
    a.turnId === b.turnId &&
    a.treeId === b.treeId &&
    a.state === b.state &&
    left?.used === right?.used &&
    left?.total === right?.total
  );
}

// Replay can overlap live delivery. Compare only the evidence used here, never message text.
function sameEvidence(a: ConversationEvent, b: ConversationEvent): boolean {
  if (a.type === "external_user_message" && b.type === "external_user_message")
    return (
      a.payload.messageId === b.payload.messageId && a.payload.deliverySeq === b.payload.deliverySeq
    );
  if (a.type === "external_turn" && b.type === "external_turn")
    return sameTerminal(a.payload, b.payload);
  return a.type === b.type;
}

/** Select only the latest admitted input's last-response measurement from the committed log. */
export function localContextWindow(
  conversationId: string,
  events: readonly ConversationEvent[],
): Reading | undefined {
  if (!validId(conversationId)) return;
  const log = new Map<number, ConversationEvent>();
  const inputs = new Set<string>();
  let latest: Input | undefined;
  let previous: number | undefined;
  for (const event of events) {
    const { seq } = event;
    if (event.conversationId !== conversationId || !Number.isSafeInteger(seq) || seq < 1) return;
    const replay = log.get(seq);
    if (replay) {
      if (!sameEvidence(replay, event)) return;
      continue;
    }
    if (previous !== undefined && seq !== previous + 1) return;
    previous = seq;
    log.set(seq, event);
    if (event.type === "external_user_message") {
      const { messageId } = event.payload;
      if (!validId(messageId) || inputs.has(messageId)) return;
      inputs.add(messageId);
      latest = event;
    }
  }
  if (!latest) return;
  return completedReading(log.values(), inputs, latest);
}

function completedReading(
  events: Iterable<ConversationEvent>,
  inputs: Set<string>,
  latest: Input,
): Reading | undefined {
  let terminal: Turn | undefined;
  for (const event of events) {
    if (event.type !== "external_turn") continue;
    const turn = event.payload;
    if (event.seq < latest.seq) {
      if (turn.turnId === latest.payload.messageId) return;
      continue;
    }
    if (!validId(turn.turnId) || !inputs.has(turn.turnId)) return;
    // Steering can settle multiple admitted inputs out of order.
    if (turn.turnId !== latest.payload.messageId) continue;
    if (turn.state !== "ended" || !validId(turn.treeId)) return;
    if (terminal && !sameTerminal(terminal, turn)) return;
    terminal = turn;
  }
  return reading(terminal?.contextWindow);
}
