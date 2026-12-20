"use client";

import {
  AgentPanel,
  AgentRow,
  type AgentRowItem,
  ApprovalBlock,
  AttachmentStrip,
  BubbleAttachments,
  ComposerEditor,
  ComposerFrame,
  ConnectBlock,
  CsvPreview,
  type DiffData,
  Disclosure,
  FileCard,
  FileOutputs,
  FilePreviewFrame,
  type ForcedPseudo,
  Greeting,
  ImageOutput,
  ImagePlaceholder,
  ImagePreview,
  MarkdownPreview,
  NetworkBlockedFacts,
  NoPreview,
  PersonName,
  Prose,
  QuestionBlock,
  QueuedMessage,
  QueuePaused,
  Reply,
  RunDivider,
  RunRow,
  Stack,
  Text,
  TextOutput,
  TextPreview,
  ThinkingRow,
  ToolBox,
  ToolGroup,
  ToolResultFacts,
  ToolRow,
  type ToolRowData,
  UserBubble,
  WorkingLine,
} from "@capybara-hq/design";
import {
  AGENT_MAP_FIXTURE,
  BUBBLE_TOKENS_FIXTURE,
  CONV_FIXTURE,
  CONVERSATION_REF_FIXTURE,
  DIVIDER_FIXTURE,
  FILE_FIXTURE,
  type FixtureFile,
  type FixtureTool,
  HITL_FIXTURE,
  LONG_MESSAGE_FIXTURE,
  NEW_CONVERSATION_FIXTURE,
  PANEL_FIXTURE,
  PERSON_FIXTURE,
  PROSE_FIXTURE,
  QUEUE_FIXTURE,
  SKILL_FIXTURE,
  TOOL_FIXTURES,
} from "@capybara-hq/design/fixtures";
import type { ReactNode } from "react";
import { FixtureBrand } from "./brand-blocks";
import { useChartImage } from "./chart-image";
import { RefBlock, RefPending } from "./ref-block";

// The conversation-page blocks of the reference set (docs/design/reference/src/conversation.js):
// one RefBlock per state, 752 wide with the reference's padding, the content in a chat column.

const W = 752;
const noop = () => {};

export function Block({
  id,
  force,
  offsetTop,
  children,
}: {
  id: string;
  force?: { pseudo: ForcedPseudo[]; selector: string };
  /** Room above the content for a menu that opens upward (the reference's menu stage). */
  offsetTop?: number;
  children: ReactNode;
}) {
  return (
    <RefBlock
      id={id}
      width={W}
      pad
      {...(force ? { force } : {})}
      {...(offsetTop ? { offsetTop } : {})}
    >
      <Stack gap={4}>{children}</Stack>
    </RefBlock>
  );
}

// ── Prose ───────────────────────────────────────────────────────────────────

const PATHS = new Set(FILE_FIXTURE.paths);

/** "2026-10-26T14:15" as that wall-clock time in any zone (the time shows the same anywhere). */
function wallClockOf(iso: string): Date {
  const [y, mo, d, h, mi] = (iso.match(/\d+/g) ?? []).map(Number);
  return new Date(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0);
}

function proseBlocks(): ReactNode {
  return (
    <>
      <Block id="prose-markdown">
        <Prose markdown={PROSE_FIXTURE.markdown} />
      </Block>
      <Block id="prose-streaming">
        <Prose markdown={PROSE_FIXTURE.streaming} streaming />
      </Block>
      <Block id="prose-file-chip">
        <Prose markdown={PROSE_FIXTURE.withPaths} paths={PATHS} onOpenPath={noop} />
      </Block>
      <div data-testid="interactive-reply" data-markdown={PROSE_FIXTURE.reply.markdown}>
        <Reply
          markdown={PROSE_FIXTURE.reply.markdown}
          at={wallClockOf(PROSE_FIXTURE.reply.wallClock)}
        >
          <Prose markdown={PROSE_FIXTURE.reply.markdown} />
        </Reply>
      </div>
      <Block id="prose-reply-actions">
        <Reply
          markdown={PROSE_FIXTURE.reply.markdown}
          at={wallClockOf(PROSE_FIXTURE.reply.wallClock)}
          shown
        >
          <Prose markdown={PROSE_FIXTURE.reply.markdown} />
        </Reply>
      </Block>
    </>
  );
}

// ── Thinking ────────────────────────────────────────────────────────────────

function thinkingRowBlocks(): ReactNode {
  const P = PROSE_FIXTURE;
  return (
    <>
      <Block id="thinking-row-collapsed">
        <ThinkingRow seconds={P.thinkingSeconds} text={P.thinking} />
      </Block>
      <Block id="thinking-row-expanded">
        <ThinkingRow seconds={P.thinkingSeconds} text={P.thinking} defaultOpen />
      </Block>
      <Block id="thinking-row-in-rail">
        <ThinkingRow seconds={P.thinkingSeconds} text={P.thinking} defaultOpen inRail />
      </Block>
      <Block id="thinking-row-live">
        <ThinkingRow seconds={6} text={P.thinkingLive} live />
      </Block>
    </>
  );
}

// ── User bubble ─────────────────────────────────────────────────────────────

/** The fixture's referenced conversations (or `refs`) as bubble link chips. */
function conversationItems(
  refs: { id: string; title: string; href: string }[] = CONVERSATION_REF_FIXTURE.refs,
) {
  return refs.map((r) => ({
    id: r.id,
    kind: "conversation" as const,
    name: r.title,
    href: r.href,
  }));
}

