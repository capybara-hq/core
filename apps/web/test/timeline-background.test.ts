import { describe, expect, it } from "vitest";
import type { ConversationEvent, ToolInfo } from "../src/lib/conversations";
import { hasBackgroundTasks } from "../src/lib/query/conversation";
import { INPUT_VALUE_MAX_CHARS } from "../src/lib/streaming-tool-view";
import { type BackgroundTaskLive, buildTimeline, type TimelineEntry } from "../src/lib/timeline";

/**
 * Background Bash in the timeline (background Bash spec §5): a background `Bash` row carries its
 * task (the thread labels it "In background" and links `#bg-<id>`), `TaskOutput` / `TaskStop`
 * rows name the task's description, and `background_task_finished` is a one-line notice.
 */

let t = 0;
function ev(seq: number, type: string, payload: unknown, runId: string | null = "r1") {
  t += 1000;
  return {
    conversationId: "c1",
    seq,
    type,
    payload,
    runId,
    createdAt: new Date(t).toISOString(),
  } as ConversationEvent;
}
const call = (seq: number, id: string, name: string, input: unknown) =>
  ev(seq, "assistant_message", {
    step: 0,
    stopReason: "tool_use",
    content: [{ type: "tool_call", id, name, input }],
  });
const result = (seq: number, callId: string, toolKey: string, content: string) =>
  ev(seq, "tool_result", { step: 0, callId, toolKey, content, isError: false });
const finished = (seq: number, extra: Record<string, unknown> = {}) =>
  ev(
    seq,
    "background_task_finished",
    {
      taskId: "bt_abc234",
      description: "Start the dev server",
      status: "failed",
      exitCode: 1,
      elapsedMs: 72_000,
      lastLines: "boom",
      outputPath: ".capybara/tasks/bt_abc234.out",
      reported: false,
      ...extra,
    },
    null,
  );

const LAUNCH: ConversationEvent[] = [
  ev(1, "user_message", { content: [{ type: "text", text: "go" }], authorAccountId: "a1" }, null),
  call(2, "k1", "Bash", {
    command: "pnpm dev",
    description: "Start the dev server",
    run_in_background: true,
  }),
  result(3, "k1", "Bash", 'Started background task bt_abc234 ("Start the dev server").'),
];

const build = (events: ConversationEvent[]) => buildTimeline(events, [], new Map(), "en");
const rows = (entries: TimelineEntry[]) =>
  entries.flatMap((e) => (e.kind === "tools" ? e.rows : []));

