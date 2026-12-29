import {
  ActionRow,
  FloatingBar,
  InboxPage,
  ListDetail,
  ListDetailItem,
  ListDetailList,
  type ListDetailListItem,
  ReferenceScreen,
  Stack,
  StatusMark,
  Text,
} from "@capybara-hq/design";
import { LIST_DETAIL_FIXTURE as F } from "@capybara-hq/design/fixtures";
import { type ReactNode, useState } from "react";
import { FixtureShell } from "../frame";
import { RefBlock } from "../ref-block";
import { TraceSummary } from "../table";

const noop = () => {};

type Approval = {
  id: string;
  agent: string;
  key: string;
  title: string;
  reason: string;
  detail: string;
  at: string;
};

const QUEUE = [
  {
    id: "run_8f2j9p",
    agent: "support-triage",
    key: "ticket.reply",
    title: "¥820 退款",
    reason: "需审批 > ¥500",
    detail: "客户申请退款 ¥820，超过自动审批上限 ¥500。",
    at: "13:20:48",
  },
  {
    id: "run_8f2jw9",
    agent: "contract-review",
    key: "doc.sign",
    title: "合同盖章",
    reason: "需审批",
    detail: "请核对合同版本和签署方，再授权盖章。",
    at: "13:58:40",
  },
  {
    id: "run_8f2j5a",
    agent: "support-triage",
    key: "ticket.reply",
    title: "¥640 退款",
    reason: "需审批 > ¥500",
    detail: "客户申请退款 ¥640，超过自动审批上限 ¥500。",
    at: "13:12:30",
  },
  {
    id: "run_8f2hx4",
    agent: "kb-ingest",
    key: "index.write",
    title: "覆盖索引",
    reason: "需审批",
    detail: "写入将覆盖当前索引，请核对目标知识库。",
    at: "12:58:02",
  },
] satisfies [Approval, ...Approval[]];

function InboxBody() {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(QUEUE[0].id);
  const item = QUEUE.find((a) => a.id === active) ?? QUEUE[0];
  return (
    <InboxPage
      open={open}
      onBack={() => setOpen(false)}
      header={{
        path: [{ label: "capybara", href: "/dev/ui" }, { label: "inbox" }],
        title: "审批",
        count: String(QUEUE.length),
      }}
      list={
        <ListDetailList
          label="审批队列"
          items={QUEUE.map((a) => ({
            id: a.id,
            title: `${a.key} · ${a.title}`,
            meta: a.agent,
            at: a.at,
            waiting: true,
          }))}
          current={active}
          onOpen={(id) => {
            setActive(id);
            setOpen(true);
          }}
        />
      }
      title={`${item.key} · ${item.title}`}
      status={<StatusMark status="waiting" />}
      facts={[
        { label: "智能体", value: item.agent },
        { label: "键", value: item.key, mono: true },
        { label: "运行", value: item.id },
        { label: "时间", value: item.at },
      ]}
      factsLabel="详情"
      actionRow={{
        cancel: { label: "跳过", onSelect: noop },
        secondary: { label: "拒绝", onSelect: noop },
        primary: { label: "批准", shortcut: "⌘↵", onSelect: noop },
      }}
    >
      <Stack gap={8}>
        <Text>
          {item.key}（{item.reason}）
        </Text>
        <Text tone="muted">{item.detail}</Text>
        {item.key === "ticket.reply" ? <TraceSummary /> : null}
      </Stack>
    </InboxPage>
  );
}

/** T6 收件箱：人工审批。 */
export function InboxTemplate() {
  return (
    <FixtureShell nav="approvals">
      <InboxBody />
    </FixtureShell>
  );
}

// ListDetail (spec §6.47): the region in its three states, with the ids and boxes of
// docs/design/reference/src/list-detail.html: the compact ones in the screen the shell gives them
// (the floating row with back), two panes alone.
const LD_ITEMS: ListDetailListItem[] = F.items.map((i) => ({
  id: i.id,
  title: i.title,
  meta: i.meta,
  at: i.at,
  ...(i.state === "warn" ? { waiting: true } : {}),
}));

function ldDetail(): ReactNode {
  const by = (variant: "primary" | "default") =>
    F.detail.decisions.filter((d) => d.variant === variant).map((d) => d.label);
  const [cancel = "", secondary = ""] = by("default");
  const [primary = ""] = by("primary");
  return (
    <ListDetailItem
      title={F.detail.title}
      facts={F.detail.facts.map((f) => ({
        label: f.label,
        value: f.value,
        ...(f.mono ? { mono: true } : {}),
      }))}
      actions={
        <ActionRow
          cancel={{ label: cancel, onSelect: noop }}
          secondary={{ label: secondary, onSelect: noop }}
          primary={{ label: primary, onSelect: noop }}
        />
      }
    />
  );
}

function LdRegion({ open, current }: { open: boolean; current?: string }) {
  const [opened, setOpened] = useState(open);
  return (
    <ListDetail
      list={
        <ListDetailList
          label={F.listTitle}
          items={LD_ITEMS}
          current={current}
          onOpen={() => setOpened(true)}
        />
      }
      detail={opened ? ldDetail() : null}
      onBack={() => setOpened(false)}
      listMin={320}
      detailMin={360}
      label={F.listTitle}
    />
  );
}

export function listDetailBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="list-detail-compact-list" width={390} height={844}>
        {/* the inbox is a pushed page of the chat-first shell: the floating row leads with back */}
        <ReferenceScreen top={<FloatingBar lead={{ kind: "back", target: "#" }} />}>
          <LdRegion open={false} />
        </ReferenceScreen>
      </RefBlock>
      <RefBlock id="list-detail-compact-detail" width={390} height={844}>
        <ReferenceScreen top={<FloatingBar lead={{ kind: "back", target: noop }} />}>
          <LdRegion open />
        </ReferenceScreen>
      </RefBlock>
      <RefBlock id="list-detail-two-pane" width={720} height={560}>
        <ReferenceScreen>
          <LdRegion open current="ib1" />
        </ReferenceScreen>
      </RefBlock>
    </>
  );
}
