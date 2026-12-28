"use client";

import { Stack } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConfigIssue, JsonSchema } from "../../lib/json-schema";
import { FormError } from "../form-error";
import type { Ctx } from "./config-form/context";
import { Root } from "./config-form/structure";
import {
  buildTree,
  type ConfigSecretEntry,
  type Draft,
  enclosingItem,
  type FieldMeta,
  fromDraft,
  type IssueText,
  isEditedPath,
  issueLabel,
  mapIssues,
  type NodeProblem,
  nodeId,
  type ObjectNode,
  type Segment,
  secretEntries,
  toDraft,
} from "./model";

export type { ConfigSecretEntry, FieldMeta, NodeProblem };

const EMPTY_EDITED: ReadonlySet<string> = new Set();

/** What the form reports on every change (and once on mount). */
export interface ConfigFormState {
  /** Client-side problems (required, type, limits); a save waits until there are none. */
  problems: NodeProblem[];
  /** The draft differs from the one the form opened with. */
  dirty: boolean;
}

function mapFormIssues({
  tree,
  value,
  issues,
  fieldsKey,
  words,
  sectionOf,
  t,
}: {
  tree: ObjectNode;
  value: unknown;
  issues: readonly ConfigIssue[];
  fieldsKey: string | null;
  words: (x: IssueText) => string;
  sectionOf: ((key: string) => string | undefined) | undefined;
  t: ReturnType<typeof useTranslations<"configForm">>;
}): { byNode: Map<string, string>; form: string[] } {
  if (fieldsKey === null) return mapIssues(tree, value, issues, words);
  // Issues on fields another section draws (a failed save names them too): listed above the
  // form by label and section, never dropped with the fields this form leaves out.
  const keep = new Set(fieldsKey.split("\n"));
  const top = (i: ConfigIssue) => String(i.segments?.[0] ?? i.path.split(".")[0]);
  const mine = issues.filter((i) => keep.has(top(i)));
  const r = mapIssues(tree, value, mine, words);
  const form = [...r.form];
  for (const issue of issues) {
    if (keep.has(top(issue))) continue;
    const one = mapIssues(tree, value, [issue], words);
    const message = [...one.byNode.values()][0] ?? issue.message;
    const field = issueLabel(tree, issue);
    const section = sectionOf?.(top(issue));
    form.push(
      section === undefined
        ? t("issueAt", { field, message })
        : t("issueIn", { field, section, message }),
    );
  }
  return { byNode: r.byNode, form };
}

function addClientMessages({
  messages,
  problems,
  pristine,
  showRequired,
  draft,
  fresh,
  seen,
  problemText,
}: {
  messages: Map<string, string>;
  problems: readonly NodeProblem[];
  pristine: boolean;
  showRequired: boolean;
  draft: Draft;
  fresh: ReadonlySet<string>;
  seen: ReadonlySet<string>;
  problemText: (p: NodeProblem) => string;
}): void {
  // Client problems: type and limit problems at once, missing values (an empty field, a list
  // without its items) once the person edited.
  for (const p of problems) {
    const missing = p.kind === "required" || p.kind === "minItems";
    if (messages.has(p.id) || (pristine && missing)) continue;
    if (missing && !showRequired) {
      const at = enclosingItem(draft, p.segments);
      if (at !== null && fresh.has(at.key) && !seen.has(`${at.key}|${at.rel}`)) continue;
    }
    messages.set(p.id, problemText(p));
  }
}

/**
 * One renderer for every extension config form (extension config forms spec §5): deployment, org
 * and channel connection config, the catalog install wizard and the upgrade dialog. Draws the
 * JSON Schema's tree with its `x-ui` hints: nested objects as `Subsection`s (sections and an
 * "Advanced" disclosure; never a card inside the box the form sits in), arrays of objects as a
 * `Repeater` (divided rows inside a box; compact `FieldRow`s for `layout: "row"` items),
 * records as a `KeyValueEditor`, secrets as keep / replace / clear inputs, unions as JSON.
 *
 * `value` is where the form starts: it keeps its own draft and reports the value to save, the
 * secret entries of records drawn per item (deployment only) and its problems through
 * `onChange`; a caller resets it by remounting (a `key`). In the value, a secret left alone is
 * `undefined`, a cleared one `null`, a replaced one its new value.
 */
