import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { PluginGuides } from "../../extensions/plugin-guides.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { ComponentPromotion, PreparedPromotion } from "../component-promotion.js";
import type { ComponentKind, ComponentRow } from "../component-state.js";
import type { PluginInstaller } from "../plugin-install.js";
import type { PluginScope } from "../scope.js";
import type { ScopeWriter } from "../scope-writer.js";
import type {
  AuditOpts,
  ComponentScopePreview,
  ComponentTarget,
  ComponentView,
  ResolvedComponent,
  Target,
} from "./types.js";

/**
 * Live adapter exposing `ComponentScopeService` dependencies and methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional`
 * boundaries and `vi.spyOn` test seams keep working identically, and `db` always reads
 * the active transaction context lazily.
 */
export interface ComponentScopeHost {
  readonly db: KernelSchemaDb;
  readonly adminLock: SuperAdminLock;
  readonly scopeWriter: ScopeWriter;
  readonly orgLock: OrgLock;
  readonly promotion: ComponentPromotion;
  readonly guides: Pick<PluginGuides, "templateGuides">;
  readonly installer: PluginInstaller;
  readonly hints: HintPublisher;

  list(kind: ComponentKind): Promise<ComponentView[]>;
  view(kind: ComponentKind, id: string): Promise<ComponentView>;
  resolve(kind: ComponentKind, id: string): Promise<ResolvedComponent>;
  withPromotion<T>(
    kind: "skill" | "agent_template",
    orgRowId: string,
    write: (p: PreparedPromotion) => Promise<T>,
  ): Promise<T>;
  component(kind: ComponentKind, id: string, forUpdate: boolean): Promise<ComponentRow>;
  targetOf(c: ComponentRow, target: ComponentTarget, listed?: string[]): Promise<Target>;
  compute(
    c: ComponentRow,
    target: Target,
    x?: { hashId?: string; listed?: string[] },
  ): Promise<ComponentScopePreview>;
  writeScope(
    actor: string,
    kind: ComponentKind,
    id: string,
    target: { scope: PluginScope; orgs?: string[] } | { follow: true },
    hash: string,
    opts: AuditOpts,
    x: { hashId: string; promote?: PreparedPromotion },
  ): Promise<string>;
  writeDisabled(
    actor: string,
    kind: ComponentKind,
    id: string,
    disabled: boolean,
    hash: string | undefined,
    opts: AuditOpts,
  ): Promise<void>;
  writeShown(
    actor: string,
    kind: ComponentKind,
    id: string,
    shown: boolean,
    opts: AuditOpts,
    promote?: PreparedPromotion,
  ): Promise<string>;
}
