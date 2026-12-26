"use client";

import {
  AgentDetail,
  type AgentMapBackground,
  AgentMapDialog,
  type AgentMapNode,
  AgentMapTree,
  AgentRow,
  AgentsChip,
  type AgentToolCallRow,
  AppShell,
  AttachmentStrip,
  type BackgroundItem,
  type BackgroundTaskItem,
  BackgroundTaskRow,
  BackgroundTasks,
  Button,
  CommandPalette,
  ComposerBox,
  type ComposerBoxProps,
  ComposerMenu,
  type ComposerMenuGroup,
  type ComposerMenuProps,
  ComposerOptions,
  type ComposerPlace,
  ComposerPlaceChip,
  ContextSection,
  ConversationPage,
  type ConversationPageProps,
  CsvPreview,
  ErrorDetail,
  FileCard,
  FilesSection,
  Greeting,
  Icon,
  IconButton,
  InlineCard,
  type ModeMenuProps,
  PanelTabs,
  PendingActions,
  type PickerProps,
  ProcessBlock,
  type ProcessBlockProps,
  ProjectFilePicker,
  type ProjectFilePickerProps,
  PropertiesPanel,
  PropertySection,
  Prose,
  QuickActions,
  type RailRow,
  RailSection,
  RailStep,
  RailText,
  ReferenceBoard,
  RightPanel,
  type RightPanelSwitcher,
  SkeletonBars,
  Spinner,
  SubagentGroup,
  type SubagentRowData,
  SubagentTask,
  TaskList,
  TaskOutputPanel,
  ThinkingRow,
  TitleBar,
  type TitleBarPanel,
  type TitleBarProps,
  ToolGroup,
  type ToolRowData,
  TranscriptFrame,
  UserBubble,
  untitledLabel,
  useComposerMenu,
  useDesignLocale,
} from "@capybara-hq/design";
import {
  AGENT_MAP_FIXTURE,
  AGENTS_CHIP_FIXTURE,
  COMPOSER_MENU_FIXTURE,
  CONV_COPY,
  CONV_FIXTURE,
  DEVICE_FIXTURE,
  FILE_FIXTURE,
  type FixtureComposerMenuGroup,
  type FixtureFile,
  type FixtureSubagent,
  LONG_MODELS_FIXTURE,
  MODE_MENU_FIXTURE,
  NEW_CONVERSATION_FIXTURE,
  PANEL_FIXTURE,
  PERMISSION_FIXTURE,
  PICKER_UNAVAILABLE_FIXTURE,
  PROJECT_FILES_FIXTURE,
  PROJECT_FIXTURE,
  PROSE_FIXTURE,
  SKILL_FIXTURE,
  SUBAGENT_FIXTURE,
  SUGGESTION_FIXTURE,
  TOOL_FIXTURES,
} from "@capybara-hq/design/fixtures";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { FormError } from "../../components/form-error";
import { replaceAddress } from "../../lib/address";
import { Block, bytes, csvText, NEW_CONVERSATION_AGENTS, NOW, toRow } from "./conversation-blocks";
import { COMMANDS } from "./fixtures";
import { RefBlock, RefPending } from "./ref-block";
import { sidebarProps } from "./shell-fixture";

// The conversation-page frames of the reference set (docs/design/reference/src/conversation.js):
// sub-agent groups, the title bar, the composer and its pickers, inline cards, property sections,
// the right panel and the ConversationPage template, from the shared fixtures.

const noop = () => {};
const C = CONV_FIXTURE;
const K = CONV_COPY;
const PU = PICKER_UNAVAILABLE_FIXTURE;
const S = SUBAGENT_FIXTURE;
const P = PANEL_FIXTURE;
const FI = FILE_FIXTURE;
const T = TOOL_FIXTURES;

/** "2分28秒" / "48 秒" → ms. */
function ms(d: string): number {
  const m = d.match(/(\d+)\s*分/);
  const s = d.match(/(\d+)\s*秒/);
  return ((m ? Number(m[1]) * 60 : 0) + (s ? Number(s[1]) : 0)) * 1000;
}

/** "10-26T14:32" wall-clock start of the untitled conversation, the same anywhere. */
function wallClock(iso: string): Date {
  const [y, mo, d, h, mi] = (iso.match(/\d+/g) ?? []).map(Number);
  return new Date(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0);
}

// ── Sub-agents ──────────────────────────────────────────────────────────────

const running = (f: FixtureSubagent): SubagentRowData => ({
  id: f.id,
  agentType: f.agentType,
  description: f.description,
  prompt: f.prompt,
  ...(f.current !== undefined ? { current: f.current } : {}),
  status: "running",
  toolCalls: f.toolCalls,
  startedAt: NOW - ms(f.duration),
});

/**
 * Finished rows laid out so each row's duration is the fixture's and the group spans
 * `S.totals.duration` (from the first start to the last finish).
 */
function finished(): SubagentRowData[] {
  const span = ms(S.totals.duration);
  const t0 = NOW - span;
  return S.done.map((f, i) => {
    const d = ms(f.duration);
    const start = i === S.done.length - 1 ? t0 + span - d : t0 + i * 1000;
    return {
      id: f.id,
      agentType: f.agentType,
      description: f.description,
      prompt: f.prompt,
      status: f.status === "failed" ? "failed" : "completed",
      toolCalls: f.toolCalls,
      tokens: f.tokens,
      startedAt: start,
      finishedAt: start + d,
    };
  });
}

function subagentGroupBlocks(): ReactNode {
  return (
    <>
      <Block id="subagent-group-running">
        <SubagentGroup rows={S.running.map(running)} onOpen={noop} />
      </Block>
      <Block id="subagent-group-waiting">
        <SubagentGroup
          rows={S.running.map((f) => ({ ...running(f), status: "waiting", waiting: "approval" }))}
          onOpen={noop}
        />
      </Block>
      <Block id="subagent-group-done">
        <SubagentGroup rows={finished()} onOpen={noop} />
      </Block>
      <Block id="subagent-group-failed">
        <SubagentGroup rows={finished()} onOpen={noop} defaultOpen />
      </Block>
      <Block id="subagent-group-stopped">
        <SubagentGroup
          rows={finished().map((r, i) => (i === 1 ? { ...r, status: "aborted" } : r))}
          onOpen={noop}
          defaultOpen
        />
      </Block>
      <Block id="subagent-group-limit">
        <SubagentGroup
          rows={finished().map((r, i) => (i === 1 ? { ...r, status: "limit" } : r))}
          onOpen={noop}
          defaultOpen
        />
      </Block>
      <Block id="subagent-group-expanded">
        <SubagentGroup
          rows={finished()}
          onOpen={noop}
          defaultOpen
          defaultExpanded={[S.done[0]?.id ?? ""]}
        />
      </Block>
      <Block id="subagent-group-map-link">
        <SubagentGroup rows={S.running.map(running)} onOpen={noop} onOpenMap={noop} />
      </Block>
    </>
  );
}

// ── Agent map ───────────────────────────────────────────────────────────────

const AM = AGENT_MAP_FIXTURE;

const agentMapBackground: AgentMapBackground[] = AM.background.map((b) => ({
  kind: "task",
  id: b.id,
  description: b.description,
  status: b.status,
  startedAt: NOW - b.durationMs,
  ...(b.status === "running" ? {} : { finishedAt: NOW }),
}));

const AD = AM.detail;
const agentMapSelected = AM.root.children.find((c) => c.id === AM.selected) as AgentMapNode;
const agentMapCalls: AgentToolCallRow[] = AD.toolCalls.map((c) => ({
  id: c.id,
  tool: c.tool,
  summary: c.summary,
  running: c.running,
  ...(c.durationMs !== undefined ? { startedAt: NOW - c.durationMs } : {}),
  ...(c.range !== undefined ? { range: c.range } : {}),
}));
const agentMapDetailBackground: AgentMapBackground[] = AD.background.map((b) => ({
  kind: "task",
  id: b.id,
  description: b.description,
  status: b.status,
  startedAt: NOW - b.durationMs,
}));

function AgentMapDetailBlock({ finished, stopping }: { finished?: boolean; stopping?: boolean }) {
  const node: AgentMapNode = finished
    ? { ...agentMapSelected, status: "completed" }
    : agentMapSelected;
  const calls = finished ? agentMapCalls.map((c) => ({ ...c, running: false })) : agentMapCalls;
  return (
    <AgentMapDialog open inline onOpenChange={noop} level="detail">
      <AgentDetail
        node={node}
        agentType={AD.agentType}
        spawnedBy={AD.spawnedBy}
        latestText={AD.latestText}
        task={AD.task}
        background={agentMapDetailBackground}
        onOpenTask={noop}
        toolCalls={calls}
        onBack={noop}
        onClose={noop}
        onOpenParent={noop}
        onOpenTranscript={noop}
        {...(finished || stopping ? {} : { onStop: noop })}
        {...(stopping ? { stopping: true } : {})}
        now={NOW}
      />
    </AgentMapDialog>
  );
}

