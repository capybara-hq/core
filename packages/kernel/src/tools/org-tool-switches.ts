import { extensionToolKey } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type DisabledToolRef, extensionToolDisabled } from "../agents/definition.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ExtensionHost } from "../extensions/host.js";
import { extensionVisibleTo } from "../extensions/org-config.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { readOrgToolPolicies, readOrgToolPolicy } from "./org-tool-policies.js";

/** A live org agent whose current version can use an extension tool. */
export interface AffectedAgent {
  id: string;
  name: string;
}

/** Model-visible reason for a tool denied by the organization. */
export const toolTurnedOffReason = (key: string) =>
  `Tool ${key} is turned off in this organization`;

/** Broad-deny visibility and the affected-agent preview for an extension tool. */
@Injectable()
export class OrgToolSwitches {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "tools">,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  async offKeys(orgId: string): Promise<Set<string>> {
    const rules = await readOrgToolPolicies(this.db, orgId);
    return new Set(rules.filter((row) => row.policy === "deny").map((row) => row.toolKey));
  }

  async isToolOff(orgId: string, plugin: string, tool: string): Promise<boolean> {
    return (
      (await readOrgToolPolicy(this.db, orgId, extensionToolKey(plugin, tool))).policy === "deny"
    );
  }

  async affectedAgents(orgId: string, toolKey: string): Promise<AffectedAgent[]> {
    const tool = this.host.tools().find((t) => extensionToolKey(t.plugin, t.spec.name) === toolKey);
    if (tool === undefined || !(await extensionVisibleTo(this.db, orgId, tool.plugin))) return [];
    return this.agentsSelecting(orgId, tool.plugin, tool.spec.name);
  }

  /**
   * The org's live agents whose current version has extension tool `tool` of `plugin` on: tools
   * are on by default (tools default-on spec §4), so every agent that does not turn it off.
   */
  private async agentsSelecting(
    orgId: string,
    plugin: string,
    tool: string,
  ): Promise<AffectedAgent[]> {
    const rows = await this.db
      .selectFrom("agents as a")
      .where("a.is_direct", "=", false)
      .innerJoin("agent_versions as v", (j) =>
        j.onRef("v.agent_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
      )
      .select(["a.id", "v.definition"])
      .where("a.org_id", "=", orgId)
      .where("a.deleted_at", "is", null)
      .orderBy("a.id")
      .execute();
    const out: AffectedAgent[] = [];
    for (const r of rows) {
      const def = r.definition as { name?: unknown; disabledTools?: unknown } | null;
      const off = Array.isArray(def?.disabledTools)
        ? extensionToolDisabled(def.disabledTools as DisabledToolRef[], plugin, tool)
        : false;
      if (!off) out.push({ id: r.id, name: typeof def?.name === "string" ? def.name : r.id });
    }
    return out;
  }
}
