import { splitSqlStatements } from "@capybara-hq/kernel";
import { hasSqlDetails, type ParseResult, parse } from "libpg-query";
import type { Finding } from "./source.js";

type SqlNode = Record<string, unknown>;

const builtinSchemas = new Set(["pg_catalog", "information_schema"]);
// These AST fields carry object names. A ColumnRef instead includes the trailing column,
// so its two-part form is an alias or a table reference.
const qualifiedFields = [
  "names",
  "funcname",
  "objname",
  "defnames",
  "domainname",
  "collname",
  "collation",
  "opclass",
  "opclassname",
  "opfamilyname",
  "useOp",
  "handler_name",
  "conversion_name",
  "func_name",
  "dictname",
  "cfgname",
] as const;
const tableMemberKinds = new Set([
  "OBJECT_COLUMN",
  "OBJECT_POLICY",
  "OBJECT_RULE",
  "OBJECT_TABCONSTRAINT",
  "OBJECT_TRIGGER",
]);
const relationWrites = new Set([
  "AlterPolicyStmt",
  "AlterSeqStmt",
  "AlterTableStmt",
  "CreateForeignTableStmt",
  "CreatePolicyStmt",
  "CreateSeqStmt",
  "CreateTrigStmt",
  "CreateStmt",
  "DeleteStmt",
  "IndexStmt",
  "InsertStmt",
  "IntoClause",
  "MergeStmt",
  "RefreshMatViewStmt",
  "ReindexStmt",
  "RuleStmt",
  "TruncateStmt",
  "UpdateStmt",
  "ViewStmt",
]);
const relationFields = new Set(["relation", "relations", "rel", "view", "table", "base"]);
const definitionFields = new Set(["defnames", "domainname", "opclassname"]);

const record = (value: unknown): SqlNode | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as SqlNode)
    : undefined;
