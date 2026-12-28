// The composer's menus (spec §6.16.30): + (everything a person can add or use), `/` (skills and
// commands) and `@` (files and resources) share one shell anchored above the composer frame, a
// bottom sheet on compact. Typed triggers use the draft as their query. A panel reached from
// the add menu owns a separate search field so queries never leak into the draft.

export { rankComposerMenu, useComposerMenu } from "./composer-menu/controller";
export { ComposerMenu } from "./composer-menu/sheet";
export type {
  ComposerMenuCaret,
  ComposerMenuCombobox,
  ComposerMenuController,
  ComposerMenuGroup,
  ComposerMenuItem,
  ComposerMenuKeyEvent,
  ComposerMenuKind,
  ComposerMenuProps,
  ComposerMenuShownGroup,
  ComposerMenuShownItem,
} from "./composer-menu/types";
