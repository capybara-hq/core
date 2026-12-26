import { CatalogExamples } from "@capybara-hq/design";
import { CatalogPage } from "../frame";
import { ButtonsSection } from "./buttons";
import { ChatSection } from "./chat";
import { DisplaySection } from "./display";
import { InputsSection } from "./inputs";
import { NavigationSection } from "./navigation";
import { ObjectsSection } from "./objects";
import { ShellSection } from "./shell";
import { TogglesSection } from "./toggles";

/** `/dev/ui/components`：spec §6 每个组件的每个可静态呈现的状态。 */
export function ComponentsCatalog() {
  return (
    <CatalogExamples>
      <CatalogPage title="组件 Components" subtitle="@capybara-hq/design · 每个组件的全部状态">
        <ButtonsSection />
        <InputsSection />
        <TogglesSection />
        <NavigationSection />
        <DisplaySection />
        <ObjectsSection />
        <ChatSection />
        <ShellSection />
      </CatalogPage>
    </CatalogExamples>
  );
}