const identifier = (value: unknown) => {
  const name = record(record(value)?.String)?.sval;
  return typeof name === "string" ? name : undefined;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const parts = (value: unknown) => list(record(record(value)?.List)?.items ?? value);
const qualifier = (name: unknown, unqualifiedLength = 1) =>
  identifier(parts(name).at(-unqualifiedLength - 1));

type SchemaReport = (schema: unknown, location: unknown, ownOnly?: boolean) => void;

function objectSchemaOf(name: unknown, objectType: unknown, schemaObject: boolean): unknown {
  if (schemaObject) return identifier(name);
  // PostgreSQL prefixes an operator class or family name with its access method.
  const names = parts(name);
  if (objectType === "OBJECT_OPCLASS" || objectType === "OBJECT_OPFAMILY") {
    return qualifier(names.slice(1));
  }
  return qualifier(
    names,
    typeof objectType === "string" && tableMemberKinds.has(objectType) ? 2 : 1,
  );
}

function inspectQualifiedFields(node: SqlNode, tag: string, report: SchemaReport): void {
  const { location } = node;
  for (const field of qualifiedFields) {
    const suffix = field === "names" && node.pct_type === true ? 2 : 1;
    const target =
      (field === "funcname" && tag === "CreateFunctionStmt") || definitionFields.has(field);
    report(qualifier(node[field], suffix), location, target);
  }
}

function inspectOptionSchemas(node: SqlNode, report: SchemaReport): void {
  for (const option of list(node.options)) {
    const entry = record(record(option)?.DefElem);
    if (entry?.defname === "schema") report(identifier(entry.arg), entry.location, true);
    if (entry?.defname === "schemas") {
      for (const name of parts(entry.arg)) report(identifier(name), entry.location, true);
    }
  }
}

function inspectStatementSchemas(
  node: SqlNode,
  tag: string,
  schemaObject: boolean,
  report: SchemaReport,
): void {
  const { location } = node;
  if (tag === "CreateSchemaStmt") {
    report(node.schemaname ?? record(node.authrole)?.rolename, location, true);
  }
  if (tag === "RenameStmt" && schemaObject) {
    report(node.subname, location, true);
    report(node.newname, location, true);
  }
  report(node.newschema, location, true);
  if (tag === "ImportForeignSchemaStmt") report(node.local_schema, location, true);
  if (tag === "CreateExtensionStmt" || tag === "AlterDefaultPrivilegesStmt") {
    inspectOptionSchemas(node, report);
  }
}

function inspectNames(value: unknown, report: SchemaReport, tag = "", ownOnly = false) {
  if (Array.isArray(value)) {
    for (const item of value) inspectNames(item, report, tag, ownOnly);
    return;
  }
  const node = record(value);
  if (!node) return;
  const { location } = node;
  if (typeof node.relname === "string") report(node.schemaname, location, ownOnly);
  inspectQualifiedFields(node, tag, report);
  report(qualifier(node.typeName), location, true);
  if (tag === "ColumnRef") report(qualifier(node.fields, 2), location);
  if (tag === "A_Expr") report(qualifier(node.name), location);

  // Non-relation DDL names are represented as identifier lists, often without a location.
  const objectType = node.objtype ?? node.objectType ?? node.removeType ?? node.renameType;
  const schemaObject =
    objectType === "OBJECT_SCHEMA" || node.targtype === "ACL_TARGET_ALL_IN_SCHEMA";
  report(objectSchemaOf(node.object, objectType, schemaObject), location, true);
  for (const object of list(node.objects)) {
    report(objectSchemaOf(object, objectType, schemaObject), location, true);
  }
  inspectStatementSchemas(node, tag, schemaObject, report);

  const writesRelation = relationWrites.has(tag) || (tag === "CopyStmt" && node.is_from === true);
  for (const [key, child] of Object.entries(node)) {
    inspectNames(child, report, key, ownOnly || (writesRelation && relationFields.has(key)));
  }
}

/** Inspect parsed PostgreSQL names, without treating literals or procedural code as SQL. */
export async function checkMigrationSchema(
  file: string,
  source: string,
  own: string,
): Promise<Finding[]> {
  let parsed: ParseResult;
  try {
    parsed = await parse(source);
  } catch (error) {
    if (!hasSqlDetails(error)) throw error;
    // Parser errors use zero-based Unicode character positions. AST locations below are bytes.
    const offset = Math.max(0, error.sqlDetails.cursorPosition);
    return [
      {
        file,
        line: Array.from(source).slice(0, offset).join("").split("\n").length,
        rule: "migration-sql-syntax",
        message: error.message,
      },
    ];
  }

  const bytes = Buffer.from(source);
  const lineAt = (offset: number) => bytes.subarray(0, offset).toString().split("\n").length;
  const findings: Finding[] = [];
  for (const raw of parsed.stmts ?? []) {
    const lines = new Map<string, number>();
    const start = raw.stmt_location ?? 0;
    const end = raw.stmt_len ? start + raw.stmt_len : undefined;
    const firstLine = splitSqlStatements(bytes.subarray(start, end).toString())[0]?.line ?? 1;
    const statementLine = lineAt(start) + firstLine - 1;
    inspectNames(raw.stmt, (schema, location, ownOnly) => {
      if (
        typeof schema !== "string" ||
        schema === own ||
        (!ownOnly && builtinSchemas.has(schema))
      ) {
        return;
      }
      const line = typeof location === "number" && location >= 0 ? lineAt(location) : statementLine;
      lines.set(schema, Math.min(lines.get(schema) ?? line, line));
    });
    for (const [schema, line] of [...lines].sort((a, b) => a[1] - b[1])) {
      findings.push({
        file,
        line,
        rule: "migration-foreign-schema",
        message: `plugin migrations cannot reference schema ${JSON.stringify(schema)}; use unqualified names or the plugin's own schema ${JSON.stringify(own)}`,
      });
    }
  }
  return findings;
}