/** Level 3's thread: the conversation's own components, as the transcript builds them. */
function agentMapThread(): ReactNode {
  return (
    <>
      <UserBubble text={AD.task} />
      <Prose markdown="先读一季度的说明文件和发票目录。" />
      <ToolGroup
        rows={[
          { id: "tx1", kind: "read", name: "Read", keyArg: "finance/q1/README.md", status: "done" },
          {
            id: "tx2",
            kind: "command",
            name: "Bash",
            description: "列出一季度发票文件",
            status: "done",
          },
        ]}
      />
      <UserBubble text={AD.message} sender={AD.spawnedBy.label} />
      <Prose markdown="收到，只核对三月份的付款流水。" />
      <ToolGroup
        rows={[
          {
            id: "tx3",
            kind: "command",
            name: "Bash",
            description: "运行核对脚本",
            status: "running",
            startedAt: NOW - 12_000,
          },
        ]}
        now={NOW}
      />
    </>
  );
}

function DeepAgentMap() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  function child(depth: number): AgentMapNode {
    return {
      ...agentMapSelected,
      id: String(depth),
      description: AM.root.description.repeat(6),
      model: agentMapSelected.model.repeat(4),
      action: agentMapSelected.description.repeat(8),
      durationMs: 98_765_432,
      tokens: 123_456_789,
      children: depth < 5 ? [child(depth + 1)] : [],
    };
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>{AM.root.description}</Button>
      <AgentMapDialog open={open} onOpenChange={setOpen} level="tree">
        <AgentMapTree
          root={{ ...AM.root, children: [child(1)] }}
          background={[]}
          selectedId={selected}
          onOpen={setSelected}
          now={NOW}
        />
      </AgentMapDialog>
    </>
  );
}

/** Exercise the same disclosure as the interactive detail. Keep it usable after hydration. */
function ChildTaskDetail() {
  const [pending, setPending] = useState(true);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const toggle = document.querySelectorAll<HTMLButtonElement>(
        '[data-ref-block="agent-map-child-task"] [data-part="agent-section-head"]',
      )[1];
      if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
      setPending(false);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <>
      <AgentMapDetailBlock />
      {pending ? <RefPending /> : null}
    </>
  );
}

function agentMapBlocks(): ReactNode {
  return (
    <>
      <DeepAgentMap />
      <RefBlock id="agent-map-tree" width={786} height={600} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <AgentMapTree
            root={AM.root}
            background={agentMapBackground}
            onOpenTask={noop}
            selectedId={AM.selected}
            onOpen={noop}
            now={NOW}
          />
        </AgentMapDialog>
      </RefBlock>
      <RefBlock id="agent-map-agents" width={786} height={600} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <AgentMapTree
            root={AM.root}
            background={[]}
            selectedId={AM.selected}
            onOpen={noop}
            now={NOW}
          />
        </AgentMapDialog>
      </RefBlock>
      <RefBlock id="agent-map-empty" width={786} height={190} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <AgentMapTree
            root={{ ...AM.root, children: [], tokens: 0 }}
            unstarted
            background={[]}
            onOpen={noop}
            now={NOW}
          />
        </AgentMapDialog>
      </RefBlock>
      <RefBlock id="agent-map-tasks" width={786} height={300} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <AgentMapTree
            root={{ ...AM.root, children: [], status: "completed" }}
            background={agentMapBackground}
            onOpenTask={noop}
            onOpen={noop}
            now={NOW}
          />
        </AgentMapDialog>
      </RefBlock>
      {/* the page's own loading bars and error line, in the tree level's padded body */}
      <RefBlock id="agent-map-loading" width={786} height={200} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <SkeletonBars />
        </AgentMapDialog>
      </RefBlock>
      <RefBlock id="agent-map-failed" width={786} height={140} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="tree">
          <FormError message="智能体图加载失败。" />
        </AgentMapDialog>
      </RefBlock>
      <RefBlock id="agent-map-detail" width={786} height={632} pad>
        <AgentMapDetailBlock />
      </RefBlock>
      <RefBlock id="agent-map-child-task" width={786} height={680} pad>
        <ChildTaskDetail />
      </RefBlock>
      <RefBlock id="agent-map-finished" width={786} height={632} pad>
        <AgentMapDetailBlock finished />
      </RefBlock>
      <RefBlock id="agent-map-stopping" width={786} height={632} pad>
        <AgentMapDetailBlock stopping />
      </RefBlock>
      <RefBlock id="agent-map-transcript" width={786} height={672} pad>
        <AgentMapDialog open inline onOpenChange={noop} level="transcript">
          <TranscriptFrame
            node={agentMapSelected}
            agentType={AD.agentType}
            spawnedBy={AD.spawnedBy}
            onOpenParent={noop}
            contextPercent={AD.contextPercent}
            onBack={noop}
            onClose={noop}
            onStop={noop}
          >
            {agentMapThread()}
          </TranscriptFrame>
        </AgentMapDialog>
      </RefBlock>
    </>
  );
}

// ── Title bar ───────────────────────────────────────────────────────────────

function titleBarProps(o: { pressed?: string; title?: string | null } = {}): TitleBarProps {
  const base: TitleBarPanel[] = [
    { id: "files", label: K.files, icon: "file-text", pressed: false, onOpen: noop },
    { id: "todo", label: "待办", icon: "list-checks", pressed: false, onOpen: noop },
    { id: "board", label: "任务看板", icon: "extension", pressed: false, onOpen: noop },
  ];
  const panels = base.map((p) => ({ ...p, pressed: p.id === o.pressed }));
  return {
    title: o.title === undefined ? C.title : o.title,
    untitled: "",
    menu: [
      { id: "rename", label: K.rename, icon: "square-pen", onSelect: noop },
      { id: "copy", label: K.copyLink, icon: "link", onSelect: noop },
      "separator",
      { id: "delete", label: K.delete, icon: "trash-2", tone: "fail", onSelect: noop },
    ],
    properties: { pressed: o.pressed === "properties", onToggle: noop },
    panels,
  };
}

function UntitledBar() {
  const locale = useDesignLocale();
  return (
    <TitleBar
      {...titleBarProps({ title: null })}
      untitled={untitledLabel(wallClock(C.untitledAt), locale)}
    />
  );
}

function titleBarBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="title-bar-default" width={760}>
        <TitleBar {...titleBarProps()} />
      </RefBlock>
      <RefBlock id="title-bar-untitled" width={760}>
        <UntitledBar />
      </RefBlock>
      <RefBlock id="title-bar-rename-menu" width={760} height={200}>
        <TitleBar {...titleBarProps()} reference={{ titleMenu: true }} />
      </RefBlock>
      <RefBlock id="title-bar-panel-active" width={760}>
        <TitleBar {...titleBarProps({ pressed: "files" })} />
      </RefBlock>
      <RefBlock id="title-bar-overflow" width={760} height={200}>
        <TitleBar {...titleBarProps()} reference={{ visiblePanels: 1, moreMenu: true }} />
      </RefBlock>
      <RefBlock id="title-bar-long-title" width={760}>
        <TitleBar {...titleBarProps({ title: C.longTitle })} />
      </RefBlock>
      {/* Phones: measured in a 390 window, 40 px tap targets (spec §6.16.1, §9.3). */}
      <RefBlock id="title-bar-narrow" width={390}>
        <TitleBar {...titleBarProps()} />
      </RefBlock>
    </>
  );
}

// ── Composer and pickers ────────────────────────────────────────────────────

type ComposerState =
  | "idle"
  | "new"
  | "running"
  | "attachments"
  | "focus"
  | "no-effort"
  | "skill"
  | "device"
  | "device-locked";

function modelLabel(provider: string, id: string): string {
  return (
    C.models.find((g) => g.provider === provider)?.models.find((m) => m.id === id)?.label ?? id
  );
}

/** A picker menu drawn open: `model-effort` is the model menu with the effort's segments. */
type OpenMenu = "agent" | "model" | "model-effort" | "long" | "permission" | "unavailable";

