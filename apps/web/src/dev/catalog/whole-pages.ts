import type { ComponentType } from "react";
import { PageProbe } from "../../../test/fixtures/whole/page-probe";

// Register each full block id here, independently of component states and fidelity.
// New entries may be previewed before they move to ACCEPTED_PAGES in the visual tests.
export const WHOLE_PAGES: ReadonlyMap<string, ComponentType> = new Map([
  ["page-test-probe", PageProbe],
]);
