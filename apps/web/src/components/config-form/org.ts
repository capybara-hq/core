import type { OrgOverrideView } from "../../lib/extensions";
import type { JsonSchema } from "../../lib/json-schema";
import { fieldsSchema } from "./deployment";
import { type FieldMeta, getPath, sameJson, setPath } from "./model";

type Obj = Record<string, unknown>;

/** What the org form draws for an {@link OrgOverrideView}. */
export interface OverrideForm {
  schema: JsonSchema;
  value: Obj;
  meta: Record<string, FieldMeta>;
}

function buildFieldMeta(
  f: OrgOverrideView["fields"][number],
  copy: boolean,
  issued: ReadonlySet<string>,
): { meta: FieldMeta; isRequired: boolean } {
  const m: FieldMeta = {};
  if (!copy && !f.secret) m.platform = f.platform;
  if (!f.secret) return { meta: m, isRequired: false };
  const set = copy ? f.org?.set === true : f.platform.set === true;
  if (!set) m.secretState = "unset";
  else m.secretState = copy ? "own" : "platform";
  m.secretSet = copy && set;
  const isRequired = (!copy && f.platform.set === true) || issued.has(f.path);
  return { meta: m, isRequired };
}

/**
 * An org's config (`GET …/overrides`) → the form: every field is overridable and shows the
 * platform's value while the org follows it and the copy's own once there is one; a secret shows
 * whose it is, never a value. While following,
 * the secrets the platform holds are required, so the first edit comes with the org's own keys
 * (spec A §5.4); with a copy, the secrets the kernel names in `issues` are.
 */
export function overrideForm(view: OrgOverrideView): OverrideForm {
  const copy = view.state === "copy";
  const issued = new Set(view.issues.map((i) => i.path));
  let value: Obj = {};
  const meta: Record<string, FieldMeta> = {};
  const required = new Set<string>();
  const fields: { path: string; secret: boolean; value?: unknown }[] = [];
  for (const f of view.fields) {
    const shown = copy ? f.org : f.platform;
    fields.push({ path: f.path, secret: f.secret, value: f.secret ? undefined : shown?.value });
    if (!f.secret && shown?.value !== undefined) value = setPath(value, f.path, shown.value);
    const { meta: m, isRequired } = buildFieldMeta(f, copy, issued);
    if (isRequired) required.add(f.path);
    meta[f.path] = m;
  }
  // Without the kernel's schema the form is built from the fields and the required secrets are
  // inferred above; with it, its own `required` decides.
  return { schema: view.schema ?? fieldsSchema(fields, required), value, meta };
}

/**
 * The `PUT …/overrides` `values`: non-secret fields whose value changed against `baseline`
 * (a cleared one is `null`) and secrets that were typed. With `fields` (one capability section's
 * top-level keys) only the paths under those keys.
 */
export function overrideValues(
  view: OrgOverrideView,
  baseline: unknown,
  value: unknown,
  fields?: readonly string[],
): Record<string, unknown> {
  const values: Obj = {};
  for (const f of view.fields) {
    if (fields !== undefined && !fields.includes(f.path.split(".")[0] ?? f.path)) continue;
    const now = getPath(value, f.path);
    if (f.secret) {
      if (now !== undefined) values[f.path] = now;
    } else if (!sameJson(getPath(baseline, f.path), now)) values[f.path] = now ?? null;
  }
  return values;
}