function pickers(state: ComposerState, open?: OpenMenu) {
  const model = state === "no-effort" ? C.noEffortModel : C.selected;
  const agent: PickerProps = {
    label: K.agent,
    value: C.agent.name,
    groups: [
      { items: C.agents.map((a) => ({ id: a.id, label: a.name, checked: a.id === C.agent.id })) },
    ],
    note: K.agentLocked,
    onPick: noop,
    referenceOpen: open === "agent",
  };
  const long = LONG_MODELS_FIXTURE;
  const longPicker: PickerProps = {
    label: K.model,
    value:
      long.groups.flatMap((g) => g.models).find((m) => m.id === long.selected)?.label ??
      long.selected,
    groups: long.groups.map((g) => ({
      label: g.label,
      items: g.models.map((m) => ({ id: m.id, label: m.label, checked: m.id === long.selected })),
    })),
    note: K.modelHint,
    onPick: noop,
    referenceOpen: true,
  };
  const modelPicker: PickerProps =
    open === "long"
      ? longPicker
      : {
          label: K.model,
          value: modelLabel(model.provider, model.model),
          groups: C.models.map((g, gi) => ({
            label: g.label,
            items: g.models.map((m, mi) => ({
              id: `${g.provider}/${m.id}`,
              label: m.label,
              ...(gi === 0 && mi === 0 ? { tag: "智能体默认" } : {}),
              checked: g.provider === model.provider && m.id === model.model,
            })),
            // the unavailable state: the provider's models off in the org, after its choices
            ...(open === "unavailable" && g.provider === PU.provider
              ? {
                  unavailable: PU.rows.map((r) => ({
                    id: r.id,
                    label: r.label,
                    status: r.status,
                    ...(r.action !== undefined
                      ? { action: { label: r.action, onSelect: noop } }
                      : {}),
                  })),
                }
              : {}),
          })),
          note: K.modelHint,
          onPick: noop,
          referenceOpen: open === "model" || open === "model-effort" || open === "unavailable",
        };
  const efforts = C.models[0]?.models[0]?.efforts ?? [];
  const effort: PickerProps = {
    label: K.effort,
    value: C.effortLabels[C.selected.effort] ?? C.selected.effort,
    groups: [
      {
        items: efforts.map((e) => ({
          id: e,
          label: C.effortLabels[e] ?? e,
          checked: e === C.selected.effort,
        })),
      },
    ],
    note: K.modelHint,
    onPick: noop,
  };
  // the agent picker only in a new conversation: after the first message the title bar's path
  // names the agent (issue U)
  const agentPart = state === "new" || state === "device" ? { agent } : {};
  // the device picker between the agent and the model; locked after the first message
  const devicePart =
    state === "device" || state === "device-locked"
      ? {
          device: {
            label: K.device,
            value: DEVICE_FIXTURE.items.find((i) => i.id === DEVICE_FIXTURE.selected)
              ?.label as string,
            ...(state === "device-locked" ? { locked: { hint: K.deviceLocked } } : {}),
            groups: [
              {
                items: DEVICE_FIXTURE.items.map((i) => ({
                  ...i,
                  checked: i.id === DEVICE_FIXTURE.selected,
                })),
              },
            ],
            onPick: noop,
          } satisfies PickerProps,
        }
      : {};
  // the permission picker (§6.16.3 state permission) after the device: described rows
  const PM = PERMISSION_FIXTURE;
  const permissionPart =
    open === "permission"
      ? {
          permission: {
            label: PM.label,
            value: PM.items.find((i) => i.id === PM.selected)?.label as string,
            groups: [{ items: PM.items.map((i) => ({ ...i, checked: i.id === PM.selected })) }],
            note: PM.note,
            action: { ...PM.action, onSelect: noop },
            onPick: noop,
            referenceOpen: true,
          } satisfies PickerProps,
        }
      : {};
  // the model menus of the picker-menu blocks other than `model-effort` show the models alone (a
  // model declaring no effort); the composer blocks carry the effort on the model's button
  const noEffort =
    state === "no-effort" || open === "model" || open === "long" || open === "unavailable";
  return noEffort
    ? { ...agentPart, ...devicePart, ...permissionPart, model: modelPicker }
    : { ...agentPart, ...devicePart, ...permissionPart, model: modelPicker, effort };
}

function composerProps(state: ComposerState, open?: OpenMenu): ComposerBoxProps {
  const value =
    state === "attachments"
      ? "帮我对一下这几个文件"
      : state === "focus"
        ? "再按收款人汇总一张表"
        : "";
  const [image, pdf] = FI.attachments;
  return {
    // the skill state: the skill token leads the draft, its argument hint the ghost after it
    segments:
      state === "skill"
        ? [{ kind: "skill", id: "fix-issue", label: SKILL_FIXTURE.chip.label }, " "]
        : value === ""
          ? []
          : [value],
    onChange: noop,
    onSubmit: noop,
    placeholder:
      state === "new" || state === "device"
        ? K.newPlaceholder.replace("研究助手", C.agent.name)
        : K.placeholder,
    ...(state === "running" ? { hint: K.runningHint } : {}),
    ...(state === "attachments" && image && pdf
      ? {
          // The reference draws these chips without remove buttons; the product passes onRemove.
          attachments: (
            <AttachmentStrip
              items={[
                {
                  id: "a1",
                  kind: image.kind,
                  name: image.name,
                  size: bytes(image.size),
                },
                { id: "a2", kind: pdf.kind, name: pdf.name, size: bytes(pdf.size) },
              ]}
            />
          ),
        }
      : {}),
    onAttach: noop,
    pickers: pickers(state, open),
    ...(state === "skill" ? { skillHint: SKILL_FIXTURE.chip.hint } : {}),
    send:
      state === "running"
        ? { mode: "stop", onClick: noop }
        : // a picked skill can be sent without arguments
          { mode: "send", disabled: value === "" && state !== "skill", onClick: noop },
  };
}

/** The top strip's pickers from the fixtures: the device, then its projects; locked on a conversation. */
function placeProps(locked: boolean): ComposerPlace {
  const E = DEVICE_FIXTURE;
  const PR = PROJECT_FIXTURE;
  const label = (items: readonly { id: string; label: string }[], id: string) =>
    items.find((i) => i.id === id)?.label ?? id;
  return {
    device: {
      label: K.device,
      value: label(E.items, E.selected),
      ...(locked ? { locked: { hint: K.deviceLocked } } : {}),
      groups: [{ items: E.items.map((i) => ({ ...i, checked: i.id === E.selected })) }],
      onPick: noop,
    },
    project: {
      label: K.project,
      value: label(PR.items, PR.selected),
      ...(locked ? { locked: { hint: K.projectLocked } } : {}),
      groups: [{ items: PR.items.map((i) => ({ ...i, checked: i.id === PR.selected })) }],
      onPick: noop,
    },
  };
}

/**
 * The composer with the top strip: the row as without it (+, the model with its effort, then the
 * mode button before send), the device in the tray.
 */
function PlaceComposer({
  locked,
  form,
  bare,
}: {
  locked: boolean;
  form?: "medium";
  /** Without the frame's box (a plugin's frame around it): the strip is no tray. */
  bare?: boolean;
}) {
  const base = composerProps("idle");
  return (
    <ComposerBox
      {...base}
      {...(locked ? {} : { placeholder: K.newPlaceholder.replace("研究助手", C.agent.name) })}
      place={placeProps(locked)}
      mode={modeProps("closed")}
      {...(form ? { referenceForm: form } : {})}
      {...(bare ? { frame: false } : {})}
    />
  );
}

/** The fullest touch-form composer without the top strip (state `compact`). */
function CompactComposer({ taskCount = 0 }: { taskCount?: number }) {
  const base = composerProps("idle");
  const device = pickers("device").device;
  return (
    <ComposerBox
      {...base}
      pickers={{ ...base.pickers, ...(device ? { device } : {}) }}
      mode={modeProps("closed")}
      context={{ pct: 43, over: false }}
      quickActions={<QuickActions items={NEW_CONVERSATION_FIXTURE.quickActions} onPick={noop} />}
      agents={
        <AgentsChip
          count={AGENTS_CHIP_FIXTURE.count}
          taskCount={taskCount}
          running={AGENTS_CHIP_FIXTURE.running}
          waiting={AGENTS_CHIP_FIXTURE.waiting}
          onOpen={noop}
        />
      }
    />
  );
}

function composerBlocks(): ReactNode {
  const states: ComposerState[] = [
    "idle",
    "new",
    "running",
    "attachments",
    "focus",
    "no-effort",
    "skill",
    "device",
    "device-locked",
  ];
  return (
    <>
      {states.map((s) => (
        <Block
          key={s}
          id={`composer-${s}`}
          {...(s === "focus"
            ? { force: { pseudo: ["focus"], selector: '[data-part="composer-input"]' } }
            : {})}
        >
          <ComposerBox {...composerProps(s)} />
        </Block>
      ))}
      {([43, 86] as const).map((pct) => (
        <Block key={pct} id={pct >= 80 ? "composer-context-meter-over" : "composer-context-meter"}>
          <ComposerBox
            {...composerProps("idle")}
            usage={{
              context: { pct, over: pct >= 80 },
              ...(pct === 43
                ? {
                    accountWindows: [{ id: "session", label: "5 h", remainingRatio: 0.62 }],
                    onCompact: async () => {},
                  }
                : {}),
            }}
          />
        </Block>
      ))}
      {/* the prompt suggestion as the placeholder, with the touch button drawn (spec §6.16.2) */}
      <Block id="composer-suggestion">
        <ComposerBox
          {...composerProps("idle")}
          suggestion={{ text: SUGGESTION_FIXTURE.text, onDismiss: noop }}
          referenceTouch
        />
      </Block>
      {/* the top strip (§6.16.2 "Top strip"): the tray above the field, open on a new
          conversation, locked on one; focused, the ring wraps the field alone */}
      <Block id="composer-place">
        <PlaceComposer locked={false} />
      </Block>
      <Block id="composer-place-locked">
        <PlaceComposer locked />
      </Block>
      <Block
        id="composer-place-focus"
        force={{ pseudo: ["focus"], selector: '[data-part="composer-input"]' }}
      >
        <PlaceComposer locked />
      </Block>
      {/* without the frame's box (`frame={false}`): no tray ground, radius or overlap */}
      <Block id="composer-place-bare">
        <PlaceComposer locked={false} bare />
      </Block>
      <RefBlock id="composer-place-medium" width={600} pad>
        <PlaceComposer locked={false} form="medium" />
      </RefBlock>
      {/* a phone-window state: the touch form comes from the size class's own CSS */}
      <RefBlock id="composer-compact-place" width={390} pad>
        <PlaceComposer locked={false} />
      </RefBlock>
      <RefBlock id="composer-compact-place-sheet" width={390} height={844}>
        <ComposerPlaceChip {...placeProps(false)} referenceSheet={{}} />
      </RefBlock>
      {/* The touch form without the top strip, in a phone window: the mode's icon button and the
          settings chip (model · effort · device) above the pill, the meter in it, the quick
          actions and the agents chip on one row under it. */}
      <RefBlock id="composer-compact" width={390} pad>
        <CompactComposer />
      </RefBlock>
      {/* the options sheet's model page: a provider's off models after its choices */}
      <RefBlock id="composer-compact-model-sheet" width={390} height={844}>
        <ComposerOptions
          model={{ ...pickers("idle", "unavailable").model, referenceOpen: false }}
          referenceSheet={{}}
        />
      </RefBlock>
    </>
  );
}

