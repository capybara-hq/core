import type { ComponentType } from "react";
import { ComponentPage } from "../../../test/fixtures/whole/component-page";
import { PageProbe } from "../../../test/fixtures/whole/page-probe";
import {
  PageDirectChat,
  PageDirectFirst,
  PageDirectNeedsComputer,
  PageDirectNew,
  PageDirectNoModelAdmin,
  PageDirectNoModelMember,
} from "./direct-pages";

// Register each full block id here, independently of component states and fidelity.
// New entries may be previewed before they move to ACCEPTED_PAGES in the visual tests.
export const WHOLE_PAGES: ReadonlyMap<string, ComponentType> = new Map([
  ["page-test-probe", PageProbe],
  ["page-test-controls", ComponentPage],
  ["page-test-narrow-controls", ComponentPage],
  ["page-direct-first", PageDirectFirst],
  ["page-direct-new", PageDirectNew],
  ["page-direct-chat", PageDirectChat],
  ["page-direct-needs-computer", PageDirectNeedsComputer],
  ["page-direct-no-model-admin", PageDirectNoModelAdmin],
  ["page-direct-no-model-member", PageDirectNoModelMember],
]);