function userBubbleBlocks(): ReactNode {
  const [image, pdf] = FILE_FIXTURE.attachments;
  const items = [
    { id: "a1", kind: "image" as const, name: image?.name ?? "" },
    { id: "a2", kind: "image" as const, name: image?.name ?? "" },
    {
      id: "a3",
      kind: "file" as const,
      name: pdf?.name ?? "",
      type: pdf?.type ?? "",
      size: pdf?.size ?? "",
    },
  ];
  return (
    <>
      <Block id="user-bubble-default">
        <UserBubble text={CONV_FIXTURE.user.text} />
      </Block>
      <Block id="user-bubble-attachments">
        <UserBubble
          text="帮我对一下这几个文件"
          attachments={<BubbleAttachments items={items} onOpen={noop} onDownload={noop} />}
        />
      </Block>
      {/* the at-conversation spec §3: referenced conversations as link chips, no download */}
      <Block id="user-bubble-conversation">
        <UserBubble
          text={CONVERSATION_REF_FIXTURE.message}
          attachments={<BubbleAttachments items={conversationItems()} />}
        />
      </Block>
      {/* compact: each chip on its own line, the long title wraps (phone window, mobile sizes) */}
      <RefBlock id="user-bubble-compact-conversation" width={390} pad>
        <Stack gap={4}>
          <UserBubble
            text={CONVERSATION_REF_FIXTURE.message}
            attachments={
              <BubbleAttachments
                items={conversationItems([CONVERSATION_REF_FIXTURE.long])}
                form="compact"
              />
            }
          />
        </Stack>
      </RefBlock>
      <Block id="user-bubble-skill">
        <UserBubble
          text={SKILL_FIXTURE.bubble.arguments}
          skill={SKILL_FIXTURE.chip.label}
          details={<Disclosure summary={SKILL_FIXTURE.bubble.details}>{null}</Disclosure>}
        />
      </Block>
      {/* composer inline tokens spec §1: tokens inside the sentence, and after the skill chip */}
      <Block id="user-bubble-tokens">
        <UserBubble segments={BUBBLE_TOKENS_FIXTURE.text} />
      </Block>
      <Block id="user-bubble-skill-tokens">
        <UserBubble
          skill={BUBBLE_TOKENS_FIXTURE.skill.label}
          segments={BUBBLE_TOKENS_FIXTURE.skill.arguments}
        />
      </Block>
      <Block id="user-bubble-sender">
        <UserBubble
          text={AGENT_MAP_FIXTURE.detail.message}
          sender={AGENT_MAP_FIXTURE.detail.spawnedBy.label}
        />
      </Block>
      {/* spec §6.16.6: the author's 24 circle after the bubble, the name above (showName) */}
      <Block id="user-bubble-author">
        <UserBubble text={CONV_FIXTURE.user.text} author={{ ...PERSON_FIXTURE, showName: true }} />
      </Block>
      {/* AC4: clamped at layout.bubble-clamp with 展开 under it, and opened with 收起 */}
      <Block id="user-bubble-long">
        <UserBubble text={LONG_MESSAGE_FIXTURE.text} referenceLong />
      </Block>
      <Block id="user-bubble-expanded">
        <UserBubble text={LONG_MESSAGE_FIXTURE.text} referenceLong defaultExpanded />
      </Block>
    </>
  );
}

// ── Run row ─────────────────────────────────────────────────────────────────

const RUN_PARTS = ["deepseek-flash", "3.7s", "1,234 tokens"];
const RUN_FACTS = ["输入 1,000 · 输出 200 · 缓存读 34 · 缓存写 0"];
const RUN_TRAJECTORY = { label: "查看轨迹", href: "/trajectories/c1" };

function runRowBlocks(): ReactNode {
  return (
    <>
      <Block id="run-row-ok">
        <RunRow status="ok" parts={RUN_PARTS} facts={RUN_FACTS} links={[RUN_TRAJECTORY]} />
      </Block>
      <Block id="run-row-ok-open">
        <RunRow
          status="ok"
          parts={RUN_PARTS}
          facts={RUN_FACTS}
          links={[RUN_TRAJECTORY]}
          defaultOpen
        />
      </Block>
      <Block id="run-row-failed">
        <RunRow
          status="failed"
          parts={["deepseek-flash", "3.7s"]}
          error={{
            summary: "模型供应商认证失败。",
            detail: "401 Unauthorized: Authentication Fails, Your api key is invalid",
          }}
          onRetry={noop}
          links={[{ label: "去配置模型服务", href: "/admin/capabilities/models" }, RUN_TRAJECTORY]}
        />
      </Block>
      <Block id="run-row-warning">
        <RunRow
          status="warning"
          label="项目 · core"
          parts={[]}
          statusText="上下文未加载"
          detailsLabel="项目上下文"
          defaultOpen
          links={[
            { label: "查看设备", href: "/devices/e1" },
            { label: "新建自由对话", href: "/" },
          ]}
        >
          <Text variant="prose">未能读取项目目录，本轮未加载项目指令和技能。</Text>
          <Text variant="small" tone="muted" pre>
            /Users/grant/Capybara/core
          </Text>
        </RunRow>
      </Block>
      <Block id="run-row-stopped">
        <RunRow
          status="stopped"
          parts={RUN_PARTS}
          statusText="已停止 · 你 14:03"
          facts={RUN_FACTS}
          links={[RUN_TRAJECTORY]}
        />
      </Block>
      <Block id="run-row-stopped-person">
        <RunRow
          status="stopped"
          parts={RUN_PARTS}
          statusText={
            <>
              已停止 · <PersonName name="Lin" avatarUrl={null} size={16} /> 14:03
            </>
          }
          facts={RUN_FACTS}
          links={[RUN_TRAJECTORY]}
        />
      </Block>
    </>
  );
}

// ── Working line ────────────────────────────────────────────────────────────

function workingLineBlocks(): ReactNode {
  return (
    <>
      <Block id="working-line-default">
        <WorkingLine />
      </Block>
      <Block id="working-line-reduced-motion">
        <WorkingLine still />
      </Block>
      <FixtureBrand>
        <Block id="working-line-branded">
          <WorkingLine still />
        </Block>
      </FixtureBrand>
    </>
  );
}

// ── New conversation: greeting, agents row (quick actions: in the composer) ──

const NC = NEW_CONVERSATION_FIXTURE;

/** The fixture's agents as the row takes them. */
export const NEW_CONVERSATION_AGENTS: AgentRowItem[] = NC.agents.map((a) => ({
  id: a.id,
  name: a.name,
  description: a.description,
  avatar: a.preset ? { kind: "preset", id: a.preset } : null,
}));

function greetingBlocks(): ReactNode {
  return (
    <>
      <Block id="greeting-default">
        <Greeting text={NC.greeting} still />
      </Block>
      <Block id="greeting-placeholder">
        <Greeting />
      </Block>
      <FixtureBrand>
        <Block id="greeting-branded">
          <Greeting text={NC.greeting} still />
        </Block>
      </FixtureBrand>
    </>
  );
}

