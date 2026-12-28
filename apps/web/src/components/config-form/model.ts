/**
 * The config form model (extension config forms spec §5): a JSON Schema with `x-ui` hints becomes a
 * tree of nodes; a value becomes a draft (what the inputs hold: text for numbers, rows for records,
 * secret operations) and back, with the client-side checks; server issues map onto the nodes by
 * their path. Pure: no React, no i18n (problem kinds are translated by the form).
 *
 * Node ids are value paths: property names and array indexes (`endpoints/#0/models/#1/id`, see
 * {@link nodeId}); a secret drawn per item adds `$secret:<record path>` after the item's path.
 */

export { fromDraft, newItemDraft, newItemKey, toDraft } from "./model/drafts";
export {
  isEditedPath,
  isMissingIssue,
  issueLabel,
  issueText,
  mapIssues,
  nonMissingIssues,
} from "./model/issues";
export { secretEntries } from "./model/secrets";
export {
  allItemSecretPaths,
  enclosingItem,
  getPath,
  hasConfigFields,
  itemText,
  itemTitle,
  nodeId,
  sameJson,
  setPath,
  within,
} from "./model/shared";
export { buildTree } from "./model/tree";
export type {
  ArrayNode,
  ConfigNode,
  ConfigPreset,
  ConfigSecretEntry,
  ConfigSection,
  ConfigWidget,
  Draft,
  FieldMeta,
  FromDraftOptions,
  IssueKey,
  IssueText,
  ItemDraft,
  ItemSecretNode,
  JsonNode,
  Locale,
  NodeProblem,
  ObjectNode,
  ProblemKind,
  RecordNode,
  ScalarNode,
  ScalarOption,
  SecretNode,
  SecretOp,
  Segment,
} from "./model/types";
