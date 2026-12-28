"use client";

/**
 * The template editor's sections (ruling P4-12), for owner-org admins: each edits its part of the
 * definition over the saved one and saves the whole definition as a new version (`useTemplateSave`,
 * with `expectedVersion`). Each keeps its own draft and action row, as the agent page's sections.
 */
export { BasicsEdit } from "./edit-sections/BasicsEdit";
export { ConnectorsEdit } from "./edit-sections/ConnectorsEdit";
export { ModelEdit } from "./edit-sections/ModelEdit";
export { PromptEdit } from "./edit-sections/PromptEdit";
export { QuickActionsEdit } from "./edit-sections/QuickActionsEdit";
export { SkillsEdit } from "./edit-sections/SkillsEdit";
export { SubagentsEdit } from "./edit-sections/SubagentsEdit";
export { ToolsEdit } from "./edit-sections/ToolsEdit";
