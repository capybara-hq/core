"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { latestPromptOf } from "../../components/conversation/latest-prompt";
import { Thread } from "../../components/conversation/Thread";
import { SessionContext } from "../../components/shell/session";
import type { ContentBlock, ConversationEvent, ToolInfo } from "../../lib/conversations";
import { groupProcess } from "../../lib/process";
import { buildTimeline } from "../../lib/timeline";
import { ORG, SESSION, seeded } from "./member-pages";

const bash: ToolInfo = {
  key: "Bash",
  title: null,
  kind: "command",
  icon: { kind: "name", name: "terminal" },
  sandbox: true,
  keyArgs: ["command"],
  inputView: { kind: "command", command: "command" },
  tool: null,
  source: { kind: "builtin" },
};
const info = new Map([[bash.key, bash]]);
const reasoningOf = () => false;
const scenes = {
  p: "prose",
  g: "grow",
  v: "virtual",
  f: "finish",
  i: "insert",
  j: "partial",
  k: "included",
  u: "unnamed",
  m: "mixed",
  a: "answer",
  r: "start",
  h: "history",
  n: "newer",
} as const;
type Scene = (typeof scenes)[keyof typeof scenes];
const text = (value: string): ContentBlock => ({ type: "text", text: value });
const file = (fileId: string, name?: string): ContentBlock => ({
  type: "file",
  mediaType: "text/plain",
  source: { kind: "ref", fileId },
  ...(name ? { name } : {}),
});
const model = { provider: "catalog", model: "catalog" };
const report = Array.from({ length: 48 }, (_, i) => `Section ${i + 1} reconciled.`).join("\n\n");

