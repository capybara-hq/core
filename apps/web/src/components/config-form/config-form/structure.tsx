"use client";

import {
  Disclosure,
  FieldRow,
  FieldRowGroup,
  Repeater,
  type RepeaterItem,
  Stack,
  Subsection,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import {
  type ArrayNode,
  type ConfigNode,
  type Draft,
  type ItemDraft,
  itemText,
  itemTitle,
  newItemDraft,
  newItemKey,
  nodeId,
  type ObjectNode,
  type ScalarNode,
  type Segment,
  toDraft,
} from "../model";
import {
  apply,
  type Ctx,
  childSetter,
  edit,
  fieldOf,
  fieldsOf,
  hasMessageIn,
  isLocked,
  itemsOf,
  type NodeProps,
  type SetDraft,
  valueAt,
} from "./context";
import { Group, JsonField, LinesField, RecordField, RowCheckbox, ScalarField } from "./fields";
import { ItemSecretField, SecretField } from "./secret-fields";

export function Root({
  node,
  draft,
  set,
  ctx,
}: {
  node: ObjectNode;
  draft: Draft;
  set: SetDraft;
  ctx: Ctx;
}) {
  const plain = node.children.filter(
    (c) => c.section === undefined || !node.sections.some((s) => s.id === c.section),
  );
  return (
    <Stack gap={24}>
      {plain.length > 0 && (
        <Children node={node} only={plain} draft={draft} set={set} segs={[]} ctx={ctx} />
      )}
      {node.sections.map((s) => {
        const only = node.children.filter((c) => c.section === s.id);
        if (only.length === 0) return null;
        return (
          <Stack key={s.id} gap={12}>
            <Stack gap={4}>
              <Text variant="h3">{s.label}</Text>
              {s.help !== undefined && (
                <Text variant="small" tone="muted">
                  {s.help}
                </Text>
              )}
            </Stack>
            <Children node={node} only={only} draft={draft} set={set} segs={[]} ctx={ctx} />
          </Stack>
        );
      })}
    </Stack>
  );
}

/** An object's children stacked, the `advanced` ones under an "Advanced" disclosure. */
function Children({
  node,
  only,
  draft,
  set,
  segs,
  ctx,
}: {
  node: ObjectNode;
  only?: ConfigNode[];
  draft: Draft;
  set: SetDraft;
  segs: Segment[];
  ctx: Ctx;
}) {
  const t = useTranslations("configForm");
  const fields = fieldsOf(draft);
  const children = only ?? node.children;
  const draw = (c: ConfigNode) => (
    <Node
      key={c.key}
      node={c}
      draft={fieldOf(fields, c.key) ?? toDraft(c, undefined)}
      set={childSetter(set, c)}
      segs={[...segs, c.key]}
      itemFields={fields}
      ctx={ctx}
    />
  );
  const main = children.filter((c) => !c.advanced);
  const advanced = children.filter((c) => c.advanced);
  return (
    <Stack gap={16}>
      {main.map(draw)}
      {advanced.length > 0 && (
        <Disclosure
          summary={t("advanced")}
          defaultOpen={advanced.some((c) => hasMessageIn(ctx, nodeId([...segs, c.key])))}
        >
          <Stack gap={16}>{advanced.map(draw)}</Stack>
        </Disclosure>
      )}
    </Stack>
  );
}

function Node(props: NodeProps) {
  const { node, draft, set, segs, ctx } = props;
  switch (node.kind) {
    case "object":
      // A nested object is a subsection of the box it sits in (spec §1 "One box is enough",
      // §6.32): its title as an h3, its help, its fields under the guide; never a Card.
      return (
        <Subsection title={node.label} {...(node.help !== undefined && { description: node.help })}>
          <Children node={node} draft={draft} set={set} segs={segs} ctx={ctx} />
        </Subsection>
      );
    case "array":
      return node.item.kind === "object" ? (
        <ArrayField {...props} node={node} />
      ) : (
        <LinesField {...props} node={node} />
      );
    case "record":
      return <RecordField {...props} node={node} />;
    case "secret":
      return <SecretField {...props} node={node} />;
    case "itemSecret":
      return <ItemSecretField {...props} node={node} />;
    case "json":
      return <JsonField {...props} />;
    case "scalar":
      return <ScalarField {...props} node={node} />;
  }
}

/** Moves `key` to index `to`. */
function moved<T extends { key: string }>(list: T[], key: string, to: number): T[] {
  const item = list.find((x) => x.key === key);
  if (!item) return list;
  const rest = list.filter((x) => x.key !== key);
  rest.splice(to, 0, item);
  return rest;
}

function ArrayField({ node, draft, set, segs, ctx }: NodeProps & { node: ArrayNode }) {
  const t = useTranslations("configForm");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const items = draft.t === "array" ? draft.items : [];
  const item = node.item as ObjectNode;
  const rows = item.layout === "row";
  const off = isLocked(node, ctx);
  const values = valueAt(ctx.value, segs);
  const fallbackAddLabel = node.label ? t("addNamed", { label: node.label }) : t("add");
  const list: RepeaterItem[] = items.map((it, i) => {
    const id = nodeId([...segs, i]);
    const itemValue = Array.isArray(values) ? values[i] : undefined;
    const invalid = hasMessageIn(ctx, id);
    const setItem: SetDraft = (u) =>
      set((prev) => ({
        t: "array",
        items: itemsOf(prev).map((x) =>
          x.key === it.key ? { ...x, draft: apply(u, x.draft) } : x,
        ),
      }));
    const body = rows ? (
      <ItemRow
        key={it.key}
        node={item}
        draft={it.draft}
        set={setItem}
        segs={[...segs, i]}
        ctx={ctx}
        first={i === 0}
      />
    ) : (
      <Children
        key={it.key}
        node={item}
        draft={it.draft}
        set={setItem}
        segs={[...segs, i]}
        ctx={ctx}
      />
    );
    const title = itemTitle(node, itemValue) || t("itemN", { n: i + 1 });
    const subtitle = itemText(node.subtitle, itemValue);
    return {
      key: it.key,
      title,
      ...(subtitle !== "" && { subtitle }),
      body,
      ...(invalid && { invalid: true }),
      ...(!rows && { collapsed: collapsed.has(it.key) && !invalid }),
    };
  });
  return (
    <Group node={node} segs={segs} ctx={ctx}>
      <Repeater
        label={node.label}
        variant={rows ? "rows" : "cards"}
        items={list}
        addLabel={node.addLabel ?? fallbackAddLabel}
        disabled={off}
        {...(node.minItems !== undefined && { min: node.minItems })}
        {...(node.maxItems !== undefined && { max: node.maxItems })}
        {...(node.presets.length > 0 && {
          presets: node.presets.map((p) => ({
            id: p.id,
            label: p.label,
            ...(p.help !== undefined && { help: p.help }),
          })),
        })}
        onAdd={(presetId) => {
          const preset = node.presets.find((p) => p.id === presetId);
          const added = { key: newItemKey(), draft: newItemDraft(node, preset?.values) };
          ctx.fresh.add(added.key);
          edit(set, ctx, segs)((prev) => ({ t: "array", items: [...itemsOf(prev), added] }));
        }}
        onRemove={(key) => {
          let removed: ItemDraft | undefined;
          let at = 0;
          const update = edit(set, ctx, segs);
          update((prev) => {
            const list = itemsOf(prev);
            at = list.findIndex((x) => x.key === key);
            removed = list[at];
            return { t: "array", items: list.filter((x) => x.key !== key) };
          });
          // Put the item back into the latest list (edits made since stay).
          return () =>
            update((prev) => {
              const list = itemsOf(prev);
              if (removed === undefined || list.some((x) => x.key === key)) return prev;
              const next = [...list];
              next.splice(Math.min(Math.max(at, 0), next.length), 0, removed);
              return { t: "array", items: next };
            });
        }}
        {...(node.reorder && {
          onMove: (key: string, to: number) =>
            edit(set, ctx, segs)((prev) => ({ t: "array", items: moved(itemsOf(prev), key, to) })),
        })}
        {...(!rows && {
          onToggle: (key: string) =>
            setCollapsed((s) => {
              const next = new Set(s);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            }),
        })}
      />
    </Group>
  );
}

/** One item of a `layout: "row"` array: a FieldRow, checkboxes grouped, advanced fields behind its toggle. */
function ItemRow({
  node,
  draft,
  set,
  segs,
  ctx,
  first,
}: {
  node: ObjectNode;
  draft: Draft;
  set: SetDraft;
  segs: Segment[];
  ctx: Ctx;
  first: boolean;
}) {
  const t = useTranslations("configForm");
  const fields = fieldsOf(draft);
  const props = (c: ConfigNode): NodeProps => ({
    node: c,
    draft: fieldOf(fields, c.key) ?? toDraft(c, undefined),
    set: childSetter(set, c),
    segs: [...segs, c.key],
    itemFields: fields,
    ctx,
  });
  const isBox = (c: ConfigNode) => c.kind === "scalar" && c.widget === "checkbox";
  const main = node.children.filter((c) => !c.advanced);
  const advanced = node.children.filter((c) => c.advanced);
  // Consecutive checkboxes form one group; their messages go under the row.
  const parts: ReactNode[] = [];
  for (let i = 0; i < main.length; i++) {
    const c = main[i] as ConfigNode;
    if (!isBox(c)) {
      parts.push(<Node key={c.key} {...props(c)} />);
      continue;
    }
    const boxes: ConfigNode[] = [];
    while (i < main.length && isBox(main[i] as ConfigNode)) boxes.push(main[i++] as ConfigNode);
    i--;
    const draw = (b: ConfigNode) => (
      <RowCheckbox key={b.key} {...props(b)} node={b as ScalarNode} />
    );
    parts.push(
      boxes.length === 1 ? (
        draw(boxes[0] as ConfigNode)
      ) : (
        <FieldRowGroup key={`group-${boxes[0]?.key}`} label={t("options")}>
          {boxes.map(draw)}
        </FieldRowGroup>
      ),
    );
  }
  const boxMessages = node.children.filter(isBox).flatMap((b) => {
    const m = ctx.messages.get(nodeId([...segs, b.key]));
    return m === undefined ? [] : [`${b.label}: ${m}`];
  });
  const openAdvanced = advanced.some((c) => hasMessageIn(ctx, nodeId([...segs, c.key])));
  return (
    <Stack gap={4}>
      <FieldRow
        first={first}
        {...(openAdvanced && { defaultAdvancedOpen: true })}
        {...(advanced.length > 0 && {
          advanced: advanced.map((c) => <Node key={c.key} {...props(c)} />),
        })}
      >
        {parts}
      </FieldRow>
      {boxMessages.map((m) => (
        <Text key={m} variant="small" tone="fail" icon="circle-alert">
          {m}
        </Text>
      ))}
    </Stack>
  );
}
