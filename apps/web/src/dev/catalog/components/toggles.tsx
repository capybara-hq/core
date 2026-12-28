import {
  Button,
  Card,
  Checkbox,
  Grid,
  RadioGroup,
  Stack,
  Switch,
  Text,
  UsageMeter,
} from "@capybara-hq/design";
import { useState } from "react";
import { FORM_TRIGGERS } from "../fixtures";
import { Row, Section } from "../frame";

const noop = () => {};

/** Checkbox, radio group, switch and choice card states (spec §6.3). */
export function TogglesSection() {
  const [choice, choose] = useState("查看详情");
  const [plain, setPlain] = useState("webhook");
  const [card, setCard] = useState("cron");
  const [on, setOn] = useState(true);
  const [off, setOff] = useState(false);
  return (
    <Section title="选择控件" note="复选框支持多选和半选，单选组只选一项，开关用于切换状态。">
      <Row label="复选框">
        <Checkbox checked={false} onChange={noop} label="未选" />
        <Checkbox checked onChange={noop} label="选中" />
        <Checkbox checked="indeterminate" onChange={noop} label="半选" />
        <Checkbox checked={false} disabled onChange={noop} label="禁用" />
        <Checkbox checked disabled onChange={noop} label="禁用 · 选中" />
      </Row>
      <Row label="单选">
        <RadioGroup
          label="触发方式"
          value={plain}
          onChange={setPlain}
          options={FORM_TRIGGERS.map((o) => ({ value: o.value, label: o.label }))}
        />
        <RadioGroup
          label="触发方式（禁用）"
          value="webhook"
          disabled
          onChange={noop}
          options={FORM_TRIGGERS.map((o) => ({ value: o.value, label: o.label }))}
        />
      </Row>
      <Row label="用量">
        <Stack gap={4}>
          <Text variant="small">5 小时额度已用 25%</Text>
          <UsageMeter label="5 小时额度已用" pct={25} />
          <Text variant="small">7 天额度已用 68%</Text>
          <UsageMeter label="7 天额度已用" pct={68} />
        </Stack>
      </Row>
      <Row label="剩余额度">
        <Card action={{ label: "查看额度详情", onSelect: () => choose("已打开详情") }}>
          <Stack gap={8}>
            {[75, 20, 5].map((pct) => (
              <Stack key={pct} gap={4}>
                <Text variant="small">剩余 {pct}%</Text>
                <UsageMeter label={`剩余 ${pct}%`} pct={pct} remaining />
              </Stack>
            ))}
            <Button onClick={() => choose("已刷新")}>刷新</Button>
            <Text variant="small">{choice}</Text>
          </Stack>
        </Card>
      </Row>
      <Row label="开关">
        <Stack direction="row" gap={8} align="center">
          <Switch label="开" checked={on} onChange={setOn} />
          <Text variant="small" tone="muted">
            开
          </Text>
        </Stack>
        <Stack direction="row" gap={8} align="center">
          <Switch label="关" checked={off} onChange={setOff} />
          <Text variant="small" tone="muted">
            关
          </Text>
        </Stack>
        <Stack direction="row" gap={8} align="center">
          <Switch label="禁用" checked disabled onChange={noop} />
          <Text variant="small" tone="muted">
            禁用
          </Text>
        </Stack>
      </Row>
      <Row label="选项卡片">
        <Grid columns={1} gap={8}>
          <RadioGroup
            label="触发方式（卡片）"
            variant="card"
            value={card}
            onChange={setCard}
            options={FORM_TRIGGERS}
          />
        </Grid>
      </Row>
    </Section>
  );
}