function agentRowBlocks(): ReactNode {
  return (
    <>
      <Block id="agent-row-default">
        <AgentRow
          agents={NEW_CONVERSATION_AGENTS}
          selected={NC.selected}
          recent={NC.recent}
          onSelect={noop}
        />
      </Block>
      <Block id="agent-row-panel">
        <AgentRow
          agents={NEW_CONVERSATION_AGENTS}
          selected={NC.selected}
          recent={NC.recent}
          onSelect={noop}
          referenceOpen
        />
      </Block>
      <Block id="agent-row-no-match">
        <AgentPanel
          agents={NEW_CONVERSATION_AGENTS}
          recent={NC.recent}
          selected={NC.selected}
          onSelect={noop}
          onClose={noop}
          defaultQuery={NC.noMatch}
          inline
        />
      </Block>
    </>
  );
}

// ── Run divider ─────────────────────────────────────────────────────────────

function runDividerBlocks(): ReactNode {
  const D = DIVIDER_FIXTURE;
  const compacted = `较早的对话已压缩 · 节省 ${D.compacted.saved}`;
  return (
    <>
      <Block id="run-divider-stopped">
        <RunDivider kind="stopped" text={`已停止 · ${D.stopped.who} ${D.stopped.at}`} />
      </Block>
      <Block id="run-divider-failed">
        <RunDivider
          kind="failed"
          text={`运行失败：${D.failed.reason}`}
          action={{ onClick: noop }}
        />
      </Block>
      <Block id="run-divider-compacted">
        <RunDivider kind="compacted" text={compacted} action={{ onClick: noop, expanded: false }} />
      </Block>
      <Block id="run-divider-compacted-open">
        <RunDivider kind="compacted" text={compacted} action={{ onClick: noop, expanded: true }}>
          {D.compacted.summary}
        </RunDivider>
      </Block>
      <Block id="run-divider-fallback">
        <RunDivider
          kind="fallback"
          text={`所选模型 ${D.fallback.from} 已不可用，本条起改用智能体的模型 ${D.fallback.to}`}
        />
      </Block>
      <Block id="run-divider-notice">
        <RunDivider
          kind="notice"
          text="后台任务「启动开发服务器」失败 · 退出码 1"
          action={{ onClick: noop }}
        />
      </Block>
      {/* notice lines from outside a run (maintainer decision 2026-11-28): a person's model
          switch, a manual compaction's other outcomes, a sub-agent's report and finish in one */}
      <Block id="run-divider-notice-switched">
        <RunDivider kind="notice" text="已切换到 deepseek-v4，推理强度 高" />
      </Block>
      <Block id="run-divider-notice-compact-skipped">
        <RunDivider kind="notice" text="无需压缩 · 对话还很短" />
      </Block>
      <Block id="run-divider-notice-compact-failed">
        <RunDivider kind="notice" text="压缩失败：the model is unavailable" />
      </Block>
      <Block id="run-divider-notice-report-finished">
        <RunDivider
          kind="notice"
          text="扫描文档 交回报告并已完成"
          action={{ label: "查看", expanded: false, onClick: noop }}
        />
      </Block>
      <Block id="run-divider-hook-denied">
        <RunDivider
          kind="hook-denied"
          text={`运行被扩展「${D.hookDenied.extension}」拦截：${D.hookDenied.reason}`}
        />
      </Block>
    </>
  );
}

// ── Tools ───────────────────────────────────────────────────────────────────

/** A fixed clock, so running rows read the fixture's elapsed time. */
export const NOW = Date.UTC(2026, 9, 26, 6, 32, 12);

function fixtureDiff(t: FixtureTool, truncated = false): DiffData | undefined {
  const lines = t.diff;
  if (!lines || lines.length === 0) return undefined;
  const first = lines[0];
  return {
    hunks: [
      {
        oldStart: first?.old ?? 0,
        newStart: first?.new ?? 0,
        lines: lines.map((l) => ({ kind: l.kind, text: l.text })),
      },
    ],
    // a live tail (§6.16.10 Live): the last lines of a longer text, the earlier ones left out
    truncated: truncated || t.live?.totalLines !== undefined,
    ...(truncated
      ? { totalLines: 10_000 }
      : t.live?.totalLines !== undefined
        ? { totalLines: t.live.totalLines }
        : {}),
  };
}

/** A fixture call as the timeline builder hands it to the design components. */
export function toRow(
  t: FixtureTool,
  o: { truncated?: boolean; blockedBy?: string } = {},
): ToolRowData {
  const diff = fixtureDiff(t, o.truncated);
  const live = t.live
    ? {
        ...(t.live.gutter ? { gutter: t.live.gutter } : {}),
        ...(t.live.pending !== undefined ? { pending: t.live.pending } : {}),
        ...(t.live.preview ? { preview: true } : {}),
      }
    : undefined;
  const detail: NonNullable<ToolRowData["detail"]> = {
    ...(t.input ? { input: t.input } : {}),
    ...(live ? { live } : {}),
    ...(t.command ? { command: t.command } : {}),
    ...(t.output ? { output: t.output } : {}),
    ...(t.outputBytes ? { outputBytes: t.outputBytes, outputShownBytes: 4 * 1024 } : {}),
    ...(diff ? { diff } : {}),
    // result images: names only; an empty source draws the empty thumbnail (deterministic)
    ...(t.images ? { images: t.images.map((name) => ({ id: name, name, src: "" })) } : {}),
    ...(t.answers ? { answers: t.answers } : {}),
  };
  return {
    id: t.id,
    kind: t.kind,
    name: t.name,
    status: t.status,
    ...(t.progress ? { progress: t.progress } : {}),
    ...(t.waiting ? { waiting: t.waiting } : {}),
    ...(t.tool ? { tool: t.tool } : {}),
    ...(t.tooltip ? { tooltip: t.tooltip } : {}),
    ...(t.description ? { description: t.description } : {}),
    ...(t.keyArg ? { keyArg: t.keyArg } : {}),
    ...(t.keyArgGuess ? { keyArgGuess: true } : {}),
    ...(t.extra ? { extra: t.extra } : {}),
    ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
    ...(t.status === "running" ? { startedAt: NOW - 12_000 } : {}),
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
    ...(t.added !== undefined ? { added: t.added, removed: t.removed ?? 0 } : {}),
    ...(o.blockedBy ? { blockedBy: o.blockedBy } : t.error ? { error: t.error } : {}),
    ...(t.outsideSandbox ? { outsideSandbox: true } : {}),
    ...(t.autoGranted ? { autoGranted: t.autoGranted } : {}),
    ...(t.autoGrantedPort !== undefined ? { autoGrantedPort: t.autoGrantedPort } : {}),
    ...(t.approvedBy ? { approvedBy: t.approvedBy } : {}),
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
  };
}

