"use client";

import {
  Checkbox,
  Field,
  Input,
  KeyValueEditor,
  RadioGroup,
  Segmented,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import {
  type ArrayNode,
  type ConfigNode,
  nodeId,
  type RecordNode,
  type ScalarNode,
  type Segment,
} from "../model";
import { type Ctx, edit, isLocked, type NodeProps, useHelp } from "./context";

/** A Field with the node's label, help and message. */
export function NodeField({
  node,
  segs,
  ctx,
  children,
  help,
}: {
  node: ConfigNode;
  segs: Segment[];
  ctx: Ctx;
  children: ReactElement<Record<string, unknown>>;
  help?: string | undefined;
}) {
  const own = useHelp(node, segs, ctx);
  const error = ctx.messages.get(nodeId(segs));
  const text = [own, help].filter(Boolean).join(" · ");
  return (
    <Field
      label={node.label}
      required={node.required && node.default === undefined}
      {...(text !== "" && { help: text })}
      {...(error !== undefined && { error })}
    >
      {children}
    </Field>
  );
}

/** A group's visible label, help and message around a control that is no single input. */
export function Group({
  node,
  segs,
  ctx,
  children,
}: {
  node: ConfigNode;
  segs: Segment[];
  ctx: Ctx;
  children: ReactNode;
}) {
  const help = useHelp(node, segs, ctx);
  const error = ctx.messages.get(nodeId(segs));
  return (
    <Stack gap={8}>
      <Stack gap={4}>
        <Text>
          {node.label}
          {node.required && node.default === undefined ? " *" : ""}
        </Text>
        {help !== undefined && (
          <Text variant="small" tone="muted">
            {help}
          </Text>
        )}
      </Stack>
      {children}
      {error !== undefined && (
        <Text variant="small" tone="fail" icon="circle-alert">
          {error}
        </Text>
      )}
    </Stack>
  );
}

function tristateValue(bool: boolean | undefined): "default" | "on" | "off" {
  if (bool === undefined) return "default";
  return bool ? "on" : "off";
}

function OptionsField({
  node,
  segs,
  ctx,
  text,
  off,
  update,
}: {
  node: ScalarNode;
  segs: Segment[];
  ctx: Ctx;
  text: string;
  off: boolean;
  update: ReturnType<typeof edit>;
}) {
  const t = useTranslations("configForm");
  const options = node.options ?? [];
  if (node.widget === "radio") {
    return (
      <NodeField node={node} segs={segs} ctx={ctx}>
        <RadioGroup
          label={node.label}
          value={text}
          disabled={off}
          onChange={(v) => update({ t: "text", text: v })}
          options={options.map((o) => ({
            value: o.token,
            label: o.label,
            ...(o.help !== undefined && { description: o.help }),
          }))}
        />
      </NodeField>
    );
  }
  const chosen = options.find((o) => o.token === text);
  return (
    <NodeField node={node} segs={segs} ctx={ctx} help={chosen?.help}>
      <Select
        value={text}
        disabled={off}
        onChange={(e) => {
          update({ t: "text", text: e.target.value });
          ctx.touch(segs);
        }}
        options={[
          ...(text === "" || !(node.required && node.default === undefined)
            ? [{ value: "", label: t("none") }]
            : []),
          ...options.map((o) => ({ value: o.token, label: o.label })),
        ]}
      />
    </NodeField>
  );
}

function CheckboxNote({ error, help }: { error: string | undefined; help: string | undefined }) {
  if (error !== undefined) {
    return (
      <Text variant="small" tone="fail" icon="circle-alert">
        {error}
      </Text>
    );
  }
  if (help !== undefined) {
    return (
      <Text variant="small" tone="muted">
        {help}
      </Text>
    );
  }
  return null;
}

function BooleanField({
  node,
  segs,
  ctx,
  bool,
  off,
  help,
  error,
  update,
}: {
  node: ScalarNode;
  segs: Segment[];
  ctx: Ctx;
  bool: boolean | undefined;
  off: boolean;
  help: string | undefined;
  error: string | undefined;
  update: ReturnType<typeof edit>;
}) {
  const t = useTranslations("configForm");
  if (node.widget === "checkbox") {
    return (
      <Stack gap={4}>
        <Checkbox
          label={node.label}
          checked={bool === true}
          disabled={off}
          onChange={(v) => update({ t: "bool", value: v })}
        />
        <CheckboxNote error={error} help={help} />
      </Stack>
    );
  }
  if (node.widget === "tristate") {
    const v = tristateValue(bool);
    const opts = [
      { value: "default", label: t("tristate.default") },
      { value: "on", label: t("tristate.on") },
      { value: "off", label: t("tristate.off") },
    ];
    const pick = (x: string) =>
      update({ t: "bool", value: x === "default" ? undefined : x === "on" });
    return (
      <NodeField node={node} segs={segs} ctx={ctx}>
        {off ? (
          <Select value={v} disabled options={opts} onChange={() => {}} />
        ) : (
          <Segmented fill label={node.label} value={v} options={opts} onChange={pick} />
        )}
      </NodeField>
    );
  }
  return (
    <NodeField node={node} segs={segs} ctx={ctx}>
      <Switch
        label={node.label}
        checked={bool === true}
        disabled={off}
        onChange={(v) => update({ t: "bool", value: v })}
      />
    </NodeField>
  );
}

export function ScalarField({ node, draft, set, segs, ctx }: NodeProps & { node: ScalarNode }) {
  const update = edit(set, ctx, segs);
  const off = isLocked(node, ctx);
  const help = useHelp(node, segs, ctx);
  const error = ctx.messages.get(nodeId(segs));
  const text = draft.t === "text" ? draft.text : "";
  const bool = draft.t === "bool" ? draft.value : undefined;
  if (node.options !== undefined) {
    return <OptionsField node={node} segs={segs} ctx={ctx} text={text} off={off} update={update} />;
  }
  if (node.type === "boolean") {
    return (
      <BooleanField
        node={node}
        segs={segs}
        ctx={ctx}
        bool={bool}
        off={off}
        help={help}
        error={error}
        update={update}
      />
    );
  }
  if (node.widget === "textarea") {
    return (
      <NodeField node={node} segs={segs} ctx={ctx}>
        <Textarea
          rows={4}
          value={text}
          disabled={off}
          {...(node.placeholder !== undefined && { placeholder: node.placeholder })}
          onChange={(e) => update({ t: "text", text: e.target.value })}
          onBlur={() => ctx.touch(segs)}
        />
      </NodeField>
    );
  }
  const numeric = node.type === "number" || node.type === "integer";
  const inputType = !numeric && node.widget === "url" ? "url" : "text";
  return (
    <NodeField node={node} segs={segs} ctx={ctx}>
      <Input
        type={inputType}
        {...(numeric && { inputMode: node.type === "integer" ? "numeric" : "decimal" })}
        spellCheck={false}
        value={text}
        disabled={off}
        {...(node.placeholder !== undefined && { placeholder: node.placeholder })}
        {...(node.unit !== undefined && { suffix: node.unit })}
        onChange={(e) => update({ t: "text", text: e.target.value })}
        onBlur={() => ctx.touch(segs)}
      />
    </NodeField>
  );
}

export function JsonField({ node, draft, set, segs, ctx }: NodeProps) {
  const t = useTranslations("configForm");
  const update = edit(set, ctx, segs);
  return (
    <NodeField
      node={node}
      segs={segs}
      ctx={ctx}
      help={node.help === undefined ? t("jsonHint") : undefined}
    >
      <Textarea
        code
        rows={4}
        value={draft.t === "text" ? draft.text : ""}
        disabled={isLocked(node, ctx)}
        onChange={(e) => update({ t: "text", text: e.target.value })}
        onBlur={() => ctx.touch(segs)}
      />
    </NodeField>
  );
}

export function LinesField({ node, draft, set, segs, ctx }: NodeProps & { node: ArrayNode }) {
  const t = useTranslations("configForm");
  const update = edit(set, ctx, segs);
  return (
    <NodeField node={node} segs={segs} ctx={ctx} help={t("linesHint")}>
      <Textarea
        rows={3}
        value={draft.t === "text" ? draft.text : ""}
        disabled={isLocked(node, ctx)}
        {...(node.placeholder !== undefined && { placeholder: node.placeholder })}
        onChange={(e) => update({ t: "text", text: e.target.value })}
        onBlur={() => ctx.touch(segs)}
      />
    </NodeField>
  );
}

export function RecordField({ node, draft, set, segs, ctx }: NodeProps & { node: RecordNode }) {
  const t = useTranslations("configForm");
  const update = edit(set, ctx, segs);
  return (
    <Group node={node} segs={segs} ctx={ctx}>
      <KeyValueEditor
        label={node.label}
        keyLabel={t("key")}
        valueLabel={t("value")}
        value={draft.t === "record" ? draft.rows : []}
        disabled={isLocked(node, ctx)}
        onChange={(rows) => update({ t: "record", rows })}
      />
    </Group>
  );
}

export function RowCheckbox({ node, draft, set, segs, ctx }: NodeProps & { node: ScalarNode }) {
  const update = edit(set, ctx, segs);
  return (
    <Checkbox
      label={node.label}
      checked={draft.t === "bool" && draft.value === true}
      disabled={isLocked(node, ctx)}
      onChange={(v) => update({ t: "bool", value: v })}
    />
  );
}
