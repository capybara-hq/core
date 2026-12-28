import type { ComponentType } from "react";

/** Every design name this package forwards to the host (one source for the package and its tests). */
export const DESIGN_NAMES = [
  "ActionRow",
  "Avatar",
  "AvatarStack",
  "Badge",
  "Board",
  "Button",
  "Card",
  "CardGrid",
  "CellTitle",
  "Checkbox",
  "CopyCode",
  "CopyField",
  "DangerConfirm",
  "DataTable",
  "DetailPage",
  "Dialog",
  "Disclosure",
  "EmptyState",
  "Field",
  "FilterChip",
  "FormPage",
  "FormSection",
  "Icon",
  "Input",
  "ItemList",
  "ItemListItem",
  "Kbd",
  "KeyValue",
  "LinkButton",
  "ListPage",
  "Logo",
  "Markdown",
  "Menu",
  "ObjectCard",
  "PersonName",
  "Popover",
  "PrincipalPicker",
  "PropertySection",
  "RadioGroup",
  "Segmented",
  "Select",
  "SettingsPage",
  "Sheet",
  "Spinner",
  "Stack",
  "StatusMark",
  "Switch",
  "Tabs",
  "Text",
  "TextLink",
  "Textarea",
  "Tooltip",
  "UsageMeter",
  "ViewBlocks",
] as const;

export type DesignName = (typeof DESIGN_NAMES)[number];

type HostDesign = Record<string, ComponentType<never>>;
interface ClientHostGlobal {
  design: HostDesign;
}
const HOST_KEY = "__CAPYBARA_CLIENT_HOST__";
interface GlobalWithClientHost {
  [HOST_KEY]?: ClientHostGlobal | undefined;
}

/** The host's design components (the host sets the global before it loads a client entry). */
export function clientHost(): ClientHostGlobal | undefined {
  return (globalThis as GlobalWithClientHost)[HOST_KEY];
}

export function setClientHost(host: ClientHostGlobal | undefined): void {
  (globalThis as GlobalWithClientHost)[HOST_KEY] = host;
}