const T = TOOL_FIXTURES;
const rows = (list: FixtureTool[]) => list.map((t) => toRow(t));
const pick = (list: FixtureTool[], i: number): FixtureTool => {
  const t = list[i];
  if (!t) throw new Error(`fixture ${i} missing`);
  return t;
};

/** A background `Bash` call (background Bash spec §5): "后台运行" and the link to its task. */
const BACKGROUND_ROW: ToolRowData = {
  id: "t_bg",
  kind: "command",
  name: "Bash",
  description: "启动开发服务器",
  extra: "后台运行",
  status: "done",
  durationMs: 300,
  detail: {
    command: "pnpm dev --port 3000",
    output: 'Started background task bt_abc234 ("启动开发服务器").',
  },
  link: { label: "查看「启动开发服务器」的输出", onOpen: noop },
};

function toolGroupBlocks(): ReactNode {
  return (
    <>
      <Block id="tool-group-single">
        <Stack gap={8}>
          {T.single.map((t) => (
            <ToolGroup key={t.id} rows={[toRow({ ...t, input: [["q", t.keyArg ?? ""]] })]} />
          ))}
        </Stack>
      </Block>
      <Block id="tool-group-running">
        <ToolGroup rows={rows(T.running)} now={NOW} />
      </Block>
      <Block id="tool-group-collapsed">
        <ToolGroup rows={rows(T.done)} />
      </Block>
      <Block id="tool-group-collapsed-failed">
        <ToolGroup rows={rows(T.doneFailed)} />
      </Block>
      <Block id="tool-group-one-object">
        <ToolGroup rows={rows(T.oneObject)} />
      </Block>
      <Block id="tool-group-expanded">
        <ToolGroup
          rows={rows(T.expanded)}
          open
          defaultOpenRows={["t_exp_conn", "t_exp_cmd"]}
          onCopy={noop}
        />
      </Block>
      <Block id="tool-group-edited">
        <ToolGroup rows={rows(T.diff)} />
      </Block>
      <Block id="tool-group-linked">
        <ToolGroup rows={[BACKGROUND_ROW]} />
      </Block>
    </>
  );
}

function RowBlock({
  id,
  row,
  open,
  force,
}: {
  id: string;
  row: ToolRowData;
  open?: boolean;
  force?: "hover" | "focus";
}) {
  return (
    <Block
      id={id}
      {...(force
        ? {
            force: {
              pseudo: force === "hover" ? ["hover"] : ["focus", "focus-visible"],
              selector: '[data-part="tool-row"]',
            },
          }
        : {})}
    >
      <ToolBox>
        <ToolRow row={row} open={open === true} onCopy={noop} onViewAll={noop} now={NOW} />
      </ToolBox>
    </Block>
  );
}

function toolRowBlocks(): ReactNode {
  const perm = toRow(pick(T.expanded, 2));
  return (
    <>
      <RowBlock id="tool-row-default" row={toRow(pick(T.expanded, 1))} />
      <RowBlock id="tool-row-hover" row={perm} force="hover" />
      <RowBlock id="tool-row-focus" row={perm} force="focus" />
      <RowBlock id="tool-row-running" row={toRow(pick(T.running, 2))} />
      <RowBlock id="tool-row-failed" row={toRow(pick(T.expanded, 3))} />
      <RowBlock id="tool-row-expanded-command" row={toRow(pick(T.expanded, 4))} open />
      <RowBlock id="tool-row-expanded-connector" row={toRow(pick(T.expanded, 1))} open />
      <RowBlock id="tool-row-expanded-failed" row={toRow(pick(T.expanded, 3))} open />
      <RowBlock id="tool-row-large-output" row={toRow(pick(T.largeOutput, 0))} open />
      <RowBlock id="tool-row-expanded-images" row={toRow(pick(T.images, 0))} open />
      <RowBlock
        id="tool-row-hook-denied"
        row={toRow(pick(T.hookDenied, 0), { blockedBy: "合规审查" })}
        open
      />
      <RowBlock id="tool-row-waiting" row={toRow(pick(T.waiting, 0))} />
      <RowBlock id="tool-row-expanded-question" row={toRow(pick(T.answered, 0))} open />
      <RowBlock id="tool-row-linked" row={BACKGROUND_ROW} />
      <RowBlock id="tool-row-exit-code" row={toRow(pick(T.exitCode, 0))} />
      <RowBlock id="tool-row-auto-granted" row={toRow(pick(T.autoGranted, 0))} />
      <RowBlock id="tool-row-auto-approved" row={toRow(pick(T.autoApproved, 0))} />
      <RowBlock id="tool-row-review-approved" row={toRow(pick(T.reviewApproved, 0))} />
      <div data-testid="long-result-key">
        <ToolResultFacts
          facts={[{ key: "message_identifier_".repeat(16), value: "9007199254740993" }]}
        />
      </div>
      <Block id="tool-row-result-facts">
        <ToolGroup rows={[toRow(pick(T.resultFacts, 0))]} />
      </Block>
      <RowBlock id="tool-row-streaming" row={toRow(pick(T.streaming, 0))} />
      <RowBlock id="tool-row-streaming-input" row={toRow(pick(T.streaming, 1))} />
      <RowBlock id="tool-row-streaming-guess" row={toRow(pick(T.streaming, 2))} />
    </>
  );
}

function diffBlockBlocks(): ReactNode {
  const t = pick(T.diff, 0);
  return (
    <>
      <Block id="diff-block-default">
        <ToolGroup rows={[toRow(t)]} open />
      </Block>
      <Block id="diff-block-truncated">
        <ToolGroup rows={[toRow(t, { truncated: true })]} open onViewAll={noop} />
      </Block>
      {/* the live forms (§6.16.10 Live), in TOOL_FIXTURES.live's order */}
      <Block id="diff-block-live">
        <ToolGroup rows={[toRow(pick(T.live, 0))]} open />
      </Block>
      <Block id="diff-block-live-writing">
        <ToolGroup rows={[toRow(pick(T.live, 1))]} open />
      </Block>
      <Block id="diff-block-live-edit">
        <ToolGroup rows={[toRow(pick(T.live, 2))]} open />
      </Block>
      <Block id="diff-block-live-cut">
        <ToolGroup rows={[toRow(pick(T.live, 3))]} open />
      </Block>
    </>
  );
}