// ── Command palette (phase D: the `/` menu's tagged, searchable items) ────────

function commandPaletteBlocks(): ReactNode {
  const groups = SKILL_FIXTURE.groups.map((g) => ({
    label: g.label,
    items: g.items.map((it) => ({ ...it, onSelect: noop })),
  }));
  return (
    <>
      {(["skills", "filtered"] as const).map((s) => (
        <Block key={s} id={`command-palette-${s}`}>
          <CommandPalette
            open
            inline
            onOpenChange={noop}
            groups={groups}
            {...(s === "filtered" ? { defaultSearch: SKILL_FIXTURE.query } : {})}
          />
        </Block>
      ))}
    </>
  );
}

// ── Composer menus (§6.16.30: +, / and @ anchored above the composer) ─────────

const menuGroups = (groups: FixtureComposerMenuGroup[]): ComposerMenuGroup[] =>
  groups.map((g) => ({
    ...g,
    items: g.items.map(({ drill, ...it }) => ({
      ...it,
      ...(drill ? { drill: { label: drill, onDrill: noop } } : {}),
      onSelect: noop,
    })),
  }));

/** A conversation's composer holding the text `value` with the menu open above it. */
function ComposerMenuComposer({
  value,
  menu,
}: {
  value: string;
  menu: Omit<ComposerMenuProps, "onClose" | "onSwitch">;
}) {
  const props: ComposerMenuProps = { ...menu, onClose: noop, onSwitch: noop };
  const controller = useComposerMenu(props);
  return (
    <ComposerBox
      {...composerProps("idle")}
      segments={value === "" ? [] : [value]}
      send={{ mode: "send", disabled: value === "", onClick: noop }}
      {...(menu.kind === "plus" ? { attachOpen: true } : {})}
      menu={{
        // a wide state: in a phone window too it stays in its cell (the compact block is the sheet)
        node: <ComposerMenu {...props} controller={controller} referenceAnchored />,
        combobox: controller.combobox,
        onKeyDown: controller.onKeyDown,
      }}
    />
  );
}

/** The compact form: the `/` menu as a bottom sheet at rest at the phone size, over an empty page. */
function ComposerMenuSheetBlock({ drillIn = false }: { drillIn?: boolean }) {
  const M = COMPOSER_MENU_FIXTURE;
  const props: ComposerMenuProps = drillIn
    ? {
        kind: "at",
        groups: menuGroups(M.resources.groups),
        query: "",
        filter: false,
        empty: M.empty.at,
        onClose: noop,
        onQueryChange: noop,
        level: { title: M.resources.title, onBack: noop },
      }
    : {
        kind: "slash",
        groups: menuGroups(M.slash),
        query: "",
        empty: M.empty.slash,
        onClose: noop,
        onQueryChange: noop,
      };
  const controller = useComposerMenu(props);
  return <ComposerMenu {...props} controller={controller} referenceSheet={{}} />;
}

function composerMenuBlocks(): ReactNode {
  const M = COMPOSER_MENU_FIXTURE;
  return (
    <>
      <Block id="composer-menu-plus" offsetTop={420}>
        <ComposerMenuComposer
          value=""
          menu={{ kind: "plus", groups: menuGroups(M.plus), query: "", empty: M.empty.slash }}
        />
      </Block>
      <Block id="composer-menu-slash" offsetTop={420}>
        <ComposerMenuComposer
          value="/"
          menu={{ kind: "slash", groups: menuGroups(M.slash), query: "", empty: M.empty.slash }}
        />
      </Block>
      {/* the @ results come searched from the kernel: no ranking of its own */}
      <Block id="composer-menu-at" offsetTop={420}>
        <ComposerMenuComposer
          value={`对比一下 @${M.atQuery}`}
          menu={{
            kind: "at",
            groups: menuGroups(M.at),
            query: M.atQuery,
            filter: false,
            empty: M.empty.at,
          }}
        />
      </Block>
      {/* the @ menu's Conversations group after the files (the at-conversation spec §3) */}
      <Block id="composer-menu-conversations" offsetTop={420}>
        <ComposerMenuComposer
          value={`对比一下 @${M.atQuery}`}
          menu={{
            kind: "at",
            groups: menuGroups([...M.at.slice(0, 1), M.conversations]),
            query: M.atQuery,
            filter: false,
            empty: M.empty.at,
          }}
        />
      </Block>
      {/* the @ menu's first level: connectors first, → opens a connector's resources */}
      <Block id="composer-menu-at-connectors" offsetTop={420}>
        <ComposerMenuComposer
          value="@"
          menu={{
            kind: "at",
            groups: menuGroups(M.atConnectors),
            query: "",
            filter: false,
            empty: M.empty.at,
          }}
        />
      </Block>
      {/* the second level: the head "‹ Slack · Resources", typing filters the resources */}
      <Block id="composer-menu-at-resources" offsetTop={320}>
        <ComposerMenuComposer
          value="@"
          menu={{
            kind: "at",
            groups: menuGroups(M.resources.groups),
            query: "",
            filter: false,
            empty: M.empty.at,
            level: { title: M.resources.title, onBack: noop },
          }}
        />
      </Block>
      {/* a skill is already in the draft: the skills are disabled with the one-skill line */}
      <Block id="composer-menu-slash-one-skill" offsetTop={320}>
        <ComposerMenuComposer
          value="/"
          menu={{
            kind: "slash",
            groups: menuGroups(M.slashOneSkill),
            query: "",
            empty: M.empty.slash,
          }}
        />
      </Block>
      <Block id="composer-menu-empty" offsetTop={160}>
        <ComposerMenuComposer
          value={`@${M.emptyQuery}`}
          menu={{ kind: "at", groups: [], query: M.emptyQuery, filter: false, empty: M.empty.at }}
        />
      </Block>
      <Block id="composer-menu-loading" offsetTop={160}>
        <ComposerMenuComposer
          value={`@${M.atQuery}`}
          menu={{
            kind: "at",
            groups: [],
            query: M.atQuery,
            filter: false,
            loading: true,
            empty: M.empty.at,
          }}
        />
      </Block>
      <RefBlock id="composer-menu-compact" width={390} height={844}>
        <ComposerMenuSheetBlock />
      </RefBlock>
      <RefBlock id="composer-menu-compact-resources" width={390} height={844}>
        <ComposerMenuSheetBlock drillIn />
      </RefBlock>
    </>
  );
}

// ── Project file picker (§6.16.31: project files, referenced without an upload) ──

/** Use the same inline dialog frame at both widths. */
function ProjectFilePickerBlock(over: Partial<ProjectFilePickerProps>) {
  const P = PROJECT_FILES_FIXTURE;
  const props: ProjectFilePickerProps = {
    open: true,
    onOpenChange: noop,
    project: P.project,
    path: "",
    onPathChange: noop,
    entries: P.root,
    filter: "",
    onFilterChange: noop,
    selected: [],
    onSelectedChange: noop,
    max: P.max,
    onConfirm: noop,
    ...over,
  };
  return <ProjectFilePicker {...props} referenceDialog />;
}

function projectFilePickerBlocks(): ReactNode {
  const P = PROJECT_FILES_FIXTURE;
  return (
    <>
      <RefBlock id="project-file-picker-root" width={704} pad>
        <ProjectFilePickerBlock />
      </RefBlock>
      <RefBlock id="project-file-picker-folder" width={704} pad>
        <ProjectFilePickerBlock path={P.folderPath} entries={P.folder} truncated />
      </RefBlock>
      <RefBlock id="project-file-picker-filtered" width={704} pad>
        <ProjectFilePickerBlock filter={P.filter} entries={P.filtered} />
      </RefBlock>
      <RefBlock id="project-file-picker-selected" width={704} pad>
        <ProjectFilePickerBlock path={P.folderPath} entries={P.folder} selected={P.selected} />
      </RefBlock>
      <RefBlock id="project-file-picker-empty" width={704} pad>
        <ProjectFilePickerBlock path={P.emptyPath} entries={[]} />
      </RefBlock>
      <RefBlock id="project-file-picker-loading" width={704} pad>
        <ProjectFilePickerBlock path={P.folderPath} entries={[]} loading />
      </RefBlock>
      <RefBlock id="project-file-picker-unsupported" width={704} pad>
        <ProjectFilePickerBlock entries={[]} error={<ErrorDetail summary={P.unsupported} />} />
      </RefBlock>
      <RefBlock id="project-file-picker-compact" width={390} height={844}>
        <ProjectFilePickerBlock selected={["README.md"]} />
      </RefBlock>
    </>
  );
}

