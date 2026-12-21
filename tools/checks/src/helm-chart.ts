import { parse } from "yaml";

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Fields) : {};
function walk(value: unknown, visit: (o: Fields) => void) {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit);
    return;
  }
  if (!value || typeof value !== "object") return;
  visit(fields(value));
  for (const child of Object.values(value)) walk(child, visit);
}
const pinned = /^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9][a-z0-9._-]*)+@sha256:[a-f0-9]{64}$/;
export function checkChart(documents: unknown[], owner?: { name: string; key: string }): string[] {
  const errors: string[] = [];
  const owners = new Map<string, string>();
  if (owner) owners.set(owner.name, owner.key);
  // Identify the owner key even if another workload renames the file.
  for (const doc of documents)
    walk(doc, (o) => {
      const secret = fields(o.secret);
      if (typeof secret.name === "string" && Array.isArray(secret.items))
        for (const { path, key } of secret.items)
          if (path === "db-migration-url") owners.set(secret.name, key);
    });
  for (const doc of documents) {
    const { kind, metadata } = fields(doc);
    const hooks = String(fields(fields(metadata).annotations)["helm.sh/hook"] ?? "").split(",");
    const hook =
      kind === "Job" &&
      String(fields(metadata).name).endsWith("-migrate") &&
      hooks.includes("pre-install") &&
      hooks.includes("pre-upgrade");
    const fail = (reason: string) => errors.push(`${kind}/${fields(metadata).name}: ${reason}`);
    walk(doc, (o) => {
      if (o.kind === "Secret" || o.kind === "SecretList") fail("rendered Secret");
      if (o.secretKeyRef || o.secretRef) fail("use mounted Secret files");
      for (const key of ["image", "sandboxImage", "egressImage"])
        if (key in o && !pinned.test(String(o[key]))) fail("unpinned image");
      for (const key of ["containers", "initContainers", "ephemeralContainers"]) {
        const containers = o[key];
        if (Array.isArray(containers) && containers.some((c) => !fields(c).image))
          fail("missing image");
      }
      if (
        typeof o["config.yaml"] === "string" &&
        "migrationUrl" in fields(fields(parse(o["config.yaml"])).db)
      )
        fail("db.migrationUrl in ConfigMap");
      if (hook) return;
      if (
        "migrationUrl" in o ||
        Object.values(o).some(
          (v) =>
            typeof v === "string" &&
            /CAPYBARA_DB__MIGRATION_URL|db-migration-url|db\.migrationUrl/.test(v),
        )
      )
        fail("migration URL outside migration hook");
      const secret = fields(o.secret);
      const key = owners.get(String(secret.name ?? secret.secretName));
      if (key && (!Array.isArray(secret.items) || secret.items.some((i) => fields(i).key === key)))
        fail("migration key outside migration hook");
    });
  }
  return errors;
}
