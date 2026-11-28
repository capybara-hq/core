# Connector configuration polish implementation plan

Issue #814. Design: [Connector configuration polish](../specs/2026-11-29-connector-configuration-polish-design.md).

## Task 1 · Table action

- Exercise row and button activation in the extension table tests for org and super admin.
- Mark the Configure buttons using the existing interactive attribute. Run focused tests.

## Task 2 · Endpoint labels

- Add catalog coverage for metadata on an editable field and omission of metadata for other fields.
- Refactor the existing Zod path walk to support an editable field's title while preserving the path
  validator's behavior. Use it in the existing org template projection.
- Add the optional response field to the web model and localize URL and header fallback labels.
  Assert the title and fallback render in the connector editor and PATCH still uses the field path.

## Task 3 · Role-based browser coverage

- Use the Playwright deployment's fake connector and distinct admin and member sessions.
- Set up an org template connector with missing settings. Verify the member's pending view,
  configure using the org admin UI and verify the ready state.
- Run the focused browser spec and add the published-package changeset. Run fast verification and
  focused kernel and web tests before opening the issue-linked PR.