/** The composer of a new conversation (no agent picker) holding the agent's quick actions. */
function QuickActionsComposer({ open }: { open?: boolean }) {
  const { agent: _agent, ...rest } = composerProps("new").pickers;
  return (
    <ComposerBox
      {...composerProps("new")}
      pickers={rest}
      quickActions={
        <QuickActions
          items={NEW_CONVERSATION_FIXTURE.quickActions}
          onPick={noop}
          {...(open ? { referenceOpen: true } : {})}
        />
      }
    />
  );
}

/** The quick actions (§6.16.27): the zap button after +, and its menu above. */
function quickActionsBlocks(): ReactNode {
  return (
    <>
      <Block id="quick-actions-default">
        <QuickActionsComposer />
      </Block>
      <Block
        id="quick-actions-hover"
        force={{ pseudo: ["hover"], selector: '[data-part="quick-actions"]' }}
      >
        <QuickActionsComposer />
      </Block>
      {/* room above the composer for the menu, as the picker menus are staged */}
      <Block id="quick-actions-menu" offsetTop={220}>
        <QuickActionsComposer open />
      </Block>
    </>
  );
}

/** A conversation's composer with the agents chip after the quick actions (§6.16.29, AC3). */
function AgentsChipComposer({
  count = AGENTS_CHIP_FIXTURE.count,
  taskCount = 0,
  running,
  waiting,
  quick,
}: {
  count?: number;
  taskCount?: number;
  running: number;
  waiting: number;
  /** The quick actions too (the narrow block's fullest control row). */
  quick?: boolean;
}) {
  return (
    <ComposerBox
      {...composerProps("idle")}
      {...(quick
        ? {
            quickActions: (
              <QuickActions items={NEW_CONVERSATION_FIXTURE.quickActions} onPick={noop} />
            ),
          }
        : {})}
      agents={
        <AgentsChip
          count={count}
          taskCount={taskCount}
          running={running}
          waiting={waiting}
          onOpen={noop}
        />
      }
    />
  );
}

/** The agents chip (§6.16.29): settled, a sub-agent running, one waiting, and hover. */
function agentsChipBlocks(): ReactNode {
  const A = AGENTS_CHIP_FIXTURE;
  return (
    <>
      <Block id="agents-chip-default">
        <AgentsChipComposer running={0} waiting={0} />
      </Block>
      <Block id="agents-chip-empty">
        <AgentsChipComposer count={0} running={0} waiting={0} />
      </Block>
      <Block id="agents-chip-tasks">
        <AgentsChipComposer count={0} taskCount={1} running={0} waiting={0} />
      </Block>
      <Block id="agents-chip-mixed">
        <AgentsChipComposer taskCount={2} running={0} waiting={0} />
      </Block>
      <RefBlock id="agents-chip-compact-mixed" width={390} pad>
        <CompactComposer taskCount={2} />
      </RefBlock>
      <Block id="agents-chip-running">
        <AgentsChipComposer running={A.running} waiting={A.waiting} />
      </Block>
      <Block id="agents-chip-waiting">
        <AgentsChipComposer running={0} waiting={A.waiting} />
      </Block>
      <Block
        id="agents-chip-hover"
        force={{ pseudo: ["hover"], selector: '[data-part="agents-chip"]' }}
      >
        <AgentsChipComposer running={0} waiting={0} />
      </Block>
      {/* Phones: measured in a 390 window; the chip is the dot and the count, the model label
          gives way with an ellipsis, the send button stays inside (AC3 fix round 1). */}
      <RefBlock id="agents-chip-narrow" width={390} pad>
        <AgentsChipComposer running={A.running} waiting={A.waiting} quick />
      </RefBlock>
    </>
  );
}

function pickerMenuBlocks(): ReactNode {
  return (
    <>
      {(["model", "model-effort", "agent"] as const).map((m) => (
        // the model menu holding the effort's row is taller
        <Block key={m} id={`picker-menu-${m}`} offsetTop={m === "model-effort" ? 300 : 220}>
          <ComposerBox {...composerProps(m === "agent" ? "new" : "idle", m)} />
        </Block>
      ))}
      {/* the permission profiles: described rows, one neutral look, the action and the note */}
      <Block id="picker-menu-permission" offsetTop={380}>
        <ComposerBox {...composerProps("idle", "permission")} />
      </Block>
      {/* the model menu with a provider's off models: the ask, and one asked for already */}
      <Block id="picker-menu-unavailable" offsetTop={380}>
        <ComposerBox {...composerProps("idle", "unavailable")} />
      </Block>
      {/* 100 models: the filter, the capped list scrolled to the checked one, the note kept */}
      <Block id="picker-menu-long" offsetTop={380}>
        <ComposerBox {...composerProps("idle", "long")} />
      </Block>
    </>
  );
}

/**
 * The mode menu's fixture shows the keycaps and the review-model action; the compact composer
 * example uses the same props to open the live permissions sheet.
 */
function modeProps(state: "closed" | "open" | "locked" | "notice"): ModeMenuProps {
  const M = MODE_MENU_FIXTURE;
  return {
    label: M.label,
    hint: M.hint,
    modes: PERMISSION_FIXTURE.items.map((i) => ({
      id: i.id,
      label: i.label,
      icon: i.icon,
      description: i.description,
      checked: i.id === M.selected,
    })),
    onPickMode: noop,
    ...(state === "notice" ? { notice: M.notice } : {}),
    // a locked profile offers no action (the page passes none)
    ...(state === "locked"
      ? { locked: M.locked }
      : { action: { ...PERMISSION_FIXTURE.action, onSelect: noop } }),
    ...(state === "closed" ? {} : { referenceOpen: true }),
  };
}

function modeMenuBlocks(): ReactNode {
  return (
    <>
      {(["closed", "open", "locked", "notice"] as const).map((m) => {
        // an ongoing conversation's row: the device, the model with its effort, the mode button
        const base = composerProps("idle");
        const device = pickers("device").device;
        return (
          <Block key={m} id={`mode-menu-${m}`} {...(m === "closed" ? {} : { offsetTop: 380 })}>
            <ComposerBox
              {...base}
              pickers={{ ...base.pickers, ...(device ? { device } : {}) }}
              mode={modeProps(m)}
            />
          </Block>
        );
      })}
    </>
  );
}

// ── Inline card ─────────────────────────────────────────────────────────────

const tasks = P.tasks.items.map((t) => ({ text: t.text, state: t.state }));
const tasksBadge = `${P.tasks.done} / ${P.tasks.total}`;

function inlineCardBlocks(): ReactNode {
  const todo = P.extensions.todo.name;
  const board = P.extensions.board.name;
  return (
    <>
      <Block id="inline-card-view">
        <InlineCard source={todo} badge={tasksBadge} onExpand={noop} state="ready">
          <TaskList items={tasks} />
        </InlineCard>
      </Block>
      <Block id="inline-card-embed">
        <InlineCard source={board} live onExpand={noop} state="ready" embed>
          <ReferenceBoard columns={P.extensions.board.columns} />
        </InlineCard>
      </Block>
      <Block id="inline-card-loading">
        <InlineCard source={todo} onExpand={noop} state="loading" />
      </Block>
      <Block id="inline-card-failed">
        <InlineCard
          source={board}
          onExpand={noop}
          state="failed"
          failure={{ reason: P.extensions.failed.reason }}
          onRetry={noop}
        />
      </Block>
    </>
  );
}

// ── Properties ──────────────────────────────────────────────────────────────

const fileRows = FI.many.map((f) => ({ id: f.id, name: f.name, badge: f.type, size: f.size }));

function contextSection() {
  return (
    <ContextSection
      ratio={P.context.ratio}
      model={P.context.model}
      device={P.context.device}
      connectors={P.context.connectors}
      lastRun={P.context.lastRun}
      rounds="第 3 轮 · 已用 2 分 14 秒"
    />
  );
}

function tasksSection() {
  return (
    <PropertySection title="待办" value={tasksBadge}>
      <TaskList items={tasks} />
    </PropertySection>
  );
}

function filesSection() {
  return <FilesSection files={fileRows} onOpen={noop} onAll={noop} />;
}

/** The fixture's running duration, "2:28". */
const RUNNING_MS = 148_000;
const ID = { running: "running", sandbox: "finished", event: "unavailable" } as const;
const BG_START = NOW - RUNNING_MS;