describe("background Bash in the timeline", () => {
  it("a background Bash row carries its task id from the result", () => {
    const [row] = rows(build(LAUNCH));
    expect(row?.background).toEqual({ taskId: "bt_abc234" });
    expect(row?.row.description).toBe("Start the dev server");
  });

  it("a background launch (no exit code yet) is done, not failed", () => {
    const launched = ev(3, "tool_result", {
      step: 0,
      callId: "k1",
      toolKey: "Bash",
      content: 'Started background task bt_abc234 ("Start the dev server").',
      isError: false,
      view: {
        kind: "command",
        description: "Start the dev server",
        exitCode: null,
        timedOut: false,
      },
    });
    const [row] = rows(build([...LAUNCH.slice(0, 2), launched]));
    expect(row?.row.status).toBe("done");
    expect(row?.row.error).toBeUndefined();
    expect(row?.background).toEqual({ taskId: "bt_abc234" });
  });

  it("a foreground command with no exit code (stopped) still fails", () => {
    const [row] = rows(
      build([
        call(1, "k1", "Bash", { command: "sleep 99", description: "Wait" }),
        ev(2, "tool_result", {
          step: 0,
          callId: "k1",
          toolKey: "Bash",
          content: "Command stopped.",
          isError: false,
          view: { kind: "command", description: "Wait", exitCode: null, timedOut: false },
        }),
      ]),
    );
    expect(row?.row.status).toBe("failed");
  });

  it("a background Bash row before its result is still background, with no task yet", () => {
    const [row] = rows(build(LAUNCH.slice(0, 2)));
    expect(row?.background).toEqual({ taskId: null });
  });

  it("a foreground Bash row is no background row", () => {
    const [row] = rows(
      build([
        call(1, "k1", "Bash", { command: "ls", description: "List" }),
        result(2, "k1", "Bash", "a"),
      ]),
    );
    expect(row?.background).toBeUndefined();
  });

  it("TaskOutput and TaskStop rows name the task's description instead of its id", () => {
    const entries = build([
      ...LAUNCH,
      call(4, "k2", "TaskOutput", { task_id: "bt_abc234" }),
      result(5, "k2", "TaskOutput", "Task bt_abc234 is running."),
      call(6, "k3", "TaskStop", { task_id: "bt_abc234" }),
      call(7, "k4", "TaskOutput", { task_id: "bt_zzzzzz" }),
    ]);
    const [, out, stop, unknown] = rows(entries);
    expect(out?.row.keyArg).toBe("Start the dev server");
    expect(stop?.row.keyArg).toBe("Start the dev server");
    // a task the log never launched keeps its id
    expect(unknown?.row.keyArg).toBe("bt_zzzzzz");
  });

  it("background_task_finished is a notice entry that names the task", () => {
    const entries = build([...LAUNCH, finished(4)]);
    expect(entries.at(-1)).toMatchObject({
      kind: "background",
      key: "e4",
      taskId: "bt_abc234",
      description: "Start the dev server",
      status: "failed",
      exitCode: 1,
    });
  });

  it("shows an unknown end on an existing finish notice without changing the event", () => {
    const end = finished(4, { status: "lost", exitCode: null, lostReason: "sandbox_recreated" });
    const backgroundTasks = new Map<string, BackgroundTaskLive>([
      ["bt_abc234", { status: "lost", exitCode: null, lostReason: "stop_unconfirmed" }],
    ]);

    const entries = buildTimeline([...LAUNCH, end], [], new Map(), "en", { backgroundTasks });

    expect(entries.at(-1)).toMatchObject({ kind: "background", status: "end_unknown" });
    expect(end.payload).toMatchObject({ lostReason: "sandbox_recreated" });
  });

  it("removes the unknown end from the notice once the exact stop is verified", () => {
    const end = finished(4, { status: "lost", exitCode: null, lostReason: "stop_unconfirmed" });
    const backgroundTasks = new Map<string, BackgroundTaskLive>([
      ["bt_abc234", { status: "lost", exitCode: null, lostReason: "stop_confirmed" }],
    ]);

    const entries = buildTimeline([...LAUNCH, end], [], new Map(), "en", { backgroundTasks });

    expect(entries.at(-1)).toMatchObject({ kind: "background", status: "lost" });
    expect(end.payload).toMatchObject({ lostReason: "stop_unconfirmed" });
  });

  it("the gate: a background call, a finish, or a sub-agent (whose own tasks nest under it)", () => {
    expect(hasBackgroundTasks(LAUNCH.slice(0, 1))).toBe(false);
    expect(hasBackgroundTasks([call(1, "k1", "Bash", { command: "ls" })])).toBe(false);
    expect(hasBackgroundTasks(LAUNCH.slice(0, 2))).toBe(true);
    expect(hasBackgroundTasks([finished(1)])).toBe(true);
    expect(hasBackgroundTasks([ev(1, "subagent_dispatched", { subagentId: "ch1" })])).toBe(true);
  });
});