// ── Human in the loop ───────────────────────────────────────────────────────

const H = HITL_FIXTURE;

function ApprovalPending({
  id,
  scopes,
  deny,
  summary,
}: {
  id: string;
  scopes: ("once" | "session" | "always")[];
  deny?: boolean;
  summary?: boolean;
}) {
  const A = H.approval;
  return (
    <Block
      id={id}
      {...(deny
        ? { force: { pseudo: ["focus-within"] as ForcedPseudo[], selector: '[data-part="input"]' } }
        : {})}
    >
      <ApprovalBlock
        tool={A.tool}
        toolKey={A.toolKey}
        input={Object.fromEntries(A.args)}
        scopes={scopes}
        policy={A.policy}
        {...(summary ? { summary: A.summary } : {})}
        state={{ kind: "pending" }}
        onApprove={noop}
        onDeny={noop}
        {...(deny ? { defaultDeny: { reason: A.denyReason } } : {})}
      />
    </Block>
  );
}

function approvalBlocks(): ReactNode {
  const W = H.decided;
  const A = H.approval;
  const SI = H.secureInput;
  return (
    <>
      <ApprovalPending id="approval-block-pending" scopes={A.scopes} />
      <ApprovalPending id="approval-block-pending-once" scopes={["once"]} />
      <ApprovalPending id="approval-block-pending-summary" scopes={A.scopes} summary />
      <ApprovalPending id="approval-block-deny-reason" scopes={A.scopes} deny />
      <Block id="approval-block-approved">
        <ApprovalBlock
          tool={W.approved.tool}
          toolKey={W.approved.toolKey}
          input={{}}
          scopes={A.scopes}
          state={{
            kind: "decided",
            decision: "approved",
            who: W.who,
            when: W.approved.at,
            scope: "once",
          }}
        />
      </Block>
      <Block id="approval-block-denied">
        <ApprovalBlock
          tool={W.denied.tool}
          toolKey={W.denied.toolKey}
          input={{}}
          scopes={A.scopes}
          state={{
            kind: "decided",
            decision: "denied",
            who: W.who,
            when: W.denied.at,
            reason: W.denied.reason,
          }}
        />
      </Block>
      {/* spec §6.16.11: the secure input request, pending and decided */}
      <Block id="approval-block-secure-input">
        <ApprovalBlock
          tool={A.tool}
          toolKey={A.toolKey}
          input={{}}
          scopes={["once"]}
          state={{ kind: "pending" }}
          secureInput={{
            target: SI.target,
            fields: SI.fields.map((f) => ({ ...f, value: "", onChange: noop })),
            onSubmit: noop,
            onCancel: noop,
          }}
        />
      </Block>
      {(["approved", "denied"] as const).map((decision) => (
        <Block
          key={decision}
          id={`approval-block-secure-input-${decision === "approved" ? "submitted" : "cancelled"}`}
        >
          <ApprovalBlock
            tool={A.tool}
            toolKey={A.toolKey}
            input={{}}
            scopes={["once"]}
            state={{ kind: "decided", decision, who: W.who, when: SI.at }}
            secureInput={{
              target: SI.target,
              fields: [],
              onSubmit: noop,
              onCancel: noop,
            }}
          />
        </Block>
      ))}
      {networkApprovalBlocks()}
      {commandApprovalBlocks()}
    </>
  );
}

