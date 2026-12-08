import {
  CtxReadError,
  PEOPLE_FIELD_KEY_PREFIX,
  PEOPLE_KEY,
  type PeopleCtx,
  type PeopleField,
} from "@capybara-hq/plugin-sdk";
import { currentScope, withOrgScope } from "../infra/database/org-scope.js";
import type { PluginReadsService } from "../plugin-reads/plugin-reads.service.js";

export function createPeopleContext(
  plugin: string,
  declared: readonly PeopleField[],
  backend: () => Pick<PluginReadsService, "peopleGet" | "peopleSearch">,
  approval: {
    require: (key: string) => Promise<void>;
    allows: (key: string) => boolean | Promise<boolean>;
    deny: (key: string) => never;
  },
): PeopleCtx {
  const checkOrg = (orgId: unknown) => {
    if (typeof orgId !== "string" || orgId === "") {
      throw new CtxReadError("invalid_args", "orgId is required");
    }
    const scope = currentScope();
    if (scope?.kind === "org" && scope.orgId !== orgId) {
      throw new CtxReadError("org_disabled", "People reads must stay in the invocation's org");
    }
  };
  const keyFor = (field: PeopleField) => `${PEOPLE_FIELD_KEY_PREFIX}${field}`;
  const grantedFields = async () => {
    const fields = await Promise.all(
      declared.map(async (field) => ((await approval.allows(keyFor(field))) ? [field] : [])),
    );
    return fields.flat();
  };

  return {
    async get(args) {
      const { orgId, accountIds } = args ?? {};
      checkOrg(orgId);
      if (!Array.isArray(accountIds)) {
        throw new CtxReadError("invalid_args", "accountIds must be a list");
      }
      const ids = [...accountIds];
      await approval.require(PEOPLE_KEY);
      const fields = await grantedFields();
      return withOrgScope(orgId, () => backend().peopleGet(plugin, orgId, ids, fields));
    },
    async search(args) {
      const { orgId, query, limit } = args ?? {};
      checkOrg(orgId);
      await approval.require(PEOPLE_KEY);
      for (const field of ["name", "active"] as const) {
        const key = keyFor(field);
        if (!declared.includes(field)) approval.deny(key);
        await approval.require(key);
      }
      const avatar = declared.includes("avatar") && (await approval.allows(keyFor("avatar")));
      return withOrgScope(orgId, () => backend().peopleSearch(plugin, orgId, query, limit, avatar));
    },
  };
}