function logFor(scene: Scene) {
  const insert = scene === "insert" || scene === "partial" || scene === "included";
  const conversationId = `catalog-${insert ? "insert" : scene === "mixed" || scene === "unnamed" ? scene : "flow"}`;
  const events: ConversationEvent[] = [];
  function meta(runId: string | null) {
    const seq = events.length + 1;
    return {
      conversationId,
      seq,
      runId,
      createdAt: new Date(1700000000000 + seq * 1000).toISOString(),
    };
  }
  function user(...content: ContentBlock[]) {
    events.push({
      ...meta(null),
      type: "user_message",
      payload: { authorAccountId: SESSION.me.account.id, content },
    });
  }
  function start(run: string) {
    events.push({ ...meta(run), type: "run_started", payload: { agentVersion: 1, model } });
  }
  function answer(run: string, step: number) {
    events.push({
      ...meta(run),
      type: "assistant_message",
      payload: { step, content: [text(report)], stopReason: "end_turn" },
    });
  }
  function finish(run: string, consumedUpToSeq: number) {
    events.push({
      ...meta(run),
      type: "run_finished",
      payload: { reason: "end_turn", consumedUpToSeq },
    });
  }
  if (scene === "prose") {
    const columns = Array.from({ length: 20 }, (_, i) => `unit-${i}`);
    const markdown = [
      "See `reports/not-an-output.md`.",
      "",
      "~~~sh",
      `echo ${"x".repeat(400)}`,
      "~~~",
      "",
      columns.join(" | "),
      columns.map(() => "---").join(" | "),
      columns.join(" | "),
    ].join("\n");
    user(text("Check units."));
    start("report");
    events.push({
      ...meta("report"),
      type: "assistant_message",
      payload: { step: 0, content: [text(markdown)], stopReason: "end_turn" },
    });
    finish("report", 1);
    events.push({
      ...meta(null),
      type: "compaction_summary",
      payload: { coversUpToSeq: 3, text: `summary-${"x".repeat(400)}`, savedTokens: 100000 },
    });
    return { conversationId, events };
  }
  if (!insert) {
    user(text("Review last year."));
    start("earlier");
    answer("earlier", 0);
    finish("earlier", 1);
  }
  user(text("Summarize last quarter."));
  if (insert) {
    start("active");
    const request = (step: number, absorbedUpToSeq: number) =>
      events.push({
        ...meta("active"),
        type: "model_call",
        payload: { step, ...model, request: { absorbedUpToSeq, tools: [] } },
      });
    request(0, 1);
    user(text("Check totals"));
    user(file("notes", "notes.txt"));
    if (scene !== "insert") request(1, 4);
    if (scene === "included") request(2, 5);
    return { conversationId, events };
  }

  start("history");
  answer("history", 0);
  finish("history", 5);
  if (scene === "unnamed") user(file("private-reference"));
  else if (scene === "mixed") user(file("private-reference"), file("named", "inventory.csv"));
  else user(text(`Review inventory ${"by department and warehouse ".repeat(12)}`));
  start("review");
  answer("review", 0);
  finish("review", 9);
  start("active");

  function tools(step: number, ...commands: string[]) {
    const content = commands.map((command, index) => ({
      type: "tool_call" as const,
      id: `call-${step}-${index}`,
      name: "Bash",
      input: step === 3 ? { command, other: "private-flag" } : { command },
    }));
    events.push({
      ...meta("active"),
      type: "assistant_message",
      payload: { step, stopReason: "tool_use", content },
    });
    const results = [
      "failed",
      "old-result",
      "parallel-result",
      "extra-result",
      `${Array.from({ length: 10 }, (_, i) => `out-${i + 1}`).join("\r\n")}\r\n`,
      "warehouse-".repeat(400),
    ];
    for (const call of content) {
      events.push({
        ...meta("active"),
        type: "tool_result",
        payload: {
          step,
          callId: call.id,
          toolKey: "Bash",
          content: results[step] ?? `growth-result ${step}`,
          isError: step === 0,
        },
      });
    }
  }
  tools(0, "check");
  tools(1, "list");
  tools(2, "north", "south");
  tools(3, "options");
  tools(4, "cmd-1\r\ncmd-2\r\ncmd-3\r\ncmd-4\r\n");
  tools(5, `warehouses ${"district-".repeat(140)}`);
  if (scene === "grow" || scene === "virtual") {
    for (let step = 6; step < (scene === "grow" ? 7 : 121); step++) tools(step, `batch ${step}`);
  }
  if (scene === "newer") user(text("Use revised totals"));
  if (scene === "answer") answer("active", 6);
  if (scene === "finish") finish("active", 9);
  // Keep the same sequence numbers when the first turn is loaded above the reader.
  return {
    conversationId,
    events: scene === "history" || scene === "newer" ? events : events.slice(4),
  };
}

export function ConversationFlow({
  children,
}: {
  children: (thread: ReactNode, prompt: ReturnType<typeof latestPromptOf>) => ReactNode;
}) {
  const [client] = useState(seeded);
  const [scene, setScene] = useState<Scene>("start");
  const locale = useLocale() === "zh" ? "zh" : "en";
  useEffect(() => {
    // Change the event prefix without moving focus out of the rail.
    const advance = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.altKey || !event.code.startsWith("Key")) return;
      const next = scenes[event.code.slice(3).toLowerCase() as keyof typeof scenes];
      if (next) {
        event.preventDefault();
        setScene(next);
      }
    };
    window.addEventListener("keydown", advance);
    return () => window.removeEventListener("keydown", advance);
  }, []);
  const { conversationId, events } = useMemo(() => logFor(scene), [scene]);
  const entries = useMemo(
    () => groupProcess(buildTimeline(events, [], info, locale)),
    [events, locale],
  );
  const prompt = latestPromptOf(entries, events, ORG, conversationId);
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={SESSION}>
        <span hidden data-flow={scene} />
        {children(
          <Thread
            key={conversationId}
            orgId={ORG}
            conversationId={conversationId}
            entries={entries}
            info={info}
            reasoningOf={reasoningOf}
            {...(prompt ? { latestPrompt: prompt } : {})}
          />,
          prompt,
        )}
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