export function ConfigForm({
  schema,
  value,
  meta = {},
  issues = [],
  disabled = false,
  showRequired = false,
  fields,
  sectionOf,
  onChange,
}: {
  schema: JsonSchema | null | undefined;
  value: unknown;
  meta?: Record<string, FieldMeta>;
  /** Server issues (the view's, or a failed save's); unmapped ones are listed above the form. */
  issues?: readonly ConfigIssue[];
  disabled?: boolean;
  /** Show missing required values before any edit (a wizard's Next was pressed). */
  showRequired?: boolean;
  /**
   * Draw only these top-level keys (one capability section of an extension page). The reported
   * value still carries the other keys as they opened, and only these keys' problems count.
   */
  fields?: readonly string[];
  /**
   * With `fields`: the title of the page section that draws a top-level key. A server issue on a
   * field this form does not draw is listed above the form with the field's label and that title.
   */
  sectionOf?: (key: string) => string | undefined;
  onChange(value: unknown, secretEntries: ConfigSecretEntry[], state: ConfigFormState): void;
}) {
  const t = useTranslations("configForm");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const tree = useMemo(() => buildTree(schema, locale), [schema, locale]);
  const [baseline] = useState(() => toDraft(tree, value));
  const [draft, setDraft] = useState(baseline);
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const metaMap = useMemo(() => new Map(Object.entries(meta)), [meta]);
  // Items added in this session: their missing values stay quiet until the field was left.
  const fresh = useRef(new Set<string>());
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const touch = useCallback((segs: readonly Segment[]) => {
    const at = enclosingItem(draftRef.current, segs);
    if (at === null || !fresh.current.has(at.key)) return;
    setSeen((prev) => {
      const id = `${at.key}|${at.rel}`;
      if (prev.has(id)) return prev;
      return new Set(prev).add(id);
    });
  }, []);
  const fieldsKey = fields === undefined ? null : fields.join("\n");
  // The part of the tree this form draws (all of it without `fields`).
  const shown = useMemo<ObjectNode>(() => {
    if (fieldsKey === null) return tree;
    const keep = new Set(fieldsKey.split("\n"));
    return { ...tree, children: tree.children.filter((c) => keep.has(c.key)) };
  }, [tree, fieldsKey]);
  const result = useMemo(() => {
    const r = fromDraft(tree, draft, {
      secretSet: (p) => new Map(Object.entries(metaRef.current)).get(p)?.secretSet === true,
    });
    if (fieldsKey === null) return r;
    const keep = new Set(fieldsKey.split("\n"));
    return { ...r, problems: r.problems.filter((p) => keep.has(String(p.segments[0]))) };
  }, [tree, draft, fieldsKey]);
  const entries = useMemo(
    () => secretEntries(tree, draft, baseline, metaRef.current),
    [tree, draft, baseline],
  );
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // ssr-exempt: reports the draft to the caller (no fetch)
  useEffect(() => {
    onChangeRef.current(result.value, entries, {
      problems: result.problems,
      dirty: draft !== baseline,
    });
  }, [result, entries, draft, baseline]);

  // Paths edited since the current `issues` array arrived; a new `issues` reference
  // (e.g. from a failed save) resets the set so fresh server issues show again.
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  const [editedState, setEditedState] = useState<{
    issues: readonly ConfigIssue[];
    ids: ReadonlySet<string>;
  }>({ issues, ids: EMPTY_EDITED });
  const edited = editedState.issues === issues ? editedState.ids : EMPTY_EDITED;
  const markEdited = useCallback((segs: readonly Segment[]) => {
    const id = nodeId(segs);
    setEditedState((prev) => {
      const base = prev.issues === issuesRef.current ? prev.ids : EMPTY_EDITED;
      if (base.has(id)) {
        return prev.issues === issuesRef.current ? prev : { issues: issuesRef.current, ids: base };
      }
      return { issues: issuesRef.current, ids: new Set(base).add(id) };
    });
  }, []);

  // Server issues in the page's words: the kernel's generated English never reaches the form.
  const issueWords = (x: IssueText): string =>
    x.limit !== undefined ? t(`errors.${x.key}`, { limit: x.limit }) : t(`errors.${x.key}`);
  const issueWordsRef = useRef(issueWords);
  issueWordsRef.current = issueWords;
  const sectionOfRef = useRef(sectionOf);
  sectionOfRef.current = sectionOf;
  const mapped = useMemo(
    () =>
      mapFormIssues({
        tree,
        value: result.value,
        issues,
        fieldsKey,
        words: (x) => issueWordsRef.current(x),
        sectionOf: sectionOfRef.current,
        t,
      }),
    [tree, result, issues, fieldsKey, t],
  );
  const messages = new Map<string, string>();
  for (const [id, message] of mapped.byNode) {
    if (!isEditedPath(id, edited)) messages.set(id, message);
  }
  addClientMessages({
    messages,
    problems: result.problems,
    pristine: draft === baseline && !showRequired,
    showRequired,
    draft,
    fresh: fresh.current,
    seen,
    problemText: (p) => {
      if (p.kind === "minItems" && p.limit === 1) return t("errors.addOne");
      return issueWords(p.limit !== undefined ? { key: p.kind, limit: p.limit } : { key: p.kind });
    },
  });
  const ctx: Ctx = {
    meta: metaMap,
    disabled,
    value: result.value,
    messages,
    fresh: fresh.current,
    touch,
    markEdited,
  };

  if (shown.children.length === 0) return null;
  return (
    <Stack gap={16}>
      {mapped.form.length > 0 && <FormError message={t("issues")} extra={mapped.form} />}
      <Root node={shown} draft={draft} set={setDraft} ctx={ctx} />
    </Stack>
  );
}
