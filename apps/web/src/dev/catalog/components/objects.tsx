import {
  Callout,
  Card,
  CardGrid,
  EmptyState,
  FormSection,
  Grid,
  ItemList,
  ObjectCard,
  ObjectList,
  ObjectRow,
  ProviderList,
  Spinner,
  Stack,
  Text,
} from "@capybara-hq/design";
import { PLUGIN_ICON_FIXTURE } from "@capybara-hq/design/fixtures";
import { useState } from "react";
import { Row, Section } from "../frame";

const noop = () => {};

/** Spec §6.17–§6.19: object list and rows, empty state, callout. */
export function ObjectsSection() {
  const [recovered, setRecovered] = useState(false);
  return (
    <Section title="对象列表 ObjectList" note="一行一个对象；空状态；需要处理的提示条">
      <Row label="ObjectList · 对象行（范围芯片、说明、元信息、最近使用、操作、菜单）">
        <Grid columns={1}>
          <ObjectList label="智能体列表">
            <ObjectRow
              mark={{ text: "研" }}
              name="研究助手"
              href="/dev/ui/components"
              chips={[{ label: "组织共享" }]}
              description="查资料、读文件、整理成报告；会先列计划再动手。"
              meta="deepseek-chat · 4 技能 · 6 工具 · 沙箱"
              trailing="刚刚"
              action={{ label: "对话", onSelect: noop }}
              menu={[{ label: "编辑", onSelect: noop }]}
            />
            <ObjectRow
              mark={{ text: "数" }}
              name="数据核对"
              chips={[{ label: "仅自己" }, { label: "回退模型不可用", tone: "warn" }]}
              description="对比两份表格，标出差异并给出原因猜测。"
              meta="deepseek-chat · 1 技能 · 沙箱"
              trailing="3 天前"
              action={{ label: "对话", onSelect: noop }}
              menu={[{ label: "编辑", onSelect: noop }]}
            />
          </ObjectList>
        </Grid>
      </Row>
      <Row label="ObjectRow · 进行中（行操作的加载态；菜单项进行中时菜单按钮转圈）">
        <Grid columns={1}>
          <ObjectList label="插件列表（进行中）">
            <ObjectRow
              mark={{ text: "会" }}
              name="会议纪要"
              description="整理会议录音，生成纪要和待办。"
              meta={["2 技能", "本组织 · 组织自选"]}
              state={{ label: "未启用", tone: "muted" }}
              action={{ label: "启用", onSelect: noop, loading: true }}
            />
            <ObjectRow
              mark={{ text: "你" }}
              name="你好"
              description="打个招呼。"
              meta={["1 技能", "平台 · 组织自选"]}
              state={{ label: "已启用", tone: "ok" }}
              busy
              menu={[{ label: "停用", danger: true, onSelect: noop }]}
            />
          </ObjectList>
        </Grid>
      </Row>
      <Row label="ObjectRow · 状态标签（待配置 / 已启用）与图标标记">
        <Grid columns={1}>
          <ObjectList label="扩展列表">
            <ObjectRow
              mark={{ icon: "extension", tone: "warn" }}
              name="openai-compatible"
              mono
              description="兼容 OpenAI Chat Completions 的模型服务。"
              meta={["v0.1.0", "必需", "model-provider@2", "预装", "副本 1/1 一致"]}
              state={{ label: "待配置", tone: "warn" }}
              action={{ label: "配置", onSelect: noop }}
              menu={[{ label: "停用", onSelect: noop }]}
            />
            <ObjectRow
              mark={{ icon: "extension" }}
              name="object-store-s3"
              mono
              description="S3 兼容的对象存储。"
              state={{ label: "已启用", tone: "ok" }}
              menu={[{ label: "停用", onSelect: noop }]}
            />
          </ObjectList>
        </Grid>
      </Row>
      <Row label="插件图标作标记（§6.17，2026-11-08）：有图标画图标，没有或加载失败画首字">
        <Grid columns={1}>
          <ObjectList label="插件图标">
            <ObjectRow
              mark={{ text: "客服机器人", image: PLUGIN_ICON_FIXTURE }}
              name="客服机器人"
              description="Slack"
              meta="研究助手 · 提示绑定"
              state={{ label: "运行中", tone: "ok" }}
            />
            <ObjectRow
              mark={{ text: "飞书助手", image: "/dev/ui/missing-icon.svg" }}
              name="飞书助手"
              description="飞书（图标加载失败：首字）"
              state={{ label: "已停用", tone: "muted" }}
            />
          </ObjectList>
          <CardGrid label="渠道卡片">
            <ObjectCard
              key="a"
              avatar={{ image: PLUGIN_ICON_FIXTURE }}
              title="客服机器人"
              href="/dev/ui/components"
              description="Slack"
              meta={["研究助手", "提示绑定"]}
              state={{ label: "运行中", tone: "ok" }}
            />
            <ObjectCard
              key="b"
              avatar={{ image: null }}
              title="飞书助手"
              href="/dev/ui/components"
              description="connect failed with status 503"
              meta={["飞书", "研究助手", "匿名访客"]}
              state={{ label: "出错", tone: "fail" }}
            />
          </CardGrid>
        </Grid>
      </Row>
      <Row label="ItemList 单行：图标 + 名称（链接）+ 等宽标识 + 状态（§6.33；停用 / 待配置用 warn）">
        <Grid columns={1}>
          <ItemList
            label="连接器"
            rows={[
              {
                id: "c1",
                mark: { text: "GitHub", image: PLUGIN_ICON_FIXTURE },
                title: "GitHub",
                code: "github",
                href: "/dev/ui/components",
                status: { label: "启用" },
              },
              {
                id: "c2",
                mark: { text: "Jira" },
                title: "Jira",
                code: "jira",
                href: "/dev/ui/components",
                status: { label: "待配置", tone: "warn" },
              },
              {
                id: "c3",
                mark: { text: "客户知识库" },
                title: "客户知识库",
                code: "kb_customer_internal_archive_2026",
                href: "/dev/ui/components",
                status: { label: "停用", tone: "warn" },
              },
            ]}
          />
        </Grid>
      </Row>
      <Row label="Callout · 说明 / 警告 / 失败">
        <Grid columns={1}>
          <Callout tone="info">超级管理员不能查看对话内容。</Callout>
          <Callout tone="warn" action={{ label: "去配置", onSelect: noop }}>
            openai-compatible 还没有配置模型地址和密钥：所有组织都还没有可用的模型。
          </Callout>
          <Callout tone="fail" action={{ label: "查看", onSelect: noop }}>
            模型调用连续失败。
          </Callout>
        </Grid>
      </Row>
      <Text variant="small" tone="muted">
        加载与恢复
      </Text>
      <Spinner label="正在加载智能体" size={16} />
      <Stack direction="row" align="center" justify="center" gap={16} wrap>
        <EmptyState
          size="panel"
          reason="no-results"
          text="没有匹配的智能体"
          hint="试试其他名称或调整筛选条件。"
        />
        <EmptyState
          size="panel"
          reason="forbidden"
          text="没有查看权限"
          hint="请联系组织管理员申请访问。"
        />
        {recovered ? (
          <EmptyState
            size="panel"
            text="加载成功"
            action={{ label: "重新演示", variant: "default", onSelect: () => setRecovered(false) }}
          />
        ) : (
          <EmptyState
            size="panel"
            reason="error"
            text="未能加载智能体"
            action={{ label: "重试", variant: "default", onSelect: () => setRecovered(true) }}
          />
        )}
      </Stack>

      <Text variant="small" tone="muted">
        EmptyState
      </Text>
      <Stack direction="row" align="center" justify="center" gap={16} wrap>
        <EmptyState
          text="还没有智能体"
          hint="新建一个智能体，就能和它对话。"
          action={{ label: "新建智能体", icon: "plus", variant: "primary", onSelect: noop }}
        />
        <EmptyState
          size="panel"
          text="还没有会话"
          action={{ label: "新会话", variant: "default", onSelect: noop }}
        />
        <EmptyState size="compact" text="没有匹配的结果。" />
      </Stack>

      <Row label="ProviderList 提供方（§6.33a）：图标、名称与说明、状态词、操作、开关列；无开关的行留空列">
        <Grid columns={1}>
          <FormSection id="catalog-providers" title="提供方" flush>
            <ProviderList
              label="提供方"
              rows={[
                {
                  id: "jina",
                  mark: { text: "Jina", image: PLUGIN_ICON_FIXTURE },
                  title: "Jina 网页搜索",
                  href: "/dev/ui/components",
                  meta: ["默认", "当前生效"],
                  toggle: { checked: true, label: "启用 Jina 网页搜索", onChange: noop },
                },
                {
                  id: "browser",
                  mark: { text: "浏览器" },
                  title: "浏览器",
                  href: "/dev/ui/components",
                  meta: [{ text: "扩展已停止", tone: "warn" }],
                  state: { label: "不可用", tone: "warn" },
                  toggle: { checked: true, label: "启用 浏览器", onChange: noop },
                },
                {
                  id: "s3",
                  mark: { text: "S3 对象存储" },
                  title: "S3 对象存储",
                  meta: ["扩展已启用", "尚未检查连通性"],
                  state: { label: "可用" },
                  actions: [{ label: "打开配置", href: "/dev/ui/components" }],
                },
              ]}
            />
          </FormSection>
        </Grid>
      </Row>
      {/* An empty region inside a box draws the panel style (spec §6.18 "Where"): an ItemList's
          empty, here an agent's 渠道 card with 接入渠道 */}
      <Row label="EmptyState in a box">
        <Grid columns={1}>
          <Card title="渠道">
            <ItemList
              label="渠道"
              rows={[]}
              empty={{
                text: "这个智能体还没有接入渠道。",
                action: { label: "接入渠道", variant: "default", onSelect: noop },
              }}
            />
          </Card>
        </Grid>
      </Row>
    </Section>
  );
}