function backgroundSection() {
  return (
    <PropertySection
      title="后台任务"
      hint="运行中的工作保留开始时的权限，权限更改只对新的操作生效；撤销设备或组织的访问仍可能使其停止。"
    >
      <BackgroundTasks
        items={[
          ...P.background.running.map(
            (r, i): BackgroundItem => ({
              kind: "subagent",
              id: `bg${i}`,
              name: r.name,
              status: "running",
              startedAt: NOW - RUNNING_MS,
            }),
          ),
          ...Array.from(
            { length: P.background.completed },
            (_, i): BackgroundItem => ({
              kind: "subagent",
              id: `bgdone${i}`,
              name: `已完成 ${i}`,
              status: "completed",
              startedAt: BG_START,
              finishedAt: BG_START + 1000 * (i + 1),
            }),
          ),
        ]}
        now={NOW}
        onStop={noop}
        onOpen={noop}
      />
    </PropertySection>
  );
}

const bgTask = (over: Partial<BackgroundTaskItem> = {}): BackgroundTaskItem => ({
  kind: "task",
  id: "bgt",
  description: "pnpm dev --port 3000",
  status: "running",
  startedAt: BG_START,
  ...over,
});

/** One finished task row inside its section, the way the section draws it. */
function finishedTask(status: BackgroundTaskItem["status"], exitCode: number | null) {
  return (
    <PropertySection title="后台任务">
      <BackgroundTaskRow
        item={bgTask({ status, exitCode, finishedAt: BG_START + 72_000 })}
        now={NOW}
        onStop={noop}
        onOpen={noop}
      />
    </PropertySection>
  );
}

function backgroundTaskBlocks(): ReactNode {
  return (
    <>
      <PropBlock id="background-task-running">
        <PropertySection title="后台任务">
          <BackgroundTasks
            items={[
              bgTask(),
              bgTask({ id: "bgt2", description: "tail -f build.log", stopping: true }),
            ]}
            now={NOW}
            onStop={noop}
            onOpen={noop}
          />
        </PropertySection>
      </PropBlock>
      <PropBlock id="background-task-waiting">
        <PropertySection title="后台任务">
          <BackgroundTasks
            items={[
              {
                kind: "subagent",
                id: "saw",
                name: "列出示例文档目录树",
                status: "waiting",
                waiting: "approval",
                startedAt: BG_START,
              },
            ]}
            now={NOW}
            onStop={noop}
            onOpen={noop}
          />
        </PropertySection>
      </PropBlock>
      <PropBlock id="background-task-done">{finishedTask("completed", 0)}</PropBlock>
      <PropBlock id="background-task-failed">{finishedTask("failed", 2)}</PropBlock>
      <PropBlock id="background-task-stopped">{finishedTask("stopped", null)}</PropBlock>
      <PropBlock id="background-task-lost">{finishedTask("lost", null)}</PropBlock>
      <PropBlock id="background-task-nested">
        <PropertySection title="后台任务">
          <BackgroundTasks
            items={[
              {
                kind: "subagent",
                id: "sa",
                name: "列出示例文档目录树",
                status: "running",
                startedAt: BG_START,
                tasks: [bgTask({ id: "bgn", nested: true })],
              },
            ]}
            now={NOW}
            onStop={noop}
            onOpen={noop}
          />
        </PropertySection>
      </PropBlock>
    </>
  );
}

function taskOutputBlocks(): ReactNode {
  const body = (
    status: BackgroundTaskItem["status"],
    source: "sandbox" | "event",
    elapsed: string,
    stopping = false,
  ) => (
    <RefBlock
      id={`task-output-panel-${stopping ? "stopping" : ID[status === "running" ? "running" : source]}`}
      width={420}
      pad
    >
      <TaskOutputPanel
        description="pnpm dev --port 3000"
        command="pnpm dev --port 3000"
        status={status}
        elapsed={elapsed}
        text={"ready in 412 ms\nlistening on http://localhost:3000"}
        source={source}
        {...(source === "event"
          ? { unavailable: { reason: "suspended" as const, environment: "sandbox" as const } }
          : {})}
        stopping={stopping}
        onStop={noop}
      />
    </RefBlock>
  );
  return (
    <>
      {body("running", "sandbox", "2分28秒")}
      {body("running", "sandbox", "2分28秒", true)}
      {body("completed", "sandbox", "1分12秒")}
      {body("completed", "event", "1分12秒")}
    </>
  );
}

function PropBlock({ id, children }: { id: string; children: ReactNode }) {
  return (
    <RefBlock id={id} width={332} pad>
      <PropertiesPanel>{children}</PropertiesPanel>
    </RefBlock>
  );
}

function propertySectionBlocks(): ReactNode {
  return (
    <>
      <PropBlock id="property-section-context">{contextSection()}</PropBlock>
      <PropBlock id="property-section-files">{filesSection()}</PropBlock>
      <PropBlock id="property-section-background">{backgroundSection()}</PropBlock>
      <PropBlock id="property-section-extension">{tasksSection()}</PropBlock>
      <PropBlock id="property-section-failed">
        <PropertySection
          title="待办"
          state="failed"
          failure={{ reason: "扩展 10 秒内没有响应" }}
          onRetry={noop}
        />
      </PropBlock>
    </>
  );
}

function propertiesPanel() {
  return (
    <PropertiesPanel>
      {contextSection()}
      {tasksSection()}
      {filesSection()}
      {backgroundSection()}
    </PropertiesPanel>
  );
}

// ── Right panel ─────────────────────────────────────────────────────────────

const switcher = (current: string): RightPanelSwitcher => ({
  groups: [
    {
      label: "扩展",
      items: P.switcher
        .filter((x) => x.kind === "extension")
        .map((x) => ({
          id: x.label,
          label: x.label,
          icon: x.label === "待办" ? ("list-checks" as const) : ("extension" as const),
        })),
    },
    {
      label: K.files,
      items: P.switcher
        .filter((x) => x.kind === "file")
        .map((x) => ({ id: x.label, label: x.label, ...(x.type ? { badge: x.type } : {}) })),
    },
  ],
  current,
  onSwitch: noop,
});

/** The workbook's first sheet: the fixture rows, no count line. */
function sheetCsv(): string {
  return csvText().split("\n").slice(0, P.csvRows.length).join("\n");
}

function FilePanel({ switching, onClose = noop }: { switching?: boolean; onClose?: () => void }) {
  const f = FI.outputs[0] as FixtureFile;
  const [sheet, setSheet] = useState(FI.sheets[0] ?? "");
  return (
    <RightPanel
      title={f.name}
      badge={f.type}
      switcher={switcher(f.name)}
      referenceSwitcherOpen={switching === true}
      meta={`v${f.version ?? 1} · ${FI.updated}`}
      actions={
        <IconButton label={K.download} icon={<Icon name="download" size={16} />} onClick={noop} />
      }
      onFullscreen={noop}
      onClose={onClose}
      body="flush"
    >
      <PanelTabs
        label="工作表"
        items={FI.sheets.map((s) => ({ id: s, label: s }))}
        current={sheet}
        onSelect={setSheet}
      />
      <CsvPreview text={sheetCsv()} delimiter="," />
    </RightPanel>
  );
}

function SubagentPanel() {
  const s = S.running[0] as FixtureSubagent;
  const SP = S.panel;
  return (
    <RightPanel
      title={s.description}
      onBack={noop}
      meta={
        <>
          <Spinner />
          {s.duration}
        </>
      }
      actions={<Button onClick={noop}>{K.stop}</Button>}
      onFullscreen={noop}
      onClose={noop}
      body="subagent"
    >
      <SubagentTask text={SP.task} agent="研究助手" model="opus 5.5" tools="只读工具" />
      <ToolGroup rows={T.expanded.slice(0, 3).map((t) => toRow(t))} />
      <Prose markdown={SP.prose} />
      <ToolGroup
        rows={[
          {
            id: "sub_current",
            kind: "connector",
            name: "Acme 文档",
            tool: "search_files",
            tooltip: "搜索文件",
            keyArg: SP.current,
            status: "running",
          },
        ]}
      />
    </RightPanel>
  );
}

function rightPanelBlocks(): ReactNode {
  const failed = P.extensions.failed;
  return (
    <>
      <RefBlock id="right-panel-extension" width={560} height={640}>
        <RightPanel
          title="待办"
          switcher={switcher("待办")}
          meta={tasksBadge}
          onFullscreen={noop}
          onClose={noop}
        >
          <TaskList items={tasks} size="large" />
        </RightPanel>
      </RefBlock>
      <RefBlock id="right-panel-file" width={560} height={640}>
        <FilePanel />
      </RefBlock>
      <RefBlock id="right-panel-subagent" width={560} height={640}>
        <SubagentPanel />
      </RefBlock>
      <RefBlock id="right-panel-switcher" width={560} height={640}>
        <FilePanel switching />
      </RefBlock>
      <RefBlock id="right-panel-failed" width={560} height={640}>
        <RightPanel
          title={failed.name}
          switcher={switcher(failed.name)}
          state="failed"
          failure={{ reason: failed.reason }}
          onRetry={noop}
          onFullscreen={noop}
          onClose={noop}
        />
      </RefBlock>
    </>
  );
}

// ── Template ────────────────────────────────────────────────────────────────