/** Command asks with their details inside the card (spec §6.16.11, "Details inside the card"). */
function commandApprovalBlocks(): ReactNode {
  const X = H.command;
  const ask = (command: string, lead: string) => ({
    kind: "command" as const,
    command,
    reason: lead,
    lead,
  });
  return (
    <>
      <Block id="approval-block-command-escalation">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          command={ask(X.command, X.lead)}
          reason={{ text: X.reason }}
          workingRoot={X.workingRoot}
          scopeHints={{ once: X.hint }}
          notes={[X.note]}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      <Block id="approval-block-command-scope">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          command={ask(X.scopeCommand, X.scopeLead)}
          facts={X.facts}
          scopeHints={{ once: X.scopeHint }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      {/* a directory on a device with an owner: writable for the conversation once allowed */}
      <Block id="approval-block-directory-conversation">
        <ApprovalBlock
          tool="Write"
          toolKey="Write"
          input={{}}
          scopes={["once"]}
          command={{
            kind: "write",
            command: "Write",
            path: X.directory.file,
            reason: X.directory.lead,
            lead: X.directory.lead,
          }}
          facts={[{ label: X.facts[0]?.label ?? "", values: [X.directory.path] }]}
          scopeLabels={{ once: X.directory.allow }}
          scopeHints={{ once: X.directory.hint }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      {/* allowed: the directory is the conversation's, so the line never says "once" */}
      <Block id="approval-block-directory-conversation-allowed">
        <ApprovalBlock
          tool="Write"
          toolKey="Write"
          input={{}}
          scopes={["once"]}
          command={{
            kind: "write",
            command: "Write",
            path: X.directory.file,
            reason: X.directory.lead,
            lead: X.directory.lead,
            directoryScope: "conversation",
          }}
          state={{
            kind: "decided",
            decision: "approved",
            scope: "once",
            who: H.decided.who,
            when: X.at,
          }}
        />
      </Block>
      <Block id="approval-block-command-allowed">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          command={ask(X.command, X.lead)}
          decidedNote={X.decidedNote}
          state={{
            kind: "decided",
            decision: "approved",
            scope: "once",
            who: H.decided.who,
            when: X.at,
          }}
        />
      </Block>
    </>
  );
}

function networkApprovalBlocks(): ReactNode {
  const N = H.network;
  const W = H.decided;
  const one = { hosts: [N.host], command: N.command, description: N.description };
  const decided = (
    id: string,
    state: Omit<Extract<Parameters<typeof ApprovalBlock>[0]["state"], { kind: "decided" }>, "kind">,
  ) => (
    <Block id={id}>
      <ApprovalBlock
        tool="Bash"
        toolKey="Bash"
        input={{}}
        scopes={["once"]}
        network={one}
        state={{ kind: "decided", ...state }}
      />
    </Block>
  );
  return (
    <>
      <Block id="approval-block-network">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          network={one}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      <Block id="approval-block-network-hosts">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          network={{ hosts: N.hosts, command: N.command }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      <Block id="approval-block-network-once">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once"]}
          network={one}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      <Block id="approval-block-network-always">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["once", "always"]}
          network={{ ...one, appliesAt: "next-command" }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      <Block id="approval-block-network-list-only">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["always"]}
          network={{ ...one, appliesAt: "next-use" }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      {/* a private address of a device with an owner: allow on this device, or deny */}
      <Block id="approval-block-network-private">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["always"]}
          network={{
            hosts: [N.privateHost],
            command: N.privateCommand,
            appliesAt: "next-command",
            variant: "private",
          }}
          state={{ kind: "pending" }}
          onApprove={noop}
          onDeny={noop}
        />
      </Block>
      {/* a private address allowed by the person: remembered on the device */}
      <Block id="approval-block-network-private-allowed">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["always"]}
          network={{
            hosts: [N.privateHost],
            command: N.privateCommand,
            appliesAt: "next-command",
            variant: "private",
          }}
          state={{
            kind: "decided",
            decision: "approved",
            scope: "always",
            who: W.who,
            when: W.approved.at,
          }}
        />
      </Block>
      {/* a private address decided by the review model or Full access: this run only, never remembered */}
      <Block id="approval-block-network-private-once">
        <ApprovalBlock
          tool="Bash"
          toolKey="Bash"
          input={{}}
          scopes={["always"]}
          network={{
            hosts: [N.privateHost],
            command: N.privateCommand,
            appliesAt: "next-command",
            variant: "private",
          }}
          state={{
            kind: "decided",
            decision: "approved",
            scope: "once",
            who: "系统",
            when: W.approved.at,
          }}
        />
      </Block>
      {decided("approval-block-network-added", {
        decision: "approved",
        scope: "always",
        who: W.who,
        when: W.approved.at,
      })}
      {decided("approval-block-network-allowed", {
        decision: "approved",
        scope: "once",
        who: W.who,
        when: W.approved.at,
      })}
      {decided("approval-block-network-denied", {
        decision: "denied",
        who: W.who,
        when: W.denied.at,
        reason: W.denied.reason,
      })}
      {decided("approval-block-network-skipped", {
        decision: "skipped",
        who: W.who,
        when: W.denied.at,
      })}
    </>
  );
}

function networkFactsBlocks(): ReactNode {
  const N = H.network;
  return (
    <>
      <Block id="network-facts-org">
        <NetworkBlockedFacts hosts={[{ host: N.orgHost, layer: "org" }]} />
      </Block>
      <Block id="network-facts-address">
        <NetworkBlockedFacts hosts={[{ host: N.addressHost, layer: "address" }]} />
      </Block>
    </>
  );
}

function questionBlocks(): ReactNode {
  const Q = H.question;
  const field = {
    key: "category",
    label: Q.question,
    kind: "enum" as const,
    options: Q.options,
    allowOther: true,
  };
  return (
    <>
      <Block id="question-block-pending">
        <QuestionBlock
          title={Q.question}
          fields={[field]}
          state={{ kind: "pending" }}
          defaultDraft={{ category: Q.options[Q.selected] ?? "" }}
          onAnswer={noop}
          onSkip={noop}
        />
      </Block>
      <Block id="question-block-url">
        <QuestionBlock
          title={H.questionUrl.question}
          url={H.questionUrl.url}
          fields={[]}
          state={{ kind: "pending" }}
          onAnswer={noop}
          onSkip={noop}
        />
      </Block>
      <Block id="question-block-confirm">
        <QuestionBlock
          title={H.questionConfirm.title}
          body={H.questionConfirm.body}
          fields={[
            {
              key: "done",
              label: H.questionConfirm.yes,
              kind: "boolean",
              required: true,
              choices: [
                { value: true, label: H.questionConfirm.yes },
                { value: false, label: H.questionConfirm.no },
              ],
            },
          ]}
          action={{ label: H.questionConfirm.action, icon: "globe", onClick: noop }}
          state={{ kind: "pending" }}
          onAnswer={noop}
        />
      </Block>
      <Block id="question-block-answered">
        <QuestionBlock
          title={Q.question}
          fields={[field]}
          state={{
            kind: "answered",
            pairs: [[Q.question, H.decided.answered.answer]],
            who: H.decided.who,
          }}
        />
      </Block>
      <Block id="question-block-person">
        <QuestionBlock
          title={Q.question}
          fields={[field]}
          state={{
            kind: "answered",
            pairs: [[Q.question, H.decided.answered.answer]],
            who: PERSON_FIXTURE,
          }}
        />
      </Block>
      <Block id="question-block-skipped">
        <QuestionBlock
          title={Q.question}
          fields={[field]}
          state={{ kind: "skipped", who: H.decided.who }}
        />
      </Block>
      <Block id="question-block-cancelled">
        <QuestionBlock title={Q.question} fields={[field]} state={{ kind: "cancelled" }} />
      </Block>
      <Block id="question-block-cancelled-label">
        <QuestionBlock
          title={Q.question}
          fields={[field]}
          state={{ kind: "cancelled", label: "本轮已结束" }}
        />
      </Block>
      <Block id="question-block-expired">
        <QuestionBlock title={Q.question} fields={[field]} state={{ kind: "expired" }} />
      </Block>
    </>
  );
}

function connectBlocks(): ReactNode {
  const X = H.connect;
  return (
    <>
      <Block id="connect-block-pending">
        <ConnectBlock service={X.service} reason={X.reason} note={X.note} onConnect={noop} />
      </Block>
      <Block id="connect-block-closed">
        <ConnectBlock
          service={H.decided.connected.service}
          reason={X.reason}
          closed={{ who: H.decided.who, when: H.decided.connected.at }}
        />
      </Block>
    </>
  );
}

function QueueBlock({
  id,
  state,
}: {
  id: string;
  state: "default" | "hover" | "editing" | "paused";
}) {
  const force =
    state === "hover"
      ? {
          pseudo: ["hover"] as ForcedPseudo[],
          selector:
            '[data-part="queued-message"]:nth-child(2) [data-part="queued-actions"] > [data-part="button"]',
        }
      : state === "editing"
        ? { pseudo: ["focus-within"] as ForcedPseudo[], selector: '[data-part="textarea"]' }
        : undefined;
  return (
    <Block id={id} {...(force ? { force } : {})}>
      <Stack gap={8}>
        <UserBubble text={CONV_FIXTURE.user.second} />
        {QUEUE_FIXTURE.map((m, i) => (
          <QueuedMessage
            key={m.text}
            text={m.text}
            editing={state === "editing" && i === 0}
            paused={state === "paused"}
            onCopy={noop}
            onEdit={noop}
            onSave={noop}
            onCancelEdit={noop}
            onDelete={noop}
            onSendNow={noop}
          />
        ))}
        {state === "paused" ? <QueuePaused count={QUEUE_FIXTURE.length} onContinue={noop} /> : null}
      </Stack>
    </Block>
  );
}

function queuedBlocks(): ReactNode {
  return (
    <>
      <QueueBlock id="queued-message-default" state="default" />
      <QueueBlock id="queued-message-hover" state="hover" />
      <QueueBlock id="queued-message-editing" state="editing" />
      <QueueBlock id="queued-message-paused" state="paused" />
    </>
  );
}

// ── Files ───────────────────────────────────────────────────────────────────

const FI = FILE_FIXTURE;

/** "48 KB" / "2.4 MB" → bytes, so the components format the fixture sizes themselves. */
export function bytes(size: string): number {
  const m = /^([\d.]+)\s*(B|KB|MB|GB)$/.exec(size.trim());
  if (!m) return 0;
  const unit = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[m[2] as "B" | "KB" | "MB" | "GB"];
  return Math.round(Number(m[1]) * unit);
}

const output = (f: FixtureFile & { removed?: boolean; reason?: string }) => ({
  id: f.id,
  name: f.name,
  contentType: "",
  size: bytes(f.size),
  ...(f.removed ? { removed: { reason: f.reason ?? "" } } : {}),
});

function CardBlock({
  id,
  file,
  force,
}: {
  id: string;
  file: FixtureFile & { removed?: boolean; reason?: string };
  force?: "hover" | "focus";
}) {
  const o = output(file);
  return (
    <Block
      id={id}
      {...(force
        ? {
            force: {
              pseudo: (force === "hover"
                ? ["hover"]
                : ["focus", "focus-visible"]) as ForcedPseudo[],
              selector: '[data-part="file-card"]',
            },
          }
        : {})}
    >
      <FileCard
        name={o.name}
        contentType={o.contentType}
        size={o.size}
        {...(o.removed ? { removed: o.removed } : {})}
        onOpen={noop}
      />
    </Block>
  );
}

function fileCardBlocks(): ReactNode {
  return (
    <>
      <CardBlock id="file-card-default" file={FI.outputs[0] as FixtureFile} />
      <CardBlock id="file-card-hover" file={FI.outputs[0] as FixtureFile} force="hover" />
      <CardBlock id="file-card-focus" file={FI.outputs[0] as FixtureFile} force="focus" />
      <CardBlock id="file-card-long-name" file={FI.outputs[1] as FixtureFile} />
      <CardBlock id="file-card-removed" file={FI.removed} />
    </>
  );
}

/** The inline image frame: `layout.inline-image` (360) at 16:9, a 1280 × 720 bitmap. */
function ChartOutput({ id, hover }: { id: string; hover?: boolean }) {
  const src = useChartImage(360, 202.5, 1280 / 360);
  return (
    <Block
      id={id}
      {...(hover
        ? {
            force: {
              pseudo: ["hover"] as ForcedPseudo[],
              selector: '[data-part="image-frame"]',
            },
          }
        : {})}
    >
      {src ? (
        <ImageOutput
          src={src}
          name={FI.image.name}
          size={bytes(FI.image.size)}
          onOpen={noop}
          onDownload={noop}
        />
      ) : (
        <RefPending />
      )}
    </Block>
  );
}

/** A wide placeholder above the delivered 16:9 image of the same call. */
function GeneratingWide({ id }: { id: string }) {
  const src = useChartImage(360, 202.5, 1280 / 360);
  return (
    <Block id={id}>
      <Stack gap={8}>
        <ImagePlaceholder ratio={FI.generating.wide.ratio} index={0} count={1} />
        {src ? (
          <ImageOutput
            src={src}
            name={FI.image.name}
            size={bytes(FI.image.size)}
            ratio="16:9"
            onOpen={noop}
            onDownload={noop}
          />
        ) : (
          <RefPending />
        )}
      </Stack>
    </Block>
  );
}

function fileOutputsBlocks(): ReactNode {
  return (
    <>
      <Block id="file-outputs-two">
        <FileOutputs files={FI.outputs.map(output)} onOpen={noop} />
      </Block>
      <Block id="file-outputs-more">
        <FileOutputs files={FI.many.map(output)} onOpen={noop} onMore={noop} />
      </Block>
      <ChartOutput id="file-outputs-image" />
      <ChartOutput id="file-outputs-image-hover" hover />
      <Block id="file-outputs-generating">
        <ImagePlaceholder ratio={FI.generating.ratio} index={0} count={1} />
      </Block>
      <Block id="file-outputs-generating-several">
        <Stack gap={8}>
          <ImagePlaceholder
            ratio={FI.generating.several.ratio}
            index={0}
            count={FI.generating.several.count}
          />
          <ImagePlaceholder
            ratio={FI.generating.several.ratio}
            index={1}
            count={FI.generating.several.count}
          />
        </Stack>
      </Block>
      <GeneratingWide id="file-outputs-generating-wide" />
      <Block id="file-outputs-text">
        <TextOutput
          name={FI.text.name}
          size={bytes(FI.text.size)}
          head={FI.text.head}
          onOpen={noop}
        />
      </Block>
    </>
  );
}

function StripBlock({ id, index }: { id: string; index: number }) {
  const a = FI.attachments[index];
  if (!a) throw new Error(`attachment ${index} missing`);
  // The reference draws no remove button on uploading and rejected chips; the product passes
  // onRemove for rejected ones (spec §6.16.21), which adds the dense remove button.
  const removable = a.progress === undefined && a.error === undefined;
  return (
    <Block id={id}>
      <ComposerFrame>
        <AttachmentStrip
          items={[
            {
              id: a.name,
              kind: a.kind,
              name: a.name,
              size: bytes(a.size),
              ...(a.progress !== undefined ? { progress: a.progress / 100 } : {}),
              ...(a.error !== undefined ? { error: a.error } : {}),
              ...(removable ? { onRemove: noop } : {}),
            },
          ]}
        />
        <ComposerEditor
          segments={["帮我对一下这几个文件"]}
          onChange={noop}
          onSubmit={noop}
          placeholder=""
          disabled
        />
      </ComposerFrame>
    </Block>
  );
}

/** Referenced conversations in the strip (§6.16.21): a short and a long title, or one refused. */
function ConversationStripBlock({ id, refused }: { id: string; refused?: boolean }) {
  const R = CONVERSATION_REF_FIXTURE;
  const refs = refused ? [R.refused.ref] : [R.refs[0], R.long].filter((r) => r !== undefined);
  return (
    <Block id={id}>
      <ComposerFrame>
        <AttachmentStrip
          items={refs.map((r) => ({
            id: r.id,
            kind: "conversation" as const,
            name: r.title,
            ...(refused ? { error: R.refused.error } : {}),
            onRemove: noop,
          }))}
        />
        <ComposerEditor
          segments={[R.message]}
          onChange={noop}
          onSubmit={noop}
          placeholder=""
          disabled
        />
      </ComposerFrame>
    </Block>
  );
}

function attachmentStripBlocks(): ReactNode {
  return (
    <>
      <StripBlock id="attachment-strip-image" index={0} />
      <StripBlock id="attachment-strip-file" index={1} />
      <StripBlock id="attachment-strip-uploading" index={2} />
      <StripBlock id="attachment-strip-rejected" index={3} />
      <ConversationStripBlock id="attachment-strip-conversation" />
      <ConversationStripBlock id="attachment-strip-conversation-refused" refused />
    </>
  );
}

/** The CSV fixture as text: ten shown rows plus four more, so the count line reads 10 of 14. */
export function csvText(): string {
  const quote = (c: string) => (/[",\n]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c);
  const extra = [
    ["09-30", "示例服务 年费", "USD", "−120.00", "跨月"],
    ["09-30", "示例银行 手续费", "HKD", "−8.00", "未入账"],
    ["09-30", "示例供应商 F", "USD", "−300.00", "发票号缺失"],
    ["09-30", "示例供应商 G", "EUR", "−75.00", "映射表重复行"],
  ];
  return [...PANEL_FIXTURE.csvRows, ...extra].map((r) => r.map(quote).join(",")).join("\n");
}

function PreviewBlock({
  id,
  file,
  state = "ready",
  share,
  children,
}: {
  id: string;
  file: FixtureFile;
  state?: "ready" | "failed";
  /** The Share action (§6.16.22): offered, or offered with the shared marker. */
  share?: "unshared" | "shared";
  children: ReactNode;
}) {
  return (
    <RefBlock id={id} width={560} height={520}>
      <FilePreviewFrame
        header={{
          badge: file.type,
          name: file.name,
          version: `v${file.version ?? 1} · ${FI.updated}`,
          files: FI.many.map((f) => ({ id: f.id, name: f.name })),
          current: file.id,
          onSwitch: noop,
          ...(share ? { onShare: noop, shared: share === "shared" } : {}),
          onDownload: noop,
          onFullscreen: noop,
          onClose: noop,
        }}
        state={state}
        {...(state === "failed"
          ? { failure: { name: "预览", reason: "预览扩展 10 秒内没有响应" }, onRetry: noop }
          : {})}
      >
        {children}
      </FilePreviewFrame>
    </RefBlock>
  );
}

function ChartPreview() {
  // The body below the 48 header, less the image's space.4 margins: 528 × 440 at 2x.
  const src = useChartImage(528, 440, 2);
  return src ? <ImagePreview src={src} name={FI.image.name} /> : <RefPending />;
}

function filePreviewBlocks(): ReactNode {
  const pdf = FI.many[2] as FixtureFile;
  return (
    <>
      <PreviewBlock id="file-preview-image" file={FI.image}>
        <ChartPreview />
      </PreviewBlock>
      <PreviewBlock id="file-preview-text" file={FI.many[4] as FixtureFile}>
        <TextPreview text={FI.textPreview} truncated={false} />
      </PreviewBlock>
      <PreviewBlock id="file-preview-markdown" file={FI.text}>
        <MarkdownPreview text={FI.markdownPreview} />
      </PreviewBlock>
      <PreviewBlock id="file-preview-csv" file={FI.many[1] as FixtureFile}>
        <CsvPreview text={csvText()} delimiter="," maxRows={10} />
      </PreviewBlock>
      <PreviewBlock id="file-preview-none" file={pdf}>
        <NoPreview name={pdf.name} contentType="" size={bytes(pdf.size)} onDownload={noop} />
      </PreviewBlock>
      <PreviewBlock id="file-preview-failed" file={pdf} state="failed">
        <NoPreview
          name={pdf.name}
          contentType=""
          size={bytes(pdf.size)}
          hint={false}
          onDownload={noop}
        />
      </PreviewBlock>
      <PreviewBlock id="file-preview-unshared" file={FI.text} share="unshared">
        <MarkdownPreview text={FI.markdownPreview} />
      </PreviewBlock>
      <PreviewBlock id="file-preview-shared" file={FI.text} share="shared">
        <MarkdownPreview text={FI.markdownPreview} />
      </PreviewBlock>
    </>
  );
}

export const CONVERSATION_BLOCKS = {
  prose: proseBlocks,
  "thinking-row": thinkingRowBlocks,
  "user-bubble": userBubbleBlocks,
  "run-divider": runDividerBlocks,
  "run-row": runRowBlocks,
  "working-line": workingLineBlocks,
  greeting: greetingBlocks,
  "agent-row": agentRowBlocks,
  "tool-group": toolGroupBlocks,
  "tool-row": toolRowBlocks,
  "diff-block": diffBlockBlocks,
  "approval-block": approvalBlocks,
  "network-facts": networkFactsBlocks,
  "question-block": questionBlocks,
  "connect-block": connectBlocks,
  "queued-message": queuedBlocks,
  "file-card": fileCardBlocks,
  "file-outputs": fileOutputsBlocks,
  "attachment-strip": attachmentStripBlocks,
  "file-preview": filePreviewBlocks,
} as const;
