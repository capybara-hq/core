# Conversation flow implementation plan

Follow the [interaction design](../specs/2026-12-16-conversation-flow-design.md).
Use independent worktrees for overlapping authoring, integrate by file ownership and review
each wave before continuing. Write a failing behavioral test before each change.

1. Track inclusion in apps/web/src/lib/timeline.ts independently of pending placement. Test
   two consecutive insertions, partial coverage, later run, aborted and stopped turns, partial
   history and replay. Map entries in Thread.tsx to the design bubble and localized detail.
   Keep skill, attachment and author information. No new source of truth.
2. Pass a safe latest prompt preview and stable key from ConversationView to the template.
   Identify its actual thread row. Use the conversation template viewport and design CSS for
   a non-interactive overlay. Cover scroll-up and down, detached readers, very long prompts,
   rapid switching, history prepend, focus clearance, keyboard and cleanup. Do not clone controls.
3. Keep a reversible four-item cutoff in ProcessView and ProcessBlock. Preserve task headings,
   action visibility and full counts. Test short, growing and finished blocks, parallel calls,
   task boundaries, independent toggles, focus and keyboard. Adjust only rail-scoped styling.
4. In ToolRow and its detail viewport use independent command and result previews. Test the
   three and eight line thresholds, CRLF, full copy, wrapped and very long values, streaming
   vs settled output, explicit choice retention, no invented tail, and grouped-call defaults.
   Preserve truncation and special kinds. Test both locales. No editor or new data access.
5. Integrate in a dedicated worktree. Include reference source updates and release notes where
   required. Exercise a real thread at 390, 768 and 1280 CSS pixels in both themes, including
   focus, scroll stability and expansion. Verify layout and contrast visually. Run targeted
   tests, web checks, i18n, type checks and fast verification serially. Require independent
   review of the final changes and repository visual workflows before merge.

## AGENTS.md rules touched

Use the web UI skill. Keep styles in design and all user-facing labels localized. Keep the log
unchanged. Use existing test suites and no fixed sleeps or custom timeouts. Render tracked
screenshots only with repository workflows. Keep changes on task branches.