type TemplateState =
  | "properties"
  | "file-panel"
  | "subagent-panel"
  | "new"
  | "sheet"
  // the properties panel in the narrow sheet: its sections are heading and hairline groups
  | "properties-sheet"
  | "loading";

function thread(kind: "main" | "file" | "subagent", onOpen: () => void): ReactNode {
  if (kind === "subagent")
    return (
      <>
        <UserBubble text="有需要规整的吗？" />
        <Prose markdown="文件较多，我先让子智能体列出完整目录树，同时对照流程实际读写的文件。" />
        <SubagentGroup rows={S.running.map(running)} onOpen={noop} />
        <Prose markdown="目录树还在生成，我先整理当前版本流程引用的文件和文件夹 ID……" />
      </>
    );
  const card = FI.outputs[0] as FixtureFile;
  const fileCard = (
    <FileCard name={card.name} contentType="" size={bytes(card.size)} onOpen={onOpen} />
  );
  if (kind === "file")
    return (
      <>
        <UserBubble text="把差异整理成表格" />
        <ToolGroup rows={T.done.slice(0, 3).map((t) => toRow(t))} />
        <Prose markdown="整理好了，一共 14 行差异，按收款人汇总在第二个工作表：" />
        {fileCard}
      </>
    );
  return (
    <>
      <UserBubble text={C.user.text} />
      <ToolGroup rows={T.doneFailed.slice(0, 3).map((t) => toRow(t))} />
      <Prose markdown={`${PROSE_FIXTURE.streaming}。明细整理成了表格：`} />
      {fileCard}
      <ToolGroup
        rows={[
          {
            id: "main_current",
            kind: "command",
            name: "Bash",
            description: "正在核对总账",
            status: "running",
            startedAt: NOW - ms(C.stats.elapsed),
          },
        ]}
        now={NOW}
      />
    </>
  );
}

function TemplateBlock({
  state,
  live,
  shut,
  greetingCase,
  flow,
}: {
  flow?: Pick<ConversationPageProps, "thread" | "latestPrompt">;
  state: TemplateState;
  greetingCase?: "new-long" | "new-single";
  live?: boolean;
  /** The right area shut at first (the live demo's `?state=thread`). */
  shut?: boolean;
}) {
  const [right, setRight] = useState<ConversationPageProps["right"]>(
    shut
      ? "none"
      : state === "properties" || state === "properties-sheet"
        ? "properties"
        : state === "new"
          ? "none"
          : "panel",
  );
  const [panel, setPanel] = useState<string>(state === "subagent-panel" ? "subagent" : "files");
  // The live page keeps the right area in the URL hash, as the app does (`#properties`,
  // `#panel=files`): a resize through the size classes, or a reload, keeps it; on a phone it is
  // the pushed page and back clears the hash.
  useEffect(() => {
    if (!live) return;
    const read = () => {
      const h = window.location.hash.slice(1);
      if (h === "properties") setRight("properties");
      else if (h.startsWith("panel=")) {
        setPanel(h.slice("panel=".length));
        setRight("panel");
      }
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [live]);
  useEffect(() => {
    if (!live) return;
    const hash =
      right === "properties" ? "#properties" : right === "panel" ? `#panel=${panel}` : "";
    if (window.location.hash !== hash) {
      replaceAddress(`${window.location.pathname}${window.location.search}${hash}`);
    }
  }, [live, right, panel]);
  const isNew = state === "new";
  const singleName = "AgentName".repeat(7);
  const agents = greetingCase
    ? NEW_CONVERSATION_AGENTS.slice(0, greetingCase === "new-single" ? 1 : 6).map(
        (agent, index) => ({
          ...agent,
          name: greetingCase === "new-single" ? singleName : `Research Assistant ${index}`,
        }),
      )
    : NEW_CONVERSATION_AGENTS;
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    isNew ? { active: "new" } : { activeConversation: "cnv_r1", activeTitle: C.title },
    () => "/dev/ui/reference/template-conversation",
  );
  const pressed =
    right === "properties"
      ? "properties"
      : right === "panel" && panel !== "subagent"
        ? panel
        : undefined;
  const bar = titleBarProps(pressed ? { pressed } : {});
  const titleBar: TitleBarProps = {
    ...bar,
    properties: {
      pressed: right === "properties",
      onToggle: () => setRight((r) => (r === "properties" ? "none" : "properties")),
    },
    panels: bar.panels.map((p) => ({
      ...p,
      onOpen: () => {
        setPanel(p.id);
        setRight("panel");
      },
    })),
  };
  const X = C.stats;
  const running = state === "properties";
  const panelNode =
    panel === "subagent" ? (
      <SubagentPanel />
    ) : panel === "files" ? (
      <FilePanel onClose={() => setRight("none")} />
    ) : (
      <RightPanel
        title={panel === "todo" ? "待办" : "任务看板"}
        onFullscreen={noop}
        onClose={() => setRight("none")}
      >
        <TaskList items={tasks} size="large" />
      </RightPanel>
    );
  return (
    <AppShell
      chatSurface={live === true}
      sidebar={sidebar}
      commands={COMMANDS}
      {...(state === "sheet" || state === "properties-sheet"
        ? { reference: { rail: true } as const }
        : {})}
    >
      <ConversationPage
        titleBar={titleBar}
        {...(isNew
          ? {
              // The new conversation page (agent profile design §4): the greeting and the agents
              // row over the composer, which holds the selected agent's quick actions.
              newConversation: {
                greeting: (
                  <Greeting
                    text={
                      greetingCase
                        ? "Welcome back, Alexander Wilson"
                        : NEW_CONVERSATION_FIXTURE.greeting
                    }
                    {...(greetingCase === "new-single" ? { sub: `Start with ${singleName}` } : {})}
                    still
                  />
                ),
                agents: (
                  <AgentRow
                    agents={agents}
                    selected={NEW_CONVERSATION_FIXTURE.selected}
                    recent={NEW_CONVERSATION_FIXTURE.recent}
                    onSelect={noop}
                  />
                ),
              },
            }
          : {})}
        {...(flow?.latestPrompt ? { latestPrompt: flow.latestPrompt } : {})}
        thread={
          flow
            ? flow.thread
            : isNew
              ? null
              : thread(
                  state === "subagent-panel"
                    ? "subagent"
                    : state === "properties"
                      ? "main"
                      : "file",
                  () => {
                    setPanel("files");
                    setRight("panel");
                  },
                )
        }
        composer={({ sendDisabled }) => {
          const c = composerProps(isNew ? "new" : running ? "running" : "idle");
          // the new conversation page chooses the agent in its row, not in the composer
          const { agent: _agent, ...pickers } = c.pickers;
          return (
            <ComposerBox
              {...c}
              pickers={isNew ? pickers : c.pickers}
              {...(isNew
                ? {
                    quickActions: (
                      <QuickActions items={NEW_CONVERSATION_FIXTURE.quickActions} onPick={noop} />
                    ),
                  }
                : {})}
              send={sendDisabled ? { ...c.send, disabled: true } : c.send}
            />
          );
        }}
        {...(isNew ? {} : { announce: running || state === "subagent-panel" ? X.status : "空闲" })}
        properties={propertiesPanel()}
        panel={panelNode}
        right={right}
        onCloseRight={() => setRight("none")}
        // `loading`: the file-panel block with every part still on its way (spec §5.4).
        {...(state === "loading"
          ? { loading: { thread: true, title: true, rightArea: { title: "文件" } } }
          : {})}
        {...(live
          ? {}
          : {
              layout:
                state === "sheet" || state === "properties-sheet"
                  ? ("sheet" as const)
                  : ("inline" as const),
              reference: true,
            })}
      />
    </AppShell>
  );
}

function templateConversationBlocks(): ReactNode {
  const states: TemplateState[] = [
    "properties",
    "file-panel",
    "subagent-panel",
    "new",
    "sheet",
    "properties-sheet",
    "loading",
  ];
  return (
    <>
      {states.map((s) => (
        <RefBlock
          key={s}
          id={`template-conversation-${s}`}
          width={s === "sheet" || s === "properties-sheet" ? 1100 : 1280}
          height={820}
        >
          <TemplateBlock state={s} />
        </RefBlock>
      ))}
    </>
  );
}

const ConversationFlow = lazy(async () => ({
  default: (await import("./conversation-flow")).ConversationFlow,
}));

/**
 * `/dev/ui/templates/conversation`: the template live at the window's width (the right area becomes
 * a sheet below 1280), with the file panel open; the interaction spec drives it.
 */
export function ConversationTemplateDemo() {
  // `?state=new`: the new conversation page; `?state=thread`: the thread with the right area shut
  // (the compact composer checks). Read after hydration, so the server render stays the file panel.
  const [state, setState] = useState<
    "file-panel" | "new" | "new-long" | "new-single" | "thread" | "flow"
  >("file-panel");
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("state");
    if (q !== "new" && q !== "new-long" && q !== "new-single" && q !== "thread" && q !== "flow")
      return;
    replaceAddress(window.location.pathname + window.location.search);
    setState(q);
  }, []);
  if (state === "flow") {
    return (
      <Suspense fallback={null}>
        <ConversationFlow>
          {(thread, latestPrompt) => (
            <TemplateBlock
              state="file-panel"
              live
              shut
              flow={{ thread, ...(latestPrompt ? { latestPrompt } : {}) }}
            />
          )}
        </ConversationFlow>
      </Suspense>
    );
  }
  if (state === "new-long" || state === "new-single")
    return <TemplateBlock state="new" live greetingCase={state} />;
  return state === "thread" ? (
    <TemplateBlock key={state} state="file-panel" live shut />
  ) : (
    <TemplateBlock key={state} state={state} live />
  );
}

