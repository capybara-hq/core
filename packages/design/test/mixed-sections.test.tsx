import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ContentSection, DesignProvider, FormSection, Stack, Subsection, Text } from "../src/index";
import { describeMixedSection, findMixedSections } from "../src/reference/index";

// The one-section-kind guard (spec §5.2, §5.3, §9.1): a tab or page draws its sections as one
// kind. A ContentSection (a title over a full-width card) among FormSections (a title beside a
// card) reads as two page structures at once.

afterEach(cleanup);

const draw = (node: React.ReactNode) =>
  render(<DesignProvider locale="en">{node}</DesignProvider>).container;

describe("findMixedSections", () => {
  it("flags a ContentSection among FormSections", () => {
    const root = draw(
      <Stack gap={24}>
        <FormSection id="s1" title="Status" description="The switch">
          <Text>on</Text>
        </FormSection>
        <ContentSection title="Replicas">
          <Text>2 / 2</Text>
        </ContentSection>
        <FormSection id="s2" title="Configuration" description="Fields">
          <Text>fields</Text>
        </FormSection>
      </Stack>,
    );
    expect(findMixedSections(root).map(describeMixedSection)).toEqual([
      "ContentSection among FormSections: Replicas",
    ]);
  });

  it("ignores a different section kind in a mounted inactive tab", () => {
    const root = draw(
      <>
        <div role="tabpanel" hidden>
          <ContentSection title="Facts">Details</ContentSection>
        </div>
        <div role="tabpanel">
          <FormSection id="active" title="Active" />
        </div>
      </>,
    );
    expect(findMixedSections(root)).toEqual([]);
  });

  it("FormSections alone, or ContentSections alone, are one kind", () => {
    const forms = draw(
      <Stack gap={24}>
        <FormSection id="s3" title="A" description="a">
          <Subsection title="A.1">
            <Text>x</Text>
          </Subsection>
        </FormSection>
        <FormSection id="s4" title="B" description="b">
          <Text>y</Text>
        </FormSection>
      </Stack>,
    );
    expect(findMixedSections(forms)).toEqual([]);
    cleanup();
    const contents = draw(
      <Stack gap={24}>
        <ContentSection title="A">
          <Text>x</Text>
        </ContentSection>
        <ContentSection title="B">
          <Text>y</Text>
        </ContentSection>
      </Stack>,
    );
    expect(findMixedSections(contents)).toEqual([]);
  });
});
