import { Button, Icon, IconButton, SIZES, Stack, Text } from "@capybara-hq/design";
import { BUTTON_VARIANTS } from "../fixtures";
import { Row, Section } from "../frame";

/** spec §6.1：每个变体的默认 / 禁用 / 加载态；悬停与按下由截图交互用例覆盖。 */
export function ButtonsSection() {
  const { control, radius } = SIZES;
  const heights = [control.dense, control.default, control.prominent].join(" / ");
  const corners = [
    radius["control-dense"],
    radius["control-default"],
    radius["control-prominent"],
  ].join(" / ");
  return (
    <Section
      title="按钮 Button"
      note={`每个视图最多一个主按钮。三档基础高度 ${heights} px，圆角 ${corners} px。触控时增大点击区域。`}
    >
      <Row label="变体 \ 状态">
        <Text variant="small" tone="muted">
          默认 · 禁用 · 加载中（等宽；悬停 / 按下 / 焦点 / Tooltip 见交互截图）
        </Text>
      </Row>
      {BUTTON_VARIANTS.map((v) => (
        <Row key={v.variant} label={`${v.name} · ${v.use}`}>
          <Button variant={v.variant}>{v.label}</Button>
          <Button variant={v.variant} disabled>
            {v.label}
          </Button>
          {/* 同一文案：加载态与默认态等宽（spec §6.1 保持宽度） */}
          <Button variant={v.variant} loading>
            {v.label}
          </Button>
        </Row>
      ))}
      <Row label="Danger-solid · 危险确认满足后">
        <Button variant="danger-solid">删除</Button>
      </Row>
      <Row label="尺寸">
        <Button density="dense">表格内</Button>
        <Button density="default">默认</Button>
        <Button density="prominent">页面级</Button>
        <IconButton label="更多操作" icon={<Icon name="more-horizontal" />} variant="default" />
        <Text variant="small" tone="muted">
          图标按钮为正方形，必须有 aria-label
        </Text>
      </Row>
      <Row label="快捷键提示">
        <Stack direction="row" gap={8}>
          <Button variant="default" shortcut="⌘S">
            保存草稿
          </Button>
          <Button variant="primary" shortcut="↵">
            重新运行
          </Button>
        </Stack>
      </Row>
    </Section>
  );
}