// ── Process block ───────────────────────────────────────────────────────────

const PROCESS_KINDS: ProcessBlockProps["kinds"] = [
  { key: "thinking", icon: { name: "lightbulb" }, label: "思考" },
  { key: "command", icon: { name: "terminal" }, label: "命令" },
  { key: "read", icon: { name: "file-text" }, label: "读取" },
  { key: "edit", icon: { name: "square-pen" }, label: "编辑" },
  { key: "search", icon: { name: "search" }, label: "搜索" },
  { key: "web", icon: { name: "globe" }, label: "网页" },
];

const processLine = (id: string, kind: ToolRowData["kind"], name: string, keyArg: string) => (
  <ToolGroup inRail rows={[{ id, kind, name, keyArg, status: "done" }]} />
);

function ProcessRail({ withWaiting }: { withWaiting?: boolean | undefined }) {
  return (
    <>
      <RailStep icon={{ name: "lightbulb" }}>
        <ThinkingRow seconds={4} text="先看一下报表的结构，再决定怎么改。" inRail />
      </RailStep>
      <RailStep icon="dot">
        <RailText>先看一下报表的结构，再决定怎么改。</RailText>
      </RailStep>
      <RailStep icon={{ name: "file-text" }}>
        {processLine("r1", "read", "Read", "report.md")}
      </RailStep>
      <RailStep icon={{ name: "terminal" }}>
        {processLine("r2", "command", "Bash", "pnpm test")}
      </RailStep>
      {withWaiting ? (
        // a step waiting for a person keeps its kind icon; the row says it waits (§6.16.8a)
        <RailStep icon={{ name: "terminal" }}>
          <ToolGroup
            inRail
            rows={[
              {
                id: "r3",
                kind: "command",
                name: "Bash",
                keyArg: "rm -rf out",
                status: "pending",
                waiting: "approval",
              },
            ]}
          />
        </RailStep>
      ) : null}
      <RailStep icon={{ name: "square-pen" }}>
        {processLine("r4", "edit", "Edit", "summary.md")}
      </RailStep>
    </>
  );
}

function ProcessBlockFrame(
  p: Partial<ProcessBlockProps> & { rail?: boolean; waitingStep?: boolean },
) {
  const { rail, waitingStep, children, ...over } = p;
  return (
    <ProcessBlock
      state="finished"
      elapsedMs={163_000}
      summary={{ thoughts: 4, tools: 12, errors: 1, pinned: { title: "待办", badge: "4/4" } }}
      kinds={PROCESS_KINDS}
      open={false}
      onToggle={noop}
      {...over}
    >
      {rail ? <ProcessRail withWaiting={waitingStep} /> : children}
    </ProcessBlock>
  );
}

/**
 * A live block's last steps (§6.16.8a): every rail icon is the step's kind, never a spinner; the
 * head spins, and so do the rows of a parallel command group (one per concurrent call).
 */
function LiveCommandsRail() {
  return (
    <>
      <RailStep icon={{ name: "lightbulb" }}>
        <ThinkingRow seconds={4} text="先看一下报表的结构，再决定怎么改。" inRail />
      </RailStep>
      <RailStep icon={{ name: "file-text" }}>
        {processLine("l1", "read", "Read", "report.md")}
      </RailStep>
      <RailStep icon={{ name: "terminal" }}>
        <ToolGroup
          inRail
          now={NOW}
          rows={[
            {
              id: "l2",
              kind: "command",
              name: "Bash",
              description: "检查依赖",
              keyArg: "pnpm why xlsx",
              status: "running",
              startedAt: NOW - 4_000,
            },
            {
              id: "l3",
              kind: "command",
              name: "Bash",
              description: "运行单元测试",
              keyArg: "pnpm test --filter report",
              status: "pending",
              startedAt: NOW - 2_000,
            },
          ]}
        />
      </RailStep>
    </>
  );
}

/**
 * A live thinking step: "Thinking · 6s" and the text's last lines, the lightbulb in the gutter;
 * `done`, the thought collapsed (the model plans on, the planning row after it).
 */
function LiveThinkingRail({ done }: { done?: boolean }) {
  return (
    <>
      <RailStep icon={{ name: "file-text" }}>
        {processLine("t1", "read", "Read", "report.md")}
      </RailStep>
      <RailStep icon={{ name: "lightbulb" }}>
        <ThinkingRow seconds={6} text={PROSE_FIXTURE.thinkingLive} live={done !== true} inRail />
      </RailStep>
    </>
  );
}

/** A finished rail cut by todo item (#924): a done item's section closed, the last one open. */
const SECTION_ROWS: RailRow[] = [
  {
    key: "s1",
    render: () => <RailSection title="读取报表结构" done steps={3} open={false} onToggle={noop} />,
  },
  {
    key: "s2",
    render: () => <RailSection title="更新汇总" done={false} steps={2} open onToggle={noop} />,
  },
  {
    key: "r2",
    render: () => (
      <RailStep icon={{ name: "terminal" }}>
        {processLine("r2", "command", "Bash", "pnpm test")}
      </RailStep>
    ),
  },
  {
    key: "r4",
    render: () => (
      <RailStep icon={{ name: "square-pen" }}>
        {processLine("r4", "edit", "Edit", "summary.md")}
      </RailStep>
    ),
  },
];

const PENDING = [
  {
    key: "p1",
    icon: { name: "external-link" as const },
    title: "设置发布渠道",
    description: "在渠道页完成授权",
    action: { label: "去处理", href: "#" },
  },
  {
    key: "p2",
    icon: { name: "external-link" as const },
    title: "确认邀请链接",
    description: "复制后发给新成员",
    // the button form (a connection started in place) draws like the link
    action: { label: "去处理", onClick: noop },
  },
];

function processBlockBlocks(): ReactNode {
  return (
    <>
      <Block id="process-block-running">
        <ProcessBlockFrame
          state="running"
          open
          rail
          elapsedMs={12_000}
          current="读取 report.md"
          foldedSteps={3}
          onToggleSteps={noop}
        />
      </Block>
      <Block id="process-block-live-commands">
        <ProcessBlockFrame
          state="running"
          open
          elapsedMs={18_000}
          current="检查依赖 等 2 个命令"
          foldedSteps={2}
          onToggleSteps={noop}
        >
          <LiveCommandsRail />
        </ProcessBlockFrame>
      </Block>
      <Block id="process-block-live-thinking">
        <ProcessBlockFrame state="running" open elapsedMs={9_000} current="思考中">
          <LiveThinkingRail />
        </ProcessBlockFrame>
      </Block>
      <Block id="process-block-planning">
        <ProcessBlockFrame state="running" open elapsedMs={21_000} planning planningStill>
          <LiveThinkingRail done />
        </ProcessBlockFrame>
      </Block>
      <Block id="process-block-waiting">
        <ProcessBlockFrame
          state="waiting"
          open
          elapsedMs={64_000}
          waiting="等待你批准"
          current="运行 pnpm test"
        />
      </Block>
      <Block id="process-block-finished">
        <ProcessBlockFrame />
      </Block>
      <Block id="process-block-open">
        <ProcessBlockFrame open rail waitingStep foldedSteps={3} onToggleSteps={noop} />
      </Block>
      <Block id="process-block-sections">
        <ProcessBlockFrame open rows={SECTION_ROWS} />
      </Block>
      <Block id="process-block-stopped">
        <ProcessBlockFrame state="stopped" />
      </Block>
      <Block id="process-block-failed">
        <ProcessBlockFrame state="failed" />
      </Block>
      <Block id="process-block-pending">
        <PendingActions items={PENDING.slice(0, 1)} />
      </Block>
      <Block id="process-block-pending-many">
        <PendingActions items={PENDING} />
      </Block>
    </>
  );
}

export const CONVERSATION_PAGE_BLOCKS = {
  "subagent-group": subagentGroupBlocks,
  "agent-map": agentMapBlocks,
  "title-bar": titleBarBlocks,
  composer: composerBlocks,
  "composer-menu": composerMenuBlocks,
  "project-file-picker": projectFilePickerBlocks,
  "command-palette": commandPaletteBlocks,
  "picker-menu": pickerMenuBlocks,
  "mode-menu": modeMenuBlocks,
  "quick-actions": quickActionsBlocks,
  "agents-chip": agentsChipBlocks,
  "inline-card": inlineCardBlocks,
  "property-section": propertySectionBlocks,
  "background-task": backgroundTaskBlocks,
  "task-output-panel": taskOutputBlocks,
  "right-panel": rightPanelBlocks,
  "template-conversation": templateConversationBlocks,
  "process-block": processBlockBlocks,
} as const;