describe("a background start whose launch is being reconciled (#790)", () => {
  const UNCONFIRMED_TEXT =
    'Background task bt_abc234 ("Start the dev server") may have started, but its start was not confirmed; it is being reconciled under its original identity and will not be started again. Check TaskList before starting it again.';
  const unconfirmed = (seq: number) =>
    ev(seq, "tool_result", {
      step: 0,
      callId: "k1",
      toolKey: "Bash",
      content: UNCONFIRMED_TEXT,
      isError: true,
      view: { kind: "launch_unconfirmed", taskId: "bt_abc234" },
    });
  const LOG: ConversationEvent[] = [...LAUNCH.slice(0, 2), unconfirmed(3)];
  const live = (t: Partial<BackgroundTaskLive>): ReadonlyMap<string, BackgroundTaskLive> =>
    new Map([
      ["bt_abc234", { status: "running", starting: false, exitCode: null, lostReason: null, ...t }],
    ]);
  const rowOf = (events: ConversationEvent[], tasks?: ReadonlyMap<string, BackgroundTaskLive>) =>
    rows(buildTimeline(events, [], new Map(), "en", tasks ? { backgroundTasks: tasks } : {}))[0];

  it("reads reconciling, not failed, and links its task", () => {
    const row = rowOf(LOG);
    expect(row?.row.status).toBe("done");
    expect(row?.row.notice).toBe("reconciling");
    expect(row?.row.error).toBeUndefined();
    expect(row?.row.detail?.errorText).toBeUndefined();
    expect(row?.row.detail?.output).toBe(UNCONFIRMED_TEXT);
    expect(row?.background).toEqual({ taskId: "bt_abc234" });
  });

  it("stays reconciling while the list says the start is still unconfirmed", () => {
    expect(rowOf(LOG, live({ starting: true }))?.row.notice).toBe("reconciling");
  });

  it("a start the list confirmed running is a done start", () => {
    const row = rowOf(LOG, live({}));
    expect(row?.row.status).toBe("done");
    expect(row?.row.notice).toBeUndefined();
  });

  it("a task that ran and ended (its finish in the log) is a done start", () => {
    const row = rowOf([...LOG, finished(4, { status: "completed", exitCode: 0 })]);
    expect(row?.row.status).toBe("done");
    expect(row?.row.notice).toBeUndefined();
  });

  it("a task that ran and was lost later is still a done start", () => {
    const row = rowOf([
      ...LOG,
      finished(4, { status: "lost", exitCode: null, lostReason: "sandbox_recreated" }),
    ]);
    expect(row?.row.status).toBe("done");
  });

  it("a launch given up (its finish in the log) shows the real outcome: failed", () => {
    const row = rowOf([
      ...LOG,
      finished(4, { status: "lost", exitCode: null, lostReason: "launch_unknown" }),
    ]);
    expect(row?.row.status).toBe("failed");
    expect(row?.row.notice).toBeUndefined();
    expect(row?.row.error).toBe(UNCONFIRMED_TEXT);
    expect(row?.row.detail?.errorText).toBe(UNCONFIRMED_TEXT);
  });

  it("a launch the list shows refused or given up is failed, without a finish in the log", () => {
    expect(
      rowOf(LOG, live({ status: "failed", lostReason: "launch refused: denied" }))?.row.status,
    ).toBe("failed");
    expect(rowOf(LOG, live({ status: "lost", lostReason: "launch_revoked" }))?.row.status).toBe(
      "failed",
    );
    // ended after running (an exit code): the start happened
    expect(rowOf(LOG, live({ status: "failed", exitCode: 1 }))?.row.status).toBe("done");
  });

  it("an unknown stop never confirms an unresolved launch", () => {
    expect(rowOf(LOG, live({ status: "lost", lostReason: "stop_unconfirmed" }))?.row.status).toBe(
      "failed",
    );
  });

  it("an error result without the view still fails (older logs, other errors)", () => {
    const row = rowOf([
      ...LAUNCH.slice(0, 2),
      ev(3, "tool_result", {
        step: 0,
        callId: "k1",
        toolKey: "Bash",
        content: UNCONFIRMED_TEXT,
        isError: true,
      }),
    ]);
    expect(row?.row.status).toBe("failed");
    expect(row?.row.notice).toBeUndefined();
  });
});

it.each(["TaskOutput", "TaskStop"])(
  "%s uses only an explicit task id with or without metadata",
  (name) => {
    const events = [
      call(1, "a", name, { extra: "sentinel", task_id: "bt_zzzzzz" }),
      call(2, "b", name, { extra: "sentinel" }),
      call(3, "c", name, { task_id: "x".repeat(INPUT_VALUE_MAX_CHARS + 1) }),
    ];
    for (const info of [
      new Map<string, ToolInfo>(),
      new Map<string, ToolInfo>([
        [
          name,
          {
            key: name,
            title: null,
            kind: name === "TaskStop" ? "command" : "task",
            keyArgs: ["task_id"],
            source: { kind: "builtin" },
            tool: null,
            inputView: null,
            sandbox: true,
            icon: { kind: "name", name: "terminal" },
          },
        ],
      ]),
    ]) {
      const [a, b, c] = rows(buildTimeline(events, [], info, "en"));
      expect(a?.row.keyArg).toBe("bt_zzzzzz");
      expect(b?.row.keyArg).toBeUndefined();
      expect(c?.row.keyArg).toBe(`${"x".repeat(INPUT_VALUE_MAX_CHARS)}…`);
    }
  },
);

it("bounds a task id recovered from a matching launch without a description", () => {
  const taskId = `bt_${"x".repeat(INPUT_VALUE_MAX_CHARS)}`;
  const [, output] = rows(
    build([
      call(1, "a", "Bash", { command: "ls", run_in_background: true }),
      result(2, "a", "Bash", `Started background task ${taskId} now`),
      call(3, "b", "TaskOutput", { task_id: taskId }),
    ]),
  );
  expect(output?.row.keyArg).toBe(`${taskId.slice(0, INPUT_VALUE_MAX_CHARS)}…`);
});
