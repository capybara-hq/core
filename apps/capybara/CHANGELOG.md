# @capybara-hq/capybara

## 0.1.0-rc.288

### Patch Changes

- 2672850: Identify the current approval by its subject and position on narrow screens. Recheck pending approvals when returning to the page before accepting a decision.
- 9246855: Keep direct chat off by default during mixed-version upgrades. Enable it with
  `CAPYBARA_DIRECT_CHAT=true` after draining older replicas. Disabling it preserves history and lets
  the current turn finish its sub-agent work. Queued messages wait for the owner to resume sending.
- c058f91: Start a direct conversation without creating a public agent and filter history by entry.
- 54ef9b8: Add optional approval review evidence to external requests, shared validation and encoded size checks, and optional digest and absolute expiry fields to conversation target answers.
  
  Show a localized `approval_unavailable` notice when approval details are incomplete and the tool offers neither rejection nor cancellation.
- 43a0e40: Let people cancel follow-ups while a previous turn is stopping. Start a fresh ten-minute
  wait on each confirmed disconnect and clear the timer on reconnect.
  Wake them after repeated stops and restore offline waiting after a confirmed refusal.
  Reject stale device enrollments on the first attempt and report unsent follow-ups if startup fails.
  
  Hide brief stop waits and remove Cancel as soon as the waiting message is claimed.
  Recover early or lost connectivity checks and poll less often after stop retries run out.
  Settle withdrawn messages before older workers can claim them during a rolling upgrade.
  
  Apply migration 0328 before upgrading workers and API replicas. Older workers can still
  expire online waits using the legacy timestamp. Run erasure with upgraded workers.
  Refresh older clients to see Cancel.
- 58faffb: Keep the original approval and its result in view when another window answers. Prevent a held key or pointer from approving a replacement request.
- 15dc6c2: Show the complete command to the signed-in device owner before granting private network access.
  Verify the saved command at decision time and leave incomplete or older requests open for denial.
- b0add29: Keep computer access tied to the root conversation and support starting a chat without a computer.
- 959b0e5: Keep keyboard actions in the active overlay. Protect input method composition, avoid repeated confirmations and restore focus near a removed trigger.
- d7041be: Require full review of commands over 300 characters or ten lines in chat and the inbox. Show invisible characters while preserving emoji and copying the original command, keep denial available after a failed read, and explain when a private network command may be incomplete.
- d19ea62: Record fixed-enum internal refusal reasons and correlation/relay IDs at gateway take/write/reply checks and before isolated device-access broker error compression, keeping wire frames, admission decisions, and user/plugin errors unchanged.
- 7706ae2: Exclude already `stopping` or `stopped` bindings before taking `FOR UPDATE` in `stopTreeBinding`, preventing a lock-order deadlock (`40P01`) when `tree_ended` mirroring runs concurrently with restart settlement.
- Updated dependencies [9246855]
- Updated dependencies [c058f91]
- Updated dependencies [43a0e40]
- Updated dependencies [15dc6c2]
- Updated dependencies [b0add29]
- Updated dependencies [d19ea62]
- Updated dependencies [7706ae2]
  - @capybara-hq/kernel@0.1.0-rc.248

## 0.1.0-rc.287

### Patch Changes

- b9fe899: Wrap resource identifiers and extension usage details on narrow screens and restore keyboard focus after clearing audit filters.
- 6d97a25: Restore keyboard focus to the save button after a failed password change when the browser dropped focus during the request.
- 7b0cb2f: Name the organization audit log in its access notice for guests and members.
- 1632fad: Report an unknown outcome promptly when a device reply arrives after dispatch permission changes. This avoids waiting for the full request timeout during service cleanup.
- 80ba03b: Keep keyboard focus in the filter sheet or tool search when clearing platform connector filters. Show fallback tool names once on narrow screens.
- 8794572: Respect the system color scheme on direct visits to client-rendered error pages when no theme has been chosen.
- d13b0bb: Use singular English labels for one unsaved change or one error in form action rows.
- d98038e: Show full agent names in evaluation sets and wrap long endpoint URLs in connector details.
- 81da301: Name directory sync in its access message and wrap compact list errors beside the retry button.
- 3f54f5d: Wrap linked extension names, approval details and skill settings on compact screens. Name the requested capability in access messages.
- 360a5dc: Keep file details and conversation references readable in narrow library panes.
- d2ba952: Keep the new conversation subtitle clear of the lake mascot and give longer file origin filters room on compact screens.
- 080ad96: Keep English template owner counts visible on narrow screens, distinguish filtered lists from empty catalogs, and explain which plugin actions require an organization admin.
- bee30fd: Allow organization limits and their units to wrap in the platform console.
- 1ac7f61: Wrap long organization and identity names on public cards and give the shared-file retry action space from the screen edge.
  Show future expiration times as upcoming in date tooltips.
- 1f82353: Give long agent names more room on narrow screens and wrap template details for members.
- bd06e8e: Keep selected tabs visible when reopening a detail link or narrowing a window.
- ad3e0c7: Identify standard accounts in the platform account list and keep audit target search hints readable on narrow screens.
- 1f6def4: Return keyboard focus to the file search button when closing compact search.
- 7306895: Keep service names and setup details readable alongside compact actions and status labels.
- 43bdbe1: Return keyboard focus to the originating settings field when a focused draft action row disappears.
  Keep the Save button focused for a keyboard retry when a settings update fails.
- 334b6e4: Reserve separate hit areas around switch tracks for touch and mouse users, including switches in plugin panels.
- cbed7e9: Keep grouped options reachable when a landscape keyboard leaves a single row, track changes to opposite safe edges, and wrap long sign-in labels on narrow screens.
- 6f2c878: Keep nested trace names readable next to approval status and elapsed time on narrow screens.
  Wrap trace details so token counts, parameters and tool names remain readable.
- e3c6f58: Keep a focused field and its new validation error visible together near form action bars.
- e8296aa: Show complete instructions when an authorization link belongs to a different account with no available name.
- acc7e4b: Keep the active detail accessible when a narrower window hides the selected list row.
- fecc4fe: Mount the dedicated isolation Engine's socket subdirectory read-only (`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`) and preserve it across systemd restarts (`RuntimeDirectoryPreserve=yes`) so `extension-engine-guard` recovers automatically without restarting after a dedicated Engine restart (#2410). Verify the Engine socket directory ownership/permissions at guard startup, re-verify socket type, root UID, GID and permissions before every Engine connection, log single-transition disconnect/reconnect events on explicit connection failures, and extend `@capybara-hq/testing` production-engine path guards to `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`.
- 558ba70: Keep paged lists in sync with the address after Back and restore keyboard focus when clearing list filters.
- 19bb7e9: Wait up to ten minutes for an offline computer when sending a follow-up in a local
  conversation. Let the owner cancel individual waiting messages from any signed-in device.
  Retry a follow-up with exponential backoff only when a closed device receipt confirms
  it was not executed. Refresh delivery results when the event stream is disconnected.
  
  Show local stops beside their own messages when the turn ID is present. Without a turn ID,
  keep the stop in log order and mark running tools as cancelled. Do not suggest resending.
  Keep later tools in place when an earlier stop arrives late. Stop their timers and mark
  the affected blocks as stopped if the conversation goes idle or ends before the tools finish.
  Stop a running local turn before delivering queued messages, even when the send worker
  has yet to pick them up. If startup fails, report waiting messages as undelivered.
  Give the previous process tree a brief chance to finish closing before sending a queued
  follow-up after a stop. Recheck a closing service for up to one second without spending
  delivery attempts.
  Retry a pending stop on reconnect and show its status to the owner. A stop reply can
  release messages without reporting that the previous turn stopped. Apply migration 0327 and upgrade workers first.
  
  During a rolling update, older workers still follow their original delivery and retry policy.
  Stop-before-send ordering and offline deadlines are only guaranteed after all workers have
  upgraded. Older replicas reject org erasure batches against the new schema. Resume erasure
  with upgraded replicas. Refresh older browser tabs to see
  waiting messages and their results.
- a150c7a: Preserve reported local task status when no process observation is available. Use current turn
  and connection evidence to update the display. Distinguish completed, failed and stopped tasks
  from unknown status, stop stale timers, and keep history readable without device actions after
  sign-out or device deletion.
- 302b411: Let admins clear marketplace filters from empty results and return keyboard focus to search on both marketplace tabs.
- 039fe26: Keep the page header as the primary configuration action on model service detail pages.
- 585a48a: Show the full organization slug when editing limits or managing internal endpoints.
- 976e769: Wrap long rejection reasons in pending messages so retry and dismissal stay reachable.
- ab462be: Keep the active type and Show all link visible on the platform inbox list, including when no items match.
- 74c5026: Restore keyboard focus when clearing plugin searches and let admins reset extension inventory filters. Show the full plugin identifier alongside the version during permission review.
- b2d058b: Distinguish unknown local turn status and unconfirmed activity results in conversation history.
- 909009c: Return focus to the tapped dialog opener when WebKit leaves focus on the main landmark.
- c2239c4: Show automation switch guidance without repeating its label and associate Git push restrictions with the repository list.
- b24c2d8: Restore focus to the tapped button after an overlay closes in browsers that leave focus on the page body.
- b24c2d8: Keep the touch search frame compact and align wide Select menus with their triggers through rotation and keyboard dismissal. Show a horizontally scrollable row of matches below the field when the landscape keyboard leaves room for two touch rows. Recalculate menu clearance when safe area insets settle after rotation.
- 50b7c6c: Show platform requirements and defaults at the start of skill descriptions so they remain readable on narrow cards.
- 9b3c2dd: Identify the requested organization settings page in access notices for guests and members.
- c7f511f: Wrap long detail text and return focus to the originating list row after closing a stacked item.
- 7982ac3: Personal storage: when the database answers slowly just before a multipart upload starts, the upload now checks its permission again for up to five seconds instead of failing. Nothing is sent until a check answers in time, and a refusal or a policy change still stops the upload at once.
- f74f491: Keep ownership filters when returning to platform skills, themes and template lists.
- 16db0f7: Wrap tool names above their policy controls in narrow lists so the full name is visible on touch screens.
- 7a15ef3: Open extension counter observations to read complete values and size wrapped fact labels to their content.
- Updated dependencies [1632fad]
- Updated dependencies [fecc4fe]
- Updated dependencies [19bb7e9]
- Updated dependencies [a150c7a]
- Updated dependencies [7982ac3]
  - @capybara-hq/kernel@0.1.0-rc.247

## 0.1.0-rc.286

### Patch Changes

- bf41330: Keep keyboard input for IME composition from selecting an option or moving focus in Select and composer menus.
- 1eeb7fa: Keep dialogs and anchored menus open when Escape cancels IME composition.
- 67ab1da: Dismiss the keyboard when rotating a filtered Select leaves too little space for one option in Safari. Keep the search text and reveal the first match.

## 0.1.0-rc.285

### Patch Changes

- e45dca3: Keep composer menus inside the visible chat area and reserve connector rows while the first list loads.
- 245ff1a: Settle command stops only with matching original enrollment evidence and explain outstanding command stops to the device owner.
- f2557cf: Wrap stopped run details beside the stop icon so the full status stays readable in narrow conversations.
- Updated dependencies [245ff1a]
- Updated dependencies [41f5075]
- Updated dependencies [307502d]
- Updated dependencies [2a26e56]
  - @capybara-hq/kernel@0.1.0-rc.246

## 0.1.0-rc.284

### Patch Changes

- Updated dependencies [0bb2a51]
- Updated dependencies [4e2052f]
- Updated dependencies [9eccc0f]
- Updated dependencies [44b49f7]
  - @capybara-hq/kernel@0.1.0-rc.245

## 0.1.0-rc.283

### Patch Changes

- a96abac: Show and announce Sending during message submission and Pending after receipt until a cloud conversation run starts. Keep the editor available and show a disabled spinner in place of Send until Stop applies.
- 1ba4053: Keep device notices above complete foreground Bash output and show the generated exit code in the footer. Count only command output when folding long results and preserve the full text for copying.
- 021353a: Wrap long actions in narrow audit logs and show the full timestamp beside the actor above the target.
- 8ce155f: Show enabled connectors in the composer before their first tool discovery. Keep unresolved connection requests accessible after replies and show background sign-in codes until their task ends.
- 8c8d95d: Show the full description of each optional setup step on narrow screens, including what connecting an account or device allows.
- 377efb4: Drop the direct `@opentelemetry/sdk-trace-base` dependency and import `tracing` types and test helpers from `@opentelemetry/sdk-node`.
- 08d3753: Keep keyboard focus on list filters as the window changes size and return it to the visible Filter button or inline checkbox when the filter sheet closes.
- 9ff3246: Show that a model is ready on the setup checklist when the organization still needs its first agent.
- 55b4f09: Wrap long runtime labels, descriptions and declared permissions on organization and platform plugin pages.
- Updated dependencies [1ba4053]
- Updated dependencies [8ce155f]
- Updated dependencies [312bdec]
- Updated dependencies [dd890d6]
- Updated dependencies [9184f28]
- Updated dependencies [62f0e55]
  - @capybara-hq/kernel@0.1.0-rc.244

## 0.1.0-rc.282

### Patch Changes

- 0fefeec: Keep the reading position steady when the conversation composer grows.
  Avoid resize observer loops when the composer changes height or a message row is replaced.
- ceed121: Return keyboard focus to the conversation title bar when closing a right panel opened from a link or restored after a reload.
- 09c8810: Keep the focused submit button visible when keyboard validation shows an error on the initial password change form.
- b762d0d: Prevent the filter rail and Filter button from appearing together when zoom leaves the page body just under 792px wide.
- 9ce599b: Keep the shell layout and right panel consistent at fractional window widths just below 841 and 1280 CSS pixels when zooming.
- 2f0824f: Let Mac owners prepare recovery when a local agent service is missing stop records. The device page checks readiness before a restart and asks the owner to review the affected conversations afterwards. Abandoning a preparation requires separate confirmation and leaves pending stops in place.
- a305990: Keep keyboard focus on a pending message with a visible focus ring during a retry and return it to the composer when the message is confirmed or dismissed.
- Updated dependencies [0a7e12f]
- Updated dependencies [f947cca]
- Updated dependencies [1d7e1ed]
- Updated dependencies [3941baf]
- Updated dependencies [2f0824f]
- Updated dependencies [8fbd3a0]
- Updated dependencies [6233766]
  - @capybara-hq/kernel@0.1.0-rc.243

## 0.1.0-rc.281

### Patch Changes

- b876b40: Keep the Add domain button beside the automation domain input on narrow screens, with help and validation messages below both controls.
- cfbd9e2: Keep focus rings visible when tabbing through sign-in controls in short windows.
- 41cda22: Align the language and theme controls on sign-in and handoff pages while keeping 44px touch targets.
- 4931dee: Keep keyboard focus outlines visible on actions above a page's name band at widths of 600px and up.
- 52d32fe: Keep time zone selectors consistent on first load when the browser and server list different IANA names.
- 9c7282b: Improve contrast for completed checklist items and inline card badges.
- c826996: Let keyboard users tab to overflowing code blocks and scroll with the left and right arrow keys.
- 5d5edb1: Keep the parent link readable and its keyboard focus outline visible when a narrow web page has a long title.
- 0f18ab3: Keep button focus rings visible when tabbing forward or backward through device details.
- 40f0cec: Keep long device names within the nameplate on narrow screens.
- aeff27e: Keep switches, radio buttons and checkbox marks visible in forced colors, including disabled states and keyboard focus.
- 462dcdc: Show full account and device details during app authorization and full platform and tenant names during account linking on narrow screens.
- 0673fcf: Keep embedded previews at least 240px tall in the file library and skill files. Compact the previewer switch on touch screens while preserving its 44px targets.
- 438d3df: Record a verified owner restart decision and owe the exact work to the enrolled device in one transaction. Live recovery remains disabled.
  
  Label the recovery decision in the organization audit log.
- 17e9652: Invalidate pending restart evidence when the device, permissions or local service work changes, even if the original values are restored. Keep recovery disabled until the full verification and delivery flow is available.
- dfa21ed: Preserve the original enrollment and exact conversation launch records for restart checks. Refuse stale or incomplete evidence even when a device setting or a work record changes back. Recovery remains disabled.
- e13e3d8: Check the enrolled device, superseded local service and outstanding conversation launches together before using restart evidence. This internal check does not enable recovery or start a replacement.
- 972d2f7: Add organization-scoped storage for owner-reviewed device restart evidence and protect unfinished delivery during cleanup. Recovery remains disabled until the device and platform can verify the complete exchange.
- 03ee17c: Keep the keyboard focus ring visible on all four edges of scrollable file previews.
- 5a6434c: Prepare an owner review dialog for recovery after a full restart of the original Mac. The dialog has no live entry point yet.
- 9d00498: Return keyboard focus to a visible search or navigation control when closing search
  with Escape after the window changes layout.
- 17f8bee: Keep a searchable Select's filter and results visible together when a landscape keyboard leaves too little room to stack them.
- 7cfb8a5: Keep an open select and its search field in view when resizing a window reflows the form.
- 52506c8: Draw a 32px search field in touch Select menus while keeping the full 44px input tappable.
- a4d71f0: Stack the shared file name and sharing details on narrow screens to keep both readable beside Download.
- 549ab40: Keep the current draft intact when Ctrl+K opens search from the composer on macOS.
  Escape returns to the original caret or selection in an unchanged draft.
- 3d93c4c: Keep the brand and account visible on short windows while the sidebar rail tools and navigation scroll together.
- d7cf1ee: Keep the brand and account in place while the organization, navigation and conversations scroll together in the full web workspace sidebar below 480px high.
- 5cbca2b: Keep standalone extension page titles visible while long embeds scroll inside their frames. Short embeds keep their requested height.
- 10c909b: Keep the keyboard focus ring visible on table sort buttons at the sticky header edge, including in forced colors.
- bd4f415: Keep keyboard focus and its outline visible between sticky navigation and template actions.
- eb6df44: Make linked checklist rows easier to tap on touch screens with a compact full-row target and a visible keyboard focus ring.
- 78acd99: Keep keyboard focus visible on the navigation path and its buttons in narrow web windows.
- 967a420: Retry a workspace theme stylesheet that failed to load while the kernel was unavailable.
- e3b0552: Show full channel connection names and statuses on extension details pages for members and org admins by wrapping long text.
- Updated dependencies [befdae3]
- Updated dependencies [438d3df]
- Updated dependencies [36a1a5f]
- Updated dependencies [16066be]
- Updated dependencies [9b8196d]
- Updated dependencies [17e9652]
- Updated dependencies [dfa21ed]
- Updated dependencies [9f33e2d]
- Updated dependencies [e13e3d8]
- Updated dependencies [9af8f88]
- Updated dependencies [7f12079]
- Updated dependencies [972d2f7]
- Updated dependencies [7daceaa]
- Updated dependencies [d04a03d]
- Updated dependencies [e9e9d3a]
- Updated dependencies [71cd9d4]
  - @capybara-hq/kernel@0.1.0-rc.242

## 0.1.0-rc.280

### Patch Changes

- 813caaf: Lighten the sidebar and soften the current item highlight in the built-in light theme. Update the SDK theme defaults to match.
- bbbb8d0: Compact the organization switcher in the full sidebar and place the super admin console link between the account and theme controls.

## 0.1.0-rc.279

### Patch Changes

- 4c54481: Open the matching device review when an owner starts a service from plugin setup and return to setup after cancellation or approval.
  
  Expose the existing overlay navigation helper so the device review can finish a touch dismissal before returning to setup.

## 0.1.0-rc.278

### Patch Changes

- b31a793: Let search fill the available width on narrow web lists and keep segmented filters alongside it when they fit.
- ae5a4cd: Label both tool policy selectors in compact organization security settings and show each extension's default beside its source.
- fc10ea4: Show “1 case” in English evaluation set details and sampling results.

## 0.1.0-rc.277

### Patch Changes

- 46acdaa: Align sidebar group headings, conversations and load-more rows on desktop. Keep the conversation menu target intact while reducing its hover and open highlight.
- 1719d4e: Keep the focused process summary visible when keyboard users expand or collapse tool steps.
- dde9574: Keep the safe mode exit label inside its button when the banner is narrow.

## 0.1.0-rc.276

### Patch Changes

- 1e9b966: Show the target once in audit details when its display name and identifier are identical.
- 78fffb6: Keep the end of a long touch draft visible when the keyboard or window changes size.
- 7419427: Open conversation menus on a completed tap so touching the mode trigger cannot also select a different permission mode.
- 50634b6: Keep the end of a touch draft in view when keyboard resizes coalesce during IME composition.
- 31b0c3a: Keep list filters and card menus compact on touch screens while preserving the full tap target.
  Reveal the full filter when keyboard navigation crosses the edge of the scrollable list.
- b657fd1: Show the owner when a first local message is waiting for host service approval. Link to the
  device review and refresh the conversation and sidebar when the decision changes.
- 189a2a9: Keep a tap on a card's More menu from also opening its long-press action sheet in touch browsers.
- 0609c90: Keep the new conversation editor and send action visible above a landscape touch keyboard.
- e70dca5: Keep the active form field in view when a browser window switches between compact and wider layouts.
- 742feec: Keep trace steps browsable by keyboard on narrow screens, fit dates and long drafts to available space, and refine tool details, approvals, startup and plugin review controls.
- 5c94fb4: Keep list titles and actions readable on narrow screens. Place search after navigation and use
  compact Web controls with full-height touch targets.
  Group plugin status with the name and keep exceptional replica states visible in the permission inventory.
- e44a5e8: Keep keyboard-focused menu triggers visible when switching between wide and compact page layouts.
- 21c0f95: Keep keyboard focus visible when expanding long tool output, with the collapse button one Tab away.
- f2b0cfe: Keep browser inputs, selectors and number fields compact on touch screens while retaining full-sized touch targets.
- c8ac2e6: Keep browser form and wizard actions together on narrow screens and prevent the action bar from
  clipping touch targets on larger screens.
- Updated dependencies [cfbfe80]
- Updated dependencies [9c03cc8]
- Updated dependencies [320863f]
- Updated dependencies [e4dbc07]
- Updated dependencies [03e38d0]
- Updated dependencies [3a8ef45]
- Updated dependencies [b68ebec]
- Updated dependencies [aff96ac]
- Updated dependencies [b657fd1]
- Updated dependencies [9413e24]
  - @capybara-hq/kernel@0.1.0-rc.241

## 0.1.0-rc.275

### Patch Changes

- 3082a87: Keep bottom actions stable when the browser window shrinks before the shell resizes.
- 158b763: Keep member and invitation roles and dates readable in narrow windows. Reveal focused table controls
  when the sticky first column or the scroll area would hide them.
  
  Keep the settings search below the section navigation and preserve its focus and text selection
  when the window is resized. Keep short browser actions beside the title and use the same control
  density for table rows at narrow and wide widths.
  
  Keep role menus closed while a search or page change replaces the member rows.
  Hide member avatars only in the narrowest column tables to leave room for names.
  Keep ordinary browser settings actions together at their natural width with full touch targets.
- Updated dependencies [1d35808]
  - @capybara-hq/kernel@0.1.0-rc.240

## 0.1.0-rc.274

### Patch Changes

- 8f432c1: Remove the stale device approval prompt after a local agent answers and completes the original first turn.
- 486a1f6: Tighten the tool summary hover highlight without moving the icons or reducing the click target.
- Updated dependencies [7f7736d]
  - @capybara-hq/kernel@0.1.0-rc.239

## 0.1.0-rc.273

### Patch Changes

- 53077a3: Keep the sticky section navigation opaque as rows scroll underneath. Reveal keyboard focus
  clear of the fading edges in narrow settings and list pages.
- b6e8199: Keep a selected option's keyboard focus ring quiet when a click or tap opens a select.
  Keyboard navigation still shows focus, and opening the menu keeps its scroll position.
  Use 36px single-line touch options in floating Web selects.
- 1245b4a: Keep keyboard focus on the retry action when manual context compaction fails in a conversation.
- 5eab92c: Keep composer controls in place during a tap so a newly arrived suggestion cannot take the tap.
- Updated dependencies [44e7f7b]
- Updated dependencies [2550624]
- Updated dependencies [5b6be44]
  - @capybara-hq/kernel@0.1.0-rc.238

## 0.1.0-rc.272

### Patch Changes

- 9ca143d: Keep management labels readable and wrap prose at word boundaries in detail views.
- f00e1a4: Show the last completed local response's context usage in the composer when the agent reports a bound token count and capacity.
- 5c737b8: Move the archive action to the conversation header, restore keyboard focus when navigating archives and simplify location rows by hiding totals and showing the new chat action on hover, focus or touch. Keep the directory visible by shortening long device names first.

## 0.1.0-rc.271

### Patch Changes

- 7b2741f: Keep the focused menu item and selected reasoning effort distinguishable in forced colors.
- 2d3c7cd: Clear a stale draft rejection when sending again and keep retries of older pending messages from dismissing a newer draft error.
- 0f5625d: Keep detail titles visible as metadata wraps. Group platform plugin facts and simplify extension navigation.
- b06d3d6: Show full device capability labels and network access values on narrow screens.
- 08f9067: Check the current service placement, enrollment and revision grant before accepting local observation identities. This does not enable device traffic.
- ca65184: Add read-only validation of current local conversation bindings for process observations. This does not enable new device traffic.
- 00a841a: Keep mode names and disabled reasons readable in narrow conversation menus.
- a657fd9: Prepare authenticated local status scheduling and limit early challenges across reconnects. No gateway or device traffic is enabled.
- 82b724d: Add lease-bound connection and service generation checks for local process observations. The gateway does not enable observation traffic yet.
- c9bd1f6: Prepare a bounded validation queue and fragment local status challenges to fit the negotiated reply budget. No gateway traffic is enabled.
- 66c0a7b: Negotiate local activity observations on authenticated device connections that explicitly offer support. Keep observation traffic separate from stream data and stop requests.
- e5a888d: Mark new replies as unread in the location sidebar until the owner sees the end of the latest reply. Keep existing history clear and protect newer replies when an older tab catches up.
- e771a07: Show the standard missing-page screen for unknown plugin pages and offer retry when the page lookup fails.
- 95b0ce6: Improve contrast for composer placeholders, skill hints and the selected reasoning effort.
  Expose the multiline editor as a combobox only while its suggestion list is open.
- 2d708bf: Keep authorized management pages and actions available in touch browsers. Wrap narrow table labels and platform health values.
- 4409e4a: Show running and idle indicators in the grouped sidebar when a connected device has supplied fresh evidence for the current user. Clear expired indicators without inferring that the process stopped. This release does not enable device reporting.
- a30a38d: Keep short touch notifications clear of compact detail actions on the next line while preserving 44px tap targets.
- 3175c7f: Keep the manual compaction button visible and disabled while its request is pending in the usage panel.
- Updated dependencies [08f9067]
- Updated dependencies [4b951c8]
- Updated dependencies [ca65184]
- Updated dependencies [a657fd9]
- Updated dependencies [82b724d]
- Updated dependencies [c9bd1f6]
- Updated dependencies [66c0a7b]
- Updated dependencies [e5a888d]
- Updated dependencies [4409e4a]
  - @capybara-hq/kernel@0.1.0-rc.237

## 0.1.0-rc.270

### Patch Changes

- c2a8645: Sort organization extensions by page language so the browser preserves the server's card order during hydration.
- 6204019: Retain the latest local agent launch and its confirmed end across replicas and cleanup of stopped work.
- Updated dependencies [6204019]
  - @capybara-hq/kernel@0.1.0-rc.236

## 0.1.0-rc.269

### Patch Changes

- a675907: Show pending approvals and questions on conversations and collapsed locations for the person who can act. Keep unclassified requests generic and preserve the existing permission checks when answering.
- c8d5893: Group conversations across agents by device and working directory. Start a new chat from a group with its location preselected and rechecked before sending.
- Updated dependencies [a675907]
- Updated dependencies [c8d5893]
- Updated dependencies [15c84a5]
  - @capybara-hq/kernel@0.1.0-rc.235

## 0.1.0-rc.268

### Patch Changes

- 3a1383d: Show larger model marks in pickers and keep reasoning choices on one scrollable row with the current selection in view.
- 09f2742: Keep conversation step hover backgrounds visible, summarize completed calls, and open successful run usage from the token total without moving the reply.
- 7093480: Use the workspace sidebar in narrow browsers and keep the brand and account visible while navigation and conversations scroll.
- a6f3248: Keep desktop control density when resizing a browser and reserve larger targets for touch input.

## 0.1.0-rc.267

### Patch Changes

- c26aa19: Refresh local agent choices when returning to a new chat. Keep the draft on its chosen device and directory if either becomes unavailable, and require an explicit new choice before sending elsewhere.
- bc919fb: Allow plugins to show a compact quota ring with details available on hover, keyboard focus and tap.
- 5dc239c: Distinguish missing host service approval from policy denials in external conversations. Link the owner to the bound device for review.
- Updated dependencies [5dc239c]
  - @capybara-hq/kernel@0.1.0-rc.234

## 0.1.0-rc.266

### Patch Changes

- 14d2f87: Allow a single visualization to fill a detail page while keeping the standard content width and bottom inset.
- 1428fe2: Increase contrast for secondary sidebar text, including group labels and the Show more action. Keep the sidebar collapse and drawer close buttons fully reachable on touchscreens.
  Align touch conversation titles and actions, and keep navigation and recent conversations reachable in short windows.

## 0.1.0-rc.265

### Patch Changes

- b1b9fed: Restore live updates for mounted plugin views after a dropped connection and recheck active client builds on recovery.

## 0.1.0-rc.264

### Patch Changes

- d60c3f8: Keep the selected agent and More together on desktop new conversations when names are long.
- 4d9ecbb: Improve agent and device summaries, audit details and plugin information across screen sizes.
- 7e70b27: Keep the selected segment's shadow visible when long labels are clipped on desktop. Match the selected surface to the warm dark palette and prevent borders from flashing when changing schemes.

## 0.1.0-rc.263

### Patch Changes

- 8b2cb10: After unarchiving a local agent conversation, review the previous mode and send the draft in one confirmation. Other revoked modes still require explicit reselection.
- cf03f39: Return keyboard focus to the original menu button when a dialog opened from a menu or submenu closes.
- Updated dependencies [1a3feb2]
  - @capybara-hq/kernel@0.1.0-rc.233

## 0.1.0-rc.262

### Patch Changes

- e28899f: Distinguish subscription restrictions from sign-in failures in external conversations so users can check their plan or switch providers.
- 69f8ed3: Bring the shared composer to cloud and local conversations, show the lake on new chats, and keep tool progress, approvals and message recovery usable on narrow screens.
- Updated dependencies [e28899f]
- Updated dependencies [a0ff267]
  - @capybara-hq/kernel@0.1.0-rc.232

## 0.1.0-rc.261

### Patch Changes

- 8c30272: Show one specific failure when the local agent reports why the same conversation start failed. Keep the generic failure visible when no matching detail arrives.
- Updated dependencies [7a02a7b]
- Updated dependencies [c6997a8]
  - @capybara-hq/kernel@0.1.0-rc.231

## 0.1.0-rc.260

### Patch Changes

- f29202d: Keep desktop search clear of window controls, make long page descriptions keyboard accessible, and keep table filters, selection and paging aligned across screen sizes.
- Updated dependencies [7c831ce]
  - @capybara-hq/kernel@0.1.0-rc.230

## 0.1.0-rc.259

### Patch Changes

- Updated dependencies [fef0c77]
  - @capybara-hq/kernel@0.1.0-rc.229

## 0.1.0-rc.258

### Patch Changes

- Updated dependencies [00b42f9]
  - @capybara-hq/kernel@0.1.0-rc.228

## 0.1.0-rc.257

### Patch Changes

- 29e88d3: Update the built-in dark theme and shared theme defaults for readable controls, selected rows and raised surfaces. Preserve the light palette.
- Updated dependencies [bfe5393]
  - @capybara-hq/kernel@0.1.0-rc.227

## 0.1.0-rc.256

### Patch Changes

- Updated dependencies [5dbd58e]
  - @capybara-hq/kernel@0.1.0-rc.226

## 0.1.0-rc.255

### Patch Changes

- 82d13b4: Web pages connect only to the web origin (`connect-src 'self'`). **If browsers reach your object store on another origin** (for example an S3 endpoint), set `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` on the web service to that origin (Helm: `web.objectStore.directOrigin`), or uploads and file previews fail. Docker Compose and personal deployments need no change. Client extensions can no longer call external services from the browser and must do so in their server code.
- a016490: Personal storage: when a revocation check answers slowly, the cleanup of an unfinished multipart upload now checks again within its five seconds instead of giving up and leaving the upload in the store. A refusal still stops it at once, and the abort request is still sent at most once.
- c89a2bb: Plugin WebSocket and upgrade connections, and storage uploads, now try the next checked address when the first one of a host with several addresses does not answer. Before, one unreachable address failed the connection.
- Updated dependencies [82d13b4]
- Updated dependencies [a016490]
- Updated dependencies [c89a2bb]
  - @capybara-hq/kernel@0.1.0-rc.225

## 0.1.0-rc.254

### Patch Changes

- 33d97b5: Add the optional loop_check chat purpose to model hooks and usage reports. A configured checker receives only bounded repetition patterns and success flags. The extra calls are disabled by default.
- cc0284c: The text checks of a plugin package read each file in one pass. A setup guide with more than 1000 emphasis markers without a blank line is refused.
- 18dd934: A first start downloads the bootstrap plugins' npm packages four at a time instead of one by one. Each package is still checked against its pinned sha512 before anything is installed.
- Updated dependencies [33d97b5]
- Updated dependencies [cc0284c]
- Updated dependencies [18dd934]
  - @capybara-hq/kernel@0.1.0-rc.224

## 0.1.0-rc.253

### Patch Changes

- a90a435: The personal installer starts its containers through Compose, so versions that copy secrets at
  start (such as 5.8.1) deliver them, and it accepts the capability name Docker Engine 29 reports.
  Under Compose 2.34.0, Postgres and the storage gateway can now read their mounted files.

## 0.1.0-rc.252

### Patch Changes

- 28ac003: Support both Docker Compose named-volume formats for personal storage. Verify
  each store's read-only IPC slot and the initializer's six writable slots against
  the declared mounts, effective local volumes and project inventory.
- Updated dependencies [07339a5]
- Updated dependencies [8795512]
- Updated dependencies [e6f6f03]
  - @capybara-hq/kernel@0.1.0-rc.223

## 0.1.0-rc.251

### Patch Changes

- Updated dependencies [a380466]
- Updated dependencies [8249ada]
  - @capybara-hq/kernel@0.1.0-rc.222

## 0.1.0-rc.250

### Patch Changes

- 0e8eb30: Pin device-local rc.34 for large service uploads with capybara-device rc.79 or later.
  Rebuild the device-docker egress proxy from the pinned plugins commit for rc.48.
  Update the six optional model providers together. Anthropic can list the first catalog
  page without configured model IDs. Ark can discover endpoints in isolation and check
  management access during setup when configured. Review the new revisions and approve
  the current batch on upgrades. Fresh Compose deployments retain the two server
  preapprovals and the separate personal storage review.
- cf1359f: Stop each revoked client plugin immediately, even when another plugin has already
  triggered a page reload. Repeated notifications request only one reload.
- 42936c9: Give the kernel image a 60-second health check start period for cold starts. An early successful check still ends the grace period.
- Updated dependencies [ac3bba0]
- Updated dependencies [b30cba7]
- Updated dependencies [fb57151]
- Updated dependencies [0b9f5b6]
- Updated dependencies [6ef76f8]
  - @capybara-hq/kernel@0.1.0-rc.221

## 0.1.0-rc.249

### Patch Changes

- fa94a4b: Detect repetitive runs before the next request. Ask the initiator of a web chat whether to continue and show a failure reason on unattended runs. Organizations can tune or disable detection.
- Updated dependencies [9bfeae9]
- Updated dependencies [fa94a4b]
- Updated dependencies [bbda508]
- Updated dependencies [8a26590]
  - @capybara-hq/kernel@0.1.0-rc.220

## 0.1.0-rc.248

### Patch Changes

- 36a24b6: Build a dedicated personal storage image with a pinned provider, a restricted worker and per-lane retirement receipts.
- 36a24b6: Run the release-pinned personal object store in dedicated control and deployment slots. Report the responding replica's verified storage readiness separately from general extension isolation.
- 36a24b6: Bind personal storage approvals to the required release archive and guard serving replicas with a PostgreSQL profile lease. Drain older binaries before enabling the profile or changing the storage pin.
- 36a24b6: Add a one-command personal trial with local Docker Compose, private file secrets and a loopback-only web endpoint.
- fd4c4d7: Reject cancelled storage calls promptly and report unconfirmed multipart cleanup without reopening a retired network client.
- Updated dependencies [36a24b6]
- Updated dependencies [7781102]
- Updated dependencies [36a24b6]
- Updated dependencies [36a24b6]
- Updated dependencies [6a73df1]
- Updated dependencies [fd4c4d7]
  - @capybara-hq/kernel@0.1.0-rc.219

## 0.1.0-rc.247

### Patch Changes

- e9e1864: Add the kernel job for building a private E2B sandbox template from the pinned image and applying it to new devices.
- 68ffdb6: Super admins can build a private E2B sandbox template from the plugin settings and check its status. Existing devices keep their original template.
- Updated dependencies [b0ed403]
- Updated dependencies [b0ed403]
  - @capybara-hq/kernel@0.1.0-rc.218

## 0.1.0-rc.246

### Patch Changes

- c9020a3: Keep existing E2B devices on their original private template when the deployment switches templates. Recreate devices that predate template recording.
- Updated dependencies [10854d3]
- Updated dependencies [66eab4e]
  - @capybara-hq/kernel@0.1.0-rc.217

## 0.1.0-rc.245

### Patch Changes

- Updated dependencies [f7f9632]
  - @capybara-hq/kernel@0.1.0-rc.216

## 0.1.0-rc.244

### Patch Changes

- Updated dependencies [17423fa]
  - @capybara-hq/kernel@0.1.0-rc.215

## 0.1.0-rc.243

### Patch Changes

- Updated dependencies [90c1056]
- Updated dependencies [8df02e2]
  - @capybara-hq/kernel@0.1.0-rc.214

## 0.1.0-rc.242

### Patch Changes

- e0b8834: Read extension deployment strings declared with `secret()` at startup from `CAPYBARA_EXTENSION_CONFIG__<EXT>__<KEY>_FILE`. A file on an unknown or public field blocks extension activation. Remove the direct variable when using a file. Compose now mounts the S3 credentials in private files for kernel containers. Protect rendered Compose output because it includes the SeaweedFS server identity.
- 32f27f8: Add the reference Helm chart base (`docker/helm/capybara`): the api, worker, gateway and web Deployments with probes, a pre-install / pre-upgrade migrations Job, a ConfigMap for the kernel config, secrets read only from existing Secrets mounted as files, NetworkPolicies, optional HPAs and Ingresses, and images pinned by digest. The kernel now reads `CAPYBARA_GATEWAY__*` variables (such as `CAPYBARA_GATEWAY__INTERNAL_URL`) as config; before, the `CAPYBARA_GATEWAY_` prefix was ignored wholesale and only the Compose variables `CAPYBARA_GATEWAY_PORT` and `CAPYBARA_GATEWAY_TRUST_PROXY` should have been.
- 7adb624: Warn super admins about the scope of full access on the isolation status card and extension approval page when no isolation backend is configured.
- Updated dependencies [960cb88]
- Updated dependencies [e0b8834]
- Updated dependencies [32f27f8]
  - @capybara-hq/kernel@0.1.0-rc.213

## 0.1.0-rc.241

### Patch Changes

- 291ce10: Pass the Compose master key, setup token and kernel device-engine caller secret through private files to keep their values out of container inspection. Compose requires a nonempty CAPYBARA_SETUP_TOKEN.
- 61e9c8b: Reject public suffix wildcards such as `*.github.io` in new public host allowlists and operation rules. Existing platform and organization settings remain readable. Replace these entries with narrower domains before saving the list again.
  
  Before upgrading, remove public suffix wildcards from `devices.network.hosts` in configuration files or Nacos and from `CAPYBARA_DEVICES__NETWORK__HOSTS`. The kernel refuses to start with these entries in startup configuration.
- c4d2548: Breaking change for operators: the kernel refuses to start with `net.deviceEngines` set.
  Remove it, `CAPYBARA_NET__DEVICE_ENGINES` and `CAPYBARA_NET__DEVICE_ENGINES__*` before upgrading.
  Catalog 21 removes `ctx.net.deviceEngine` and refuses revisions declaring `permissions.net.deviceEngine`
  even under full access. Upgrade device-docker to a revision using the kernel broker.
- Updated dependencies [291ce10]
- Updated dependencies [de15204]
- Updated dependencies [61e9c8b]
- Updated dependencies [c4d2548]
  - @capybara-hq/kernel@0.1.0-rc.212

## 0.1.0-rc.240

### Patch Changes

- 24de5c2: Restrict frozen E2B transitions to receipt processing, skip retired credentials and retry unresolved frozen creates at most daily on inventory sweeps.
- 121b3fa: Read secret kernel settings from mounted files with the _FILE environment variable suffix.
- Updated dependencies [b09dd23]
- Updated dependencies [24de5c2]
- Updated dependencies [121b3fa]
  - @capybara-hq/kernel@0.1.0-rc.211

## 0.1.0-rc.239

### Patch Changes

- 5e91f48: Mark the engine and cloud device transports at permission catalog 19. Require verified Docker and E2B brokers for isolated work. Keep third-party cloud providers on reviewed server full access in the kernel and plugin checks. Refresh Compose approvals and remove the device fixture placement override. Pin device-docker rc.46 and the matching sandbox and egress images. Enable the five Docker service methods for the reviewed plugin and agent pair. Use the rc.46 private h1 template when installing device-e2b from the marketplace.
- Updated dependencies [5e91f48]
  - @capybara-hq/kernel@0.1.0-rc.210

## 0.1.0-rc.238

### Patch Changes

- Updated dependencies [4c61eb6]
  - @capybara-hq/kernel@0.1.0-rc.209

## 0.1.0-rc.237

### Patch Changes

- Updated dependencies [cd50bdf]
  - @capybara-hq/kernel@0.1.0-rc.208

## 0.1.0-rc.236

### Minor Changes

- ade3d02: Enable sandbox services and viewer streams on Docker with a matching device-docker revision.
  The kernel records each launch so revoked services can be stopped across replicas.

### Patch Changes

- Updated dependencies [ade3d02]
- Updated dependencies [99b1c8d]
- Updated dependencies [2087f72]
  - @capybara-hq/kernel@0.1.0-rc.207

## 0.1.0-rc.235

### Minor Changes

- cfa242f: Add the operator command `capybara devices e2b cleanup-legacy` to list legacy E2B sandboxes
  and audit confirmed deletions. Review the team-wide dry run and pass its digest with `--confirm <digest>`. Only devices attributed to this deployment qualify.

### Patch Changes

- cc46c4f: Update the Docker sandbox agent digest to match the device-docker rc.45 source pinned by bootstrap.
  Docker deployments need a sandbox image built with the matching agent tree.
- Updated dependencies [ad40b31]
- Updated dependencies [ad40b31]
- Updated dependencies [cc46c4f]
- Updated dependencies [cfa242f]
- Updated dependencies [2ecb89d]
- Updated dependencies [e27b346]
- Updated dependencies [ad40b31]
- Updated dependencies [ad40b31]
- Updated dependencies [758ea12]
- Updated dependencies [f5f478b]
  - @capybara-hq/kernel@0.1.0-rc.206

## 0.1.0-rc.234

### Patch Changes

- 814ca61: Pin device-local 0.1.0-rc.33 in the bootstrap manifest so isolated setup registers
  the provider without reading `ctx.dialIn` or `ctx.devices` (capybara-hq/plugins#589).
  Update device-docker to 0.1.0-rc.45 from the same marketplace revision. Deployments
  that approved the previous bootstrap batch must approve the new review hashes.
- 64c333a: Support accessible content cards with independent actions and configurable remaining-quota meters on plugin pages. Forward copyable commands, field facts, dense buttons, wrapping badges and rich radio labels.
- Updated dependencies [2c994fd]
- Updated dependencies [6dd73c7]
  - @capybara-hq/kernel@0.1.0-rc.205

## 0.1.0-rc.233

### Patch Changes

- 647dd98: Recover sandbox reservations under capacity pressure after a supervisor ends its session and Docker confirms the container is absent. Expose retained reservations in guard logs and the node budget.
- aabd25d: Group external conversations by tool and device and preselect the group's device when starting a conversation.
- 368a3b9: Expose Checkbox, RadioGroup with per-option descriptions, and UsageMeter to plugin pages and the testing host.
- 60250e1: Project mode tiers, review and restart requirements for managed conversations. Review full access at launch and refresh conflicting mode decisions before confirming again.
- c408e7d: Show target permissions and turn outcomes in the same approval cards and run rows as ordinary conversations. Stack larger approval action sets on small screens.
- 74a7421: Show the tool, device and target icon on recent and all-conversation rows, and scope filters to the selected device.
- b3449c8: Allow conversation target providers to supply inline SVG icons up to 8192 characters and reject other data URLs.
- Updated dependencies [647dd98]
- Updated dependencies [737ecb2]
- Updated dependencies [8dc1ae9]
- Updated dependencies [aabd25d]
- Updated dependencies [60250e1]
- Updated dependencies [b3449c8]
  - @capybara-hq/kernel@0.1.0-rc.204

## 0.1.0-rc.232

### Minor Changes

- 35667f4: Docker Compose routes Docker devices through the device-engine guard: `device-engine-guard` (the
  kernel image, non-root, on no network) is the only service that mounts `/var/run/docker.sock`, and
  `sandbox-proxy` (HAProxy uid 99, the device-docker ACL v2) reaches only the guard's Unix socket. New
  required `.env` values: `CAPYBARA_DEPLOYMENT_ID`, `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET` and `CAPYBARA_DOCKER_GID`, plus the
  guard's copy of the caller secret in `secrets/device_engine_caller_secret` beside `compose.yaml`
  (0400, owned by uid 10003; `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE` names another file).
  `sandbox-proxy` and the guard run read-only, and `sandbox-proxy` mounts
  `sandbox-proxy/haproxy.cfg` from beside `compose.yaml` instead of an inline config, so copy that
  file with it. The guard's key volume
  `device-engine-key` must be excluded from backups. The isolation overlay wires the peer probe
  (paired mode). `pnpm check:compose-sandbox` checks the rendered Compose models (now also `read_only`).
  
  The kernel's bootstrap marketplace pin moves to the plugins commit that ships the guard-route
  `haproxy.cfg` (2a65171, the merge of capybara-hq/plugins#569), and device-docker to 0.1.0-rc.44,
  the version that commit lists.

### Patch Changes

- 03db394: Route Docker device work through the kernel transport under the device lease. The kernel checks the
  deployment configuration, requires runsc for isolated work and checks the live host.no-isolation
  grant for device-only work. Each replica verifies the instance against its recorded CPU, memory and
  disk limits. Migration 0300 retains the separate workspace quota across instance replacement.
- 9be3c4a: The Docker production transport runs commands and owns each device's network (core#2312 C4b).
  `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill` go through the agent
  supervisor, every agent exec as user `0`. Secure input travels in the v2 stdin frame.
  The command uses the proxy IPv4 address from the current inspect.
  Service methods answer `capability_missing`. `syncServiceNetwork` stays deny-all. The
  stop and kill path still needs no image.
  
  Each instance joins only `cap-device-<device>-net`, an internal bridge without IPv6. Its only way
  out is the device's egress proxy `cap-device-<device>-egress`: mount-free, user `1000` and fixed
  limits, on the shared egress network and the device network. Its labels carry the network fence
  and a digest of its rules, and it is checked by inspect and its health probe before use. Only a
  call under the device's exclusive lease republishes the proxy: it refuses a higher published
  fence, then deletes the inspected proxy by its Id, creates and starts the new one, checking the
  lease before each step and removing what it created if anything fails. While the proxy is missing,
  the instance has no egress path. Retiring a device removes its proxy too.
  
  A shared call that finds the proxy different is refused, typed, after inspects alone. The kernel
  then makes one exclusive upgrade and republishes the confirmed publication. A read retries once.
  `exec`, `startBackground` and `writeFile` record and answer one neutral text, live and on replay:
  nothing ran, run the call again. A failed republication is logged and counted
  (`capybara.device.network_republishes`). Nothing loops.
  
  The device-engine guard scopes networks the way it scopes mounts. An instance may join only its
  own device's network, and the egress proxy only that network and the egress network. Network
  creates are limited to those names, with the profile's one driver option and no IPAM choice. It
  refuses an Engine older than 26.0.0, which forwards an internal-only container's DNS to external
  servers (moby/moby#47589, CVE-2024-29018). It removes a container by Id only for a device's egress
  proxy. The kernel route binds container and network names to the dispatch's device.
- f4d2391: The Docker production transport serves profile v2 and its lifecycle and file methods
  (core#2312 C4a). Names are deterministic (`cap-device-<device>` volumes `-ws`, `-skills` and
  `-state`, the container `cap-device-<device>-g<generation>`). The container runs `/opt/cap/init` as
  root with `Init`, a read-only root, every capability dropped, private namespaces, a root `/run/cap`
  tmpfs, the state volume at `/var/lib/capybara`, and a seccomp profile sent inline: the Docker
  default without `ptrace`, `process_vm_readv` and `process_vm_writev`, pinned by its SHA-256. Every
  profile constant is checked by inspect before the start. The agent is reached only by short
  attached execs of `/opt/cap/supervisor` as root, one v2 frame each; create and resume run `settle`,
  `harden` and `version` against the pinned agent digest before any work. The guard and the
  sandbox-proxy ACL admit exactly that `SecurityOpt` and that exec, and device-docker's declarations
  are the transport's.
  
  While a pinned image is missing the route still sends the stop path (inspect, unpause, stop, kill
  and remove) of the dispatch's own device. A started instance whose `settle`, `harden` or `version`
  refuses is removed in the same dispatch. The inspect also fails closed on any HostConfig field
  outside the profile that is not at Docker's default, on missing masked or read-only paths, on an
  AppArmor profile other than the default and on foreign labels. The guard holds each image to its
  exact profile: sandbox mounts only at `/workspace`, `/skills` (read-only) and `/var/lib/capybara`,
  tmpfs only at `/tmp` and `/run/cap`, user `0`, `PidsLimit` 1024 and no swap; the egress proxy
  mount-free as user `1000` with fixed limits. runsc counts as registered only with `--oci-seccomp`,
  without which gVisor ignores the seccomp profile.
  
  A create whose instance was never recorded owes its destroy: the next create on the same files
  destroys the name first, for every provider, and the every-minute sandbox sweep destroys it by
  name once its `creating` row on a ready file system is two minutes old (twice the create deadline, in database time). New platform-only settings `sandbox.limits.maxCpu`
  (64) and `sandbox.limits.maxMemoryMb` (262144) bound `sandbox.limits.cpu` / `memoryMb` and every
  organization's override, refused at save time; Compose passes the same values to the
  device-engine guard (`DEVICE_ENGINE_MAX_CPUS`, `DEVICE_ENGINE_MAX_MEMORY_MB`, from
  `CAPYBARA_SANDBOX_MAX_CPUS` and `CAPYBARA_SANDBOX_MAX_MEMORY_MB`), which refuses a larger instance.
- Updated dependencies [c66120c]
- Updated dependencies [35667f4]
- Updated dependencies [f1ff885]
- Updated dependencies [03db394]
- Updated dependencies [9be3c4a]
- Updated dependencies [f4d2391]
  - @capybara-hq/kernel@0.1.0-rc.203

## 0.1.0-rc.231

### Patch Changes

- bae5b73: The platform model gateway admits Anthropic's `GET /v1/models/{id}` (the SDK's `models.retrieve`)
  for isolated revisions: one path segment in the model id grammar, no query, the same origin,
  prefix and `x-api-key` placement. In `model-provider.stream` the id must be the call's own
  model. In `model-provider.listModels` it must be one of the configured `models`. Without a
  catalog only the list GET is available. A placement declares it with the path prefix `/v1/models`.
- 66d4803: Allow Ark providers to discover endpoints through a reviewed ListEndpoints operation during
  model listing and deployment checks. The kernel owns signing and returns only discovery fields
  or a fixed failure reason.
- 3a0f7de: Run CLI test children with enforced row-level security and report unscoped queries to the parent test.
- 15cf01b: Enforce PostgreSQL row-level security by default. Use a restricted serving role and a separate migration owner. Serving roles cannot own kernel tables or belong to a role that owns them.
- 0938544: Refresh valid permission leases' synchronous confirmation timestamp when a grant-epoch poll observes the epoch unchanged, so synchronous provider calls (`TriggerSource.events`, `PushProvider.apps`, `WebFetch.configured`) are not refused during an unrelated grant-epoch bump's revalidation read after >5 s of quiet operation while keeping the 5 s revocation bound intact.
- 9e15968: Commit device file resets with their audit record so a crash before queue delivery cannot lose the wipe. Replaying a completed reset leaves replacement files intact.
- a89ea0e: Recheck the active execution claim at tool and model dispatch and require transactional writes under a run fence. A replaced worker cannot archive tool results. Sandbox cleanup stays under its lease, and OAuth refresh results are committed only if the original credential is still current.
  
  Record reviewed sandbox service launches before dispatch and retain confirmed starts across run takeover while the sandbox lease and generation remain current.
  
  Keep member credentials when the OAuth client is misconfigured and prevent a late client grant from restoring a disconnected connector.
- 88620c1: Show review holds on unattended task runs when a delegated operation still requires approval.
- bae5b73: Isolated model providers can place their key on a reviewed request under the `ark-v1` and
  `bailian-v1` region profiles. The kernel derives the origin from the same effective config as
  the key. Review lists every possible origin. Each operation limits the method, path, query and
  DashScope headers. Bailian model lookup is bound to the current stream's model.
  
  Public Anthropic model retrieval now checks the same exact path and model as the private gateway.
  The isolated model broker rejects child-supplied Authorization, Cookie and X-Api-Key headers
  even on keyless requests. Image downloads without credentials use public-only network checks.
- Updated dependencies [bae5b73]
- Updated dependencies [66d4803]
- Updated dependencies [2d2586d]
- Updated dependencies [30cec88]
- Updated dependencies [b56acbc]
- Updated dependencies [a63abca]
- Updated dependencies [f59a447]
- Updated dependencies [c3b12b0]
- Updated dependencies [5437ca5]
- Updated dependencies [68a5b0b]
- Updated dependencies [837da49]
- Updated dependencies [15cf01b]
- Updated dependencies [7b9d452]
- Updated dependencies [e42bfa0]
- Updated dependencies [837da49]
- Updated dependencies [837da49]
- Updated dependencies [837da49]
- Updated dependencies [ed61534]
- Updated dependencies [102a954]
- Updated dependencies [0938544]
- Updated dependencies [837da49]
- Updated dependencies [173c26b]
- Updated dependencies [1a0b01c]
- Updated dependencies [9e15968]
- Updated dependencies [defe546]
- Updated dependencies [a89ea0e]
- Updated dependencies [6ccf683]
- Updated dependencies [88620c1]
- Updated dependencies [86e9025]
- Updated dependencies [bae5b73]
  - @capybara-hq/kernel@0.1.0-rc.202

## 0.1.0-rc.230

### Patch Changes

- 4f020f8: Drop the obsolete device grant timing columns (migration 0295): grant and directory expiry,
  the reminder revision, work deadlines and acknowledged revisions, and dependency expiry. The
  migration refuses to run while a timed grant or directory is still live. Remove the dated
  withdrawal sweep and jobs, the owner list's `requiresConfirmation` flag and the one-shot
  `capybara devices withdraw-dated-directories` command.
- Updated dependencies [4f020f8]
- Updated dependencies [b429ed5]
- Updated dependencies [b57164d]
- Updated dependencies [8ca9090]
- Updated dependencies [5ae659d]
- Updated dependencies [ee8405f]
- Updated dependencies [3a86ad9]
- Updated dependencies [102f82e]
  - @capybara-hq/kernel@0.1.0-rc.201

## 0.1.0-rc.229

### Minor Changes

- d8a5e38: The device-engine guard reports `allowMissingSourceForTests` in every attest answer and warns at
  startup while `DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS` is on. The kernel's Docker route
  refuses such a guard (`test_source_flag`) unless its own test seam accepts it, `capybara
  device-engine enroll` refuses it, and `capybara doctor isolation` shows it through an attest from a
  kernel container and checks the host Docker socket the guard holds (a gid-0 socket is refused).

### Patch Changes

- be1b181: Adds the device Engine pairing record (`device_engine_pairings`, migration 0292) and the production
  Docker route on it, not yet wired into device dispatch. New platform-only config:
  `deployment.id` (`CAPYBARA_DEPLOYMENT_ID`) and `sandbox.dockerEngine.url`. The route attests
  through sandbox-proxy and the device-engine guard on one connection that it never redials. Every
  attest checks the guard's answer against `deployment.id` and the pairing record, and refuses a
  missing required fact. The first attest enrolls the Engine automatically when no Docker device
  exists. New CLI command `capybara device-engine enroll` for human re-enrollment.
  `capybara doctor isolation` now prints the pairing state and the AppArmor (SELinux) note, and flags
  the guard's missing-source test switch.
- Updated dependencies [9bc0c34]
- Updated dependencies [d2ab517]
- Updated dependencies [2017b23]
- Updated dependencies [4da87d5]
- Updated dependencies [1558109]
- Updated dependencies [be1b181]
- Updated dependencies [d8a5e38]
- Updated dependencies [3f6bbd2]
- Updated dependencies [084d0a9]
- Updated dependencies [ee45380]
- Updated dependencies [b6dbc84]
- Updated dependencies [fd7b469]
- Updated dependencies [152b084]
- Updated dependencies [b84213e]
  - @capybara-hq/kernel@0.1.0-rc.200

## 0.1.0-rc.228

### Patch Changes

- 2daf15b: The permission review names each device host service as running as the device's owner, outside
  the sandbox. The extension page and the permission inventory say that the server is isolated,
  rather than calling the whole plugin isolated.
- Updated dependencies [4dc3158]
- Updated dependencies [547b474]
- Updated dependencies [ffa333d]
- Updated dependencies [683f53e]
- Updated dependencies [9322371]
- Updated dependencies [a85c617]
- Updated dependencies [d0d501b]
- Updated dependencies [01c6461]
- Updated dependencies [988b46e]
  - @capybara-hq/kernel@0.1.0-rc.199

## 0.1.0-rc.227

### Patch Changes

- 6062722: A background task on a device machine that is logged out, signed out, deleted or replaced by a new login, or whose account is signed out everywhere, now ends as lost with an unknown outcome instead of showing as running forever; TaskOutput reports its status even when the device cannot be read.
- a671460: Isolation host CPU weights (#1519): `docker/isolation-host/setup.sh engine` installs
  `capybara.slice` (`CPUWeight=1000`) at the cgroup root and inside it `capybara-kernel.slice`
  (400), `capybara-data.slice` (400) and `capybara-lanes.slice` (100, with the existing sandbox
  caps), and sets the dedicated Engine's `cgroup-parent` to `capybara-lanes.slice` (it replaces
  `capyiso.slice`). `compose.isolation-host.yaml` puts the kernel roles, the guard and HAProxy in
  `capybara-kernel.slice` and PostgreSQL and Valkey in `capybara-data.slice`. `preflight` checks the
  weights, that a probe sandbox lands in the lanes slice and where each running container sits.
  Security agents, `docker.service` and `containerd.service` are untouched. The isolation-load
  harness refuses a `--reference-host` run outside `capybara-kernel.slice` or with other weights,
  and the capacity report records the cgroup weights the run used.
- 70aa638: Isolation host load harness test dockerd (#1519): `docker/isolation-host/setup.sh load-engine` takes
  optional `--data-engine-unit`, `--data-engine-config` and `--data-engine-socket` for the harness's
  test dockerd and sets its `cgroup-parent` to `capybara-data.slice`, so the harness's PostgreSQL,
  Valkey and HAProxy run in the data slice (its unit stays in `system.slice`, no drop-in). They follow
  the Engine options' rules (canonical paths, the unit's `ExecStart` passes the config, the socket is
  served by it, never the default, dedicated or harness Engine, also by ID), and the dockerd restarts
  only when its config changed and it runs no containers. `rollback-load-engine` puts its daemon JSON
  back byte for byte, and refuses without the options while that change is recorded. The state
  directory `/var/lib/capybara-load-engine` and its per-unit directories are now created `0700`, as
  the dry run prints (they were `755`).
- 2a3131e: Isolation host CPU weights for a load harness Engine (#1519): `docker/isolation-host/setup.sh
  load-engine --engine-unit UNIT --engine-config FILE --engine-socket PATH` installs the same four
  slices as `engine`, sets the given Engine's `cgroup-parent` to `capybara-lanes.slice` and adds a
  `Slice=capybara-kernel.slice` drop-in to its unit, restarting it only when something changed and
  it runs no containers; nothing else of the production setup. The three options must name one
  Engine (the unit's `ExecStart` passes the config, the socket is served by it, canonical paths),
  never the default or the production one (also by Engine ID). `rollback-load-engine` puts back the
  original daemon JSON byte for byte and any slice file that existed before, and removes the
  drop-in and the other slices unless the production Engine is installed. The isolation-load
  reference host steps run both test dockerds as units and use it; the harness's placement errors
  name it.
- 2014389: The 4.3b scale agent runs as a socket-activated systemd unit (#1519): `docker/isolation-host/setup.sh
  scale-agent` installs `capybara-scale-agent.socket` and `capybara-scale-agent@.service` (the load
  account, `capybara-kernel.slice`, a read-only file system but the guard state directory, a private
  `/tmp`) and the root-owned forced command that relays the controller's SSH session to it;
  `rollback-scale-agent` removes them. The agent speaks over that session's stdio only: no loopback
  listener, tunnel or bootstrap token. `scale-smoke-entry.ts` proves the wiring with one small step
  and no rating.
- f7c6a81: Files and directories staged for isolated extensions get their modes set explicitly, so a host
  with umask 077 no longer narrows them: the kernel's package archive stays 0640 for the guard, and
  the guard's vault directories (0755), unpacked package files (0644) and vault class file (0444)
  stay readable to the sandbox user (#1519).
- 33783dc: The dial-in `settled` receipt no longer has a `sameBoot` proof: protocol 8 work recorded no process containment, so only a reboot of the original machine settles it. The kernel now challenges a machine that owes legacy work on its original boot even when only host debt is owed, so the device can stop what it can and ask its user to restart, and it accepts only a reboot receipt. The fake dial-in machine's `settle` option returns `false` or a reboot proof.
- cc1ddcd: Breaking: object storage runs only in the isolated tier once the isolated `object-store-s3`
  0.1.0-rc.18 is pinned. There is no migration path: reset the database and bucket, configure the
  isolation host and storage again (`docs/deploy/upgrade.md`, "Breaking: object storage runs only
  isolated"; #1519).
- 30ce6de: Object storage runs only in the isolated extension tier. A replica without
  `extensionHost.isolation` refuses its object store and does not start. Any other `object-store@1`
  provider beside the required bootstrap store is refused, not elected. The CLI no longer sets up
  object storage: `capybara bootstrap` leaves entries whose files need it to the next kernel start,
  and `capybara plugins import` refuses them (import from `/admin/plugins`). The isolation harness's
  `storage` option accepts only `{ isolated: true, s3 }` and installs the brokered store.
  Isolated dual replicas also offer `replica.createOrg(owner, plugins)` (an org created through the
  kernel's route with `plugins` switched on) and `replica.callTool(call)` (a tool of an isolated
  plugin called through its isolated lane, as the runtime would).
- 863f650: Add `capybara relogin residual`, a super-admin operator command that lists (dry run by default)
  and with `--apply --reason` erases terminal device replacement decisions whose personal device is
  gone, which otherwise block every account erasure until their org is purged.
- Updated dependencies [aedeafe]
- Updated dependencies [1ed5858]
- Updated dependencies [b5f3638]
- Updated dependencies [ff63b67]
- Updated dependencies [d2cf04a]
- Updated dependencies [2745ca4]
- Updated dependencies [31475dd]
- Updated dependencies [35afa1c]
- Updated dependencies [d2cf04a]
- Updated dependencies [5ea2851]
- Updated dependencies [ca233c0]
- Updated dependencies [3286121]
- Updated dependencies [064d2d2]
- Updated dependencies [961b9cc]
- Updated dependencies [7e0e369]
- Updated dependencies [ca0cebd]
- Updated dependencies [67fa838]
- Updated dependencies [b24c099]
- Updated dependencies [33783dc]
- Updated dependencies [30ce6de]
- Updated dependencies [9365e1b]
- Updated dependencies [c123294]
- Updated dependencies [89d6d6c]
  - @capybara-hq/kernel@0.1.0-rc.198

## 0.1.0-rc.226

### Patch Changes

- a54d3f9: The device link page offers the person's own local devices that have no active machine (logged
  out, or signed out in Devices) again, and confirming attaches the new login to the device
  directly, keeping its id, name, settings and conversation bindings.
- 8a26ca4: The device link page now says "Connected" after a normal confirmation and tells the person to go
  back to the terminal. The device IDs and the recovery steps moved behind a collapsed "Terminal
  didn't confirm?" disclosure.
- f291669: The extension sandbox starts its worker with a single-threaded garbage collector, so a collection
  no longer spends a lane's whole CPU quota at once and stalls the worker's event loop.
- 3b79465: Breaking: single-login database mode is removed. Every deployment runs split database roles on
  PostgreSQL 16 or newer; `db.mode` and `db.extensionProvisioningUrl` are gone (the config refuses
  them), and so are the conversion from one login to split roles, the `capybara.database_mode`
  marker (dropped by migration 0288) and the `extension.db_login_unavailable` error. There is no
  upgrade path: a database that still runs one login must be reset and reinstalled with split roles
  (docs/deploy/upgrade.md). The testing helpers `testDbModeConfig` / `testDbModeEnv` are renamed
  `testDbRolesConfig` / `testDbRolesEnv`, and `startTestKernel` always prepares split roles (#1519).
- Updated dependencies [6c07c51]
- Updated dependencies [a0e8c23]
- Updated dependencies [1502738]
- Updated dependencies [3b79465]
  - @capybara-hq/kernel@0.1.0-rc.197

## 0.1.0-rc.225

### Patch Changes

- Updated dependencies [65ceead]
  - @capybara-hq/kernel@0.1.0-rc.196

## 0.1.0-rc.224

### Patch Changes

- Updated dependencies [2c4773d]
- Updated dependencies [9ad41eb]
- Updated dependencies [e16ca4b]
- Updated dependencies [dea9060]
- Updated dependencies [d3841c7]
- Updated dependencies [e391604]
- Updated dependencies [2c4773d]
- Updated dependencies [7bf9e9a]
  - @capybara-hq/kernel@0.1.0-rc.195

## 0.1.0-rc.223

### Patch Changes

- 8d9598a: Raise the default `net.maxConnectionsPerOrigin` from 32 to 64: at 32 concurrent provider streams to one origin, a request could wait for a pooled connection while the previous stream released its own.
- Updated dependencies [5d5f1bf]
- Updated dependencies [ef49498]
- Updated dependencies [8d9598a]
  - @capybara-hq/kernel@0.1.0-rc.194

## 0.1.0-rc.222

### Patch Changes

- 0b18464: Show background tasks in the agent map and preserve navigation back to task details.
- 5a11b9e: Let device owners enable outside-sandbox commands when reviewing auto mode for a conversation or task. Show when this turns on the device-wide switch and reject changes that would activate another grant.
- 011d4c7: Explain when a device can start with an empty workspace and where to ask about file recovery.
  Remove sign-out instructions that could discard the original device connection.
- 6c16e0e: Prevent device settings and one-time approvals from activating existing outside-sandbox grants. Require active device consent before granting outside-sandbox access.
- 6bb914e: Fade messages above the floating composer on narrow and touch screens so text and links do not show through gaps between controls.
- 9e9acaa: Reduce the per-request cost of pooled extension HTTP egress (`ctx.net.fetch`) without changing its checks: one Response per request, no per-request dispatcher Proxy, wait stats read only when the pool is busy, remembered address checks and fingerprints of the plugin's own credential headers, and one linked signal per request.
  
  Count extension egress bytes for `capybara.extension.net.bytes` in-process and report them when the metric is collected, and add a response's received bytes once its body ends: org usage still counts every chunk as it arrives.
- Updated dependencies [b3aecad]
- Updated dependencies [5a11b9e]
- Updated dependencies [b739637]
- Updated dependencies [6c16e0e]
- Updated dependencies [21bdc1f]
- Updated dependencies [e36dce8]
- Updated dependencies [db1ac64]
- Updated dependencies [9e9acaa]
- Updated dependencies [afb7dcd]
- Updated dependencies [6ef6ab7]
- Updated dependencies [121a714]
  - @capybara-hq/kernel@0.1.0-rc.193

## 0.1.0-rc.221

### Patch Changes

- 1d03f40: Hide stale host service approvals while a device applies a lower permission ceiling and refresh them when the device is ready.
- Updated dependencies [40bff55]
- Updated dependencies [8ea3ac6]
  - @capybara-hq/kernel@0.1.0-rc.192

## 0.1.0-rc.220

### Patch Changes

- 4765304: Stage cloud cleanup during irreversible organization erasure, track bounded deployment recovery and expose the unconfirmed resource count before deletion. Super admins can inspect time-limited orphan candidates. Isolated cloud providers remain disabled.
- 58bf8f6: Add the one-shot `capybara devices withdraw-dated-directories` command for the
  protocol 10 maintenance window. Follow the device cutover runbook. Drain protocol 9
  work and host services, isolate all writers and producers, then require a signed
  inventory and exclusive deployment reservation. Keep traffic closed until independent
  checks confirm zero outstanding decisions in every organization.
- 183cdf0: Upgrade the kernel, device program, `device-local` and any installed `local-agents` daemon together during the protocol 10 maintenance window. [#2065](https://github.com/capybara-hq/core/pull/2065) requires the same `modeDigest` admission contract throughout. Drain protocol 9 work and host services before switching. Keep admissions closed until the isolated rehearsal and independent review pass and all organizations have zero remaining old grants and directories.
  
  [Marketplace revision 0b0eb7c](https://github.com/capybara-hq/plugins/commit/0b0eb7c94d73924f400e6e09df9131827b4c2e2f) supplies both packages. Bootstrap preinstalls only `device-local` of this pair. Where `local-agents` is installed, a super admin must review the new revision again and the owner must approve the new service files again on each device.
  
  - `@capybara-hq/plugin-device-local@0.1.0-rc.32` — `sha512-4bRS5cqrgXKiJy9XDRbrprVko/SN/or99oBZs0Vkf9jE3azVGACcghFpZzQVB0+LV1XcazO6t/vwhQfFlvNr1Q==`
  - `@capybara-hq/plugin-local-agents@0.1.0-rc.11` — `sha512-gdQB0ZLv1Y5Bs4I/e9H/50c0JRRZuZWlxNxTrfjXT3eDXZP7esbH12x7V15cswJ3X6fE8tBD45ke6r6zfkfGeg==`
- Updated dependencies [4765304]
- Updated dependencies [58bf8f6]
- Updated dependencies [200909c]
- Updated dependencies [b5f3600]
- Updated dependencies [6cadd65]
  - @capybara-hq/kernel@0.1.0-rc.191

## 0.1.0-rc.219

### Patch Changes

- cc1e8a6: Keep owner device grants and conversation directories active until withdrawn. Require device protocol 10 and drain outstanding stops before new dispatch. Drain timed grants before upgrading the kernel.
  
  **Do not deploy these images.** They still pin the protocol 9 provider `device-local` 0.1.0-rc.31. This release carries the protocol 10 SDK. Deploy only the following release that pins the matching protocol 10 providers.
- Updated dependencies [9e00611]
- Updated dependencies [d3d81ca]
- Updated dependencies [cc1e8a6]
- Updated dependencies [c219937]
- Updated dependencies [37bf94e]
- Updated dependencies [566ccc2]
- Updated dependencies [5728ea9]
- Updated dependencies [8f0a19b]
- Updated dependencies [280b42c]
- Updated dependencies [83f61b7]
- Updated dependencies [01dba97]
- Updated dependencies [0626fa2]
- Updated dependencies [3b1ae83]
  - @capybara-hq/kernel@0.1.0-rc.190

## 0.1.0-rc.218

### Patch Changes

- Updated dependencies [49a5d8b]
- Updated dependencies [08e5ba0]
- Updated dependencies [d835d54]
- Updated dependencies [32ec286]
- Updated dependencies [e175835]
- Updated dependencies [022bf8c]
- Updated dependencies [d0c30ab]
- Updated dependencies [6beaba0]
  - @capybara-hq/kernel@0.1.0-rc.189

## 0.1.0-rc.217

### Patch Changes

- Updated dependencies [a067169]
- Updated dependencies [77bf303]
- Updated dependencies [ef48bab]
- Updated dependencies [7ea435a]
- Updated dependencies [4bd48ab]
- Updated dependencies [94e9184]
  - @capybara-hq/kernel@0.1.0-rc.188

## 0.1.0-rc.216

### Patch Changes

- Updated dependencies [050d857]
- Updated dependencies [f64d1e6]
- Updated dependencies [e638423]
- Updated dependencies [94c930b]
- Updated dependencies [f463c94]
  - @capybara-hq/kernel@0.1.0-rc.187

## 0.1.0-rc.215

### Patch Changes

- 4f871af: Refresh the plugin marketplace, bootstrap packages and Docker build contexts for device-provider@2. Device-local now requires protocol 9. Upgrade the device program after deploying these pins.
- @capybara-hq/kernel@0.1.0-rc.186

## 0.1.0-rc.214

### Patch Changes

- Updated dependencies [86cebe4]
- Updated dependencies [4279a90]
- Updated dependencies [0a83c2f]
- Updated dependencies [d74e704]
- Updated dependencies [b001599]
  - @capybara-hq/kernel@0.1.0-rc.186

## 0.1.0-rc.213

### Patch Changes

- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [fe9b436]
- Updated dependencies [c347cc0]
- Updated dependencies [eb508bb]
- Updated dependencies [a2371af]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [6b63091]
- Updated dependencies [6b63091]
  - @capybara-hq/kernel@0.1.0-rc.185

## 0.1.0-rc.212

### Patch Changes

- Updated dependencies [a1622e5]
- Updated dependencies [1b41bde]
  - @capybara-hq/kernel@0.1.0-rc.184

## 0.1.0-rc.211

### Patch Changes

- a2c8c04: Require separate super admin consent for organization calls that use platform credentials. Enforce field ownership and exact destinations at isolated admission and in the credential broker.
- 9a844e4: Start isolated extension lanes with their guard-selected memory and CPU limits, including stream lanes and custom profiles. Upgrade the Engine guard and sandbox image together.
- Updated dependencies [a2c8c04]
- Updated dependencies [8a05a07]
- Updated dependencies [a2c8c04]
- Updated dependencies [5faede8]
- Updated dependencies [9a844e4]
- Updated dependencies [fbed984]
  - @capybara-hq/kernel@0.1.0-rc.183

## 0.1.0-rc.210

### Patch Changes

- b92d5e8: Prevent visible links from automatically fetching page metadata and exhausting the API quota while browsing the web app.
- Updated dependencies [ccd35e9]
- Updated dependencies [59b9303]
- Updated dependencies [05db08b]
- Updated dependencies [0addf6a]
- Updated dependencies [87860ee]
- Updated dependencies [3fd8a21]
- Updated dependencies [60a93c7]
- Updated dependencies [1df62f8]
- Updated dependencies [a8addf0]
- Updated dependencies [1aec90c]
- Updated dependencies [16ed45b]
  - @capybara-hq/kernel@0.1.0-rc.182

## 0.1.0-rc.209

### Patch Changes

- dafda9f: Show retained extension data even when no plugins remain, link to data management, and block deletion when the preflight refresh fails.
- 811bc4b: Start owner-device conversations in Request approval and show when a grant has ended. Show device names with IDs, compact empty permission lists, and localize login guidance and runtime cache cleanup messages.
- Updated dependencies [4fc39b0]
- Updated dependencies [cb8b5e5]
- Updated dependencies [4fc39b0]
- Updated dependencies [b823a45]
- Updated dependencies [811bc4b]
- Updated dependencies [34f0baa]
  - @capybara-hq/kernel@0.1.0-rc.181

## 0.1.0-rc.208

### Patch Changes

- 0e59b4b: Use lowercase private hosts across signing and device admission, including bracketed IPv6 addresses.
  Verify deferred approvals in counter order when the same signature also authorizes the command.
  Recheck fresh passkey counters under the machine lock before storing an approval.
- 2b60f29: Keep updates that require full access pending until reviewed. Reject grants missing required execution realms and add the read-only `capybara extensions check-realms` upgrade check.
- 0f6c947: Keep a refused remembered private host out of a command's grants while checking its other approvals.
  If the sandbox blocks the remembered host, show the replacement on the pending card and renew its proof on approval.
- Updated dependencies [d2a6591]
- Updated dependencies [2b60f29]
- Updated dependencies [0e59b4b]
- Updated dependencies [0f6c947]
- Updated dependencies [3208c4b]
  - @capybara-hq/kernel@0.1.0-rc.180

## 0.1.0-rc.207

### Patch Changes

- 5a9b479: Await dial-in close notifications after releasing the connection lease. Providers must return
  a promise from onClose. Tool handlers must await requestSiteAccess before returning or throwing
  so the kernel can record the report on the live call.
- Updated dependencies [5a9b479]
- Updated dependencies [649b4e4]
- Updated dependencies [f055af7]
- Updated dependencies [03c2968]
- Updated dependencies [814dbb0]
- Updated dependencies [a177838]
  - @capybara-hq/kernel@0.1.0-rc.179

## 0.1.0-rc.206

### Patch Changes

- 332ccd8: Pin device-local 0.1.0-rc.30 for device protocol 8 and local-agents 0.1.0-rc.8 through the
  official marketplace. Refresh the Compose bootstrap review preseeds for the new pins.
- Updated dependencies [0f358b8]
  - @capybara-hq/kernel@0.1.0-rc.178

## 0.1.0-rc.205

### Minor Changes

- a511bb4: Ask owners to sign host service starts, calls and delegations with reviewed extension text. Activate tool delegations on approval and expose only the requesting service’s scope. Pass signed mode and answer choices to conversation targets.

### Patch Changes

- a511bb4: Add device signing key enrollment, verified human approvals, remote machine consent, and ordered delivery of signed operations.
- e38bcbd: Catalog 14 lets isolated revisions register policy hooks and tightens in-process checks too.
  In both modes only a successful `undefined` return allows the action. Return exactly
  `{ deny: string }` to deny with a reason. Verdicts must fit in 16 KiB. Missing, malformed, late or
  revoked decisions deny the action. Existing policy-only server grants move to isolation
  without another approval. The kernel retires those forcing reasons after all live replicas
  upgrade and preserves unrelated server permissions.
- a511bb4: Verify deferred delegations and host approvals on delivery, preserving the passkey counter at verification without spending a call. Bundle pending verifications with direct operations so newer signatures cannot overtake them. Review subagent delegations against the root conversation and keep signed project prompts complete after reload.
- a511bb4: Register passkeys when linking a computer and review signed requests, automatic access and computer permissions in the web app. Verify the device and signed scope before signing, and require a fresh review when another session changes a delegation.
- Updated dependencies [09c333e]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [e38bcbd]
- Updated dependencies [6f8fdf9]
- Updated dependencies [7807582]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
  - @capybara-hq/kernel@0.1.0-rc.177

## 0.1.0-rc.204

### Patch Changes

- 76df73c: Include pending revision reviews in the super admin plugin counts and show each plugin awaiting approval once.
- dd54dad: Permission catalog 12 admits connector@1, web-fetch@1, declared HTTP routes and UI embeds
  to isolation. Other server full-access reasons still apply. Pause approvals of affected
  revisions while replicas run different catalogs. After all replicas upgrade, the kernel
  retires obsolete server full-access reasons. Rolling back may require a new review.
  
  Before upgrading the kernel, upgrade and review any independently managed Jina installation
  at 0.1.0-rc.16 or earlier, including extra pins, to 0.1.0-rc.17 or later. Without its reader
  credential placement, isolated web fetch fails with an authentication error. The shipped
  bootstrap already pins rc.17.
- c0a98a4: Keep the new conversation composer at a stable height while devices and projects load.
- 48ccbbc: Suppress unfiltered Engine metadata on non-200 responses from the isolation guard's info endpoint.
- 471b38b: Review and revoke named device Engine grants independently in permission catalog 13.
  Review hashes change even for existing manifests. Regenerate pending reviews after the
  rollout. Device Engine transport remains disabled pending backend identity verification.
  Do not migrate providers or remove their existing egress permissions.
- Updated dependencies [dd54dad]
- Updated dependencies [81c3457]
- Updated dependencies [48ccbbc]
- Updated dependencies [7387b83]
- Updated dependencies [471b38b]
  - @capybara-hq/kernel@0.1.0-rc.176

## 0.1.0-rc.203

### Patch Changes

- f14e5d4: Concurrent host-service starts for the same files and entry share the on-machine consent
  question. A request whose deadline elapses while the question is open reports `pending`.
  The kernel explains the Not now cooldown and logs start refusals with the service key, reason,
  and any queued prompt ID.
- 6810b0f: Update the official marketplace and bootstrap pins to plugins commit 93610de1c (plugins#515): jina
  0.1.0-rc.17 (the reader keeps the API key in the kernel when isolated, through a `web-fetch.fetch`
  credential placement; `readerUrl` is platform-only), and connector-mcp 0.1.0-rc.19,
  connector-openapi 0.1.0-rc.19 and device-local 0.1.0-rc.29, which the marketplace commit carries.
  Regenerate the Compose bootstrap review preseeds: a deployment approved at the earlier pins approves
  the new batch once.
- Updated dependencies [f14e5d4]
  - @capybara-hq/kernel@0.1.0-rc.175

## 0.1.0-rc.202

### Patch Changes

- 3593035: An isolated extension's request that `ctx.net` refuses (a private address, plain http, a redirect
  on a credentialed request) now reaches the extension as a refusal (`refused`), not as a kernel
  failure (`failed`). An isolated web fetch then fails as `unavailable`, a connector call keeps its
  actionable error naming the refused host, a tool sees the refusal; the kernel logs the reason
  with closed fields (plugin, org, host, code) as before. Any other error of the request is still a
  failure.
- 3159e9a: Isolated providers no longer receive secret config values (plan task 3.3a, prerequisites (a)–(c)).
  
  - **Breaking for isolated extensions:** every config version and projection an isolated child
    receives has its secret fields removed. An isolated tool can no longer read a secret from its
    config; it needs a credential placement (`permissions.credentialPlacements` with
    `ctx.secrets.configReference`). No official isolated plugin reads one.
  - A revision whose secret deployment field no reviewed broker names (a credential placement, a
    push delivery endpoint or an identity policy) no longer runs isolated: the execution decision
    forces server full access with the new kernel key `execution.config.secret-unbrokered:<field>`
    (only when nothing else forces it, so revisions already in full access keep their review), and
    the isolated admission refuses it.
    - Third-party or private isolated plugins with a secret field no broker names now need a review
      for server full access after the upgrade (until now their children received the secret).
    - The key can also surface later: when another forcing reason of a revision is retired (for
      example a point becoming isolatable), an unbrokered secret then forces full access by itself,
      and the revision waits for a review instead of running isolated.
    - A deployment field marked secret in only one of the manifest and its compiled config schema
      is refused isolation with the field named (the kernel acts on the schema's marks, the review
      on the manifest's); `capybara-plugin check` reports it as `perm-secret-mark`.
  - SDK: credential placements accept the operation `web-fetch.fetch` (`CREDENTIAL_OPERATIONS`,
    `CredentialOperationName`); `WebFetchProvider.fetch` and `configured` take an optional
    `credentialPresent`, as `WebSearchProvider` does; a catalog row for the new kernel key.
  - Kernel: an isolated `web-fetch.fetch` gets the org's public config and `credentialPresent` in its
    request, like `web-search.search`; its key reaches a request only through its placement.
  - A config reference is still claimed within 30 s of issue, once; the credentialed request then
    runs for its operation's budget (30 s for directory and search, 600 s for web fetch), never past
    the invocation's deadline.
  - `@capybara-hq/testing`: the `isolation-web-fetch` fixture has an optional secret `apiKey`, placed
    through a `web-fetch.fetch` placement, one reference per request.
- Updated dependencies [3593035]
- Updated dependencies [3159e9a]
  - @capybara-hq/kernel@0.1.0-rc.174

## 0.1.0-rc.201

### Patch Changes

- Updated dependencies [64f37f9]
- Updated dependencies [7ae3a75]
- Updated dependencies [31cfd9f]
- Updated dependencies [2684d70]
  - @capybara-hq/kernel@0.1.0-rc.173

## 0.1.0-rc.200

### Patch Changes

- 28c1564: A rolling upgrade that moves a bootstrap pin no longer unloads the plugin. A kernel now trusts a bootstrap install on its own pin or on a pin of the deployment's latest completed bootstrap run (checked against that pin's integrity), so replicas of the old and the new kernel both serve it on either pin; an earlier pin is not trusted. A bootstrap install on any other version is reported pending (`bootstrap_pin_moved`, shown on the platform plugin page with the CLI and web steps to the pin) instead of failed (`import_failed`). A run of `capybara bootstrap --manifest <path>` makes that manifest's pins trusted until the next run: run only a released manifest.
  
  The bootstrap step no longer moves an enabled install to a pinned revision that has no grant while the serving one has one: the install keeps serving, the pinned package is stored for the review, and the run is not recorded done. A start retries it after applying a matching `bootstrap.approvedReviews` preseed (or `autoApprove` outside production); `capybara bootstrap` exits 1 and says to approve the batch first.
  
  `@capybara-hq/testing`: `createDualReplicaHarness` takes `fixtureTrust: false` (the replicas run the kernel's own trust admission), and `startExtraReplica(roles, { bootstrap | bootstrapManifest })` starts a replica with another bootstrap manifest.
- a03d862: Isolated extensions with database access can run on managed PostgreSQL (RDS, Cloud SQL) without a
  Unix socket: `extensionHost.isolation.postgresSocket` is optional, and without it the kernel's
  PostgreSQL multiplexer connects over TCP to the host and port of `db.url` with TLS and full
  verification (`sslmode=verify-full`, `sslrootcert`). Any other `sslmode` or an unreadable
  `sslrootcert` refuses isolated starts with an actionable error; plain TCP is only for a loopback
  host under `net.allowInsecureLoopback`. Cancel requests go over TLS too, with 3 s to be confirmed
  over TCP; a backend destroyed for an unconfirmed cancel counts in
  `capybara.isolation.pg_cancel_unconfirmed`. A certificate that fails verification after
  `sslrootcert` changed re-reads the file once and retries once (a CA rotation). `startTestPostgres` and
  `startPostgresContainer` take a `tls` option (`ssl=on` with a test certificate).
- Updated dependencies [28c1564]
- Updated dependencies [066eac3]
- Updated dependencies [3d1b1d5]
- Updated dependencies [23e24e9]
- Updated dependencies [a03d862]
  - @capybara-hq/kernel@0.1.0-rc.172

## 0.1.0-rc.199

### Patch Changes

- 7aee28a: Tell the model what a background command's merge kept (device model #1556).
  
  - SDK: an exited background status (`SandboxExecutionStatus`) and an already-exited stop (`SandboxStopResult`) and a `stopped` one (a killed command's writes are merged too) may carry the merge report an exec result carries (`ExecWriteMerge`: `dropped` / `droppedCount` / `conflicts` / `conflictCount` / `mergeError`). The device protocol's `backgroundStatus` and `backgroundStop` answers accept these fields and validate them as the exec result does, now through the exported `parseExecWriteMerge` (bad paths dropped, counts kept, `mergeError` clipped to `EXEC_MERGE_ERROR_MAX`, counts clipped to `EXEC_MERGE_COUNT_MAX`). Same protocol major (7); a relay must parse with this SDK version or newer, since older parsers refuse the new fields.
  - Device: a background command's status and its already-exited or stopped stop report its overlay merge (Linux: protected paths not kept, paths not merged, a failed merge) instead of keeping it only on the machine.
  - Kernel: the merge report is logged with the task's finish (`background_task_finished.merge`); the completion notice ends with the same notes a `Bash` result ends with, and `TaskOutput` and `TaskStop` show them for an ended task (under a "recorded when the task finished" line when the notice carries them). Merge notes, for `Bash` too, quote each path and the merge error as a JSON string, and a rest over 100000 reads "more than 100000". Rendered from the log: no `DriftReason`.
- bdaeae9: Isolated codec result sinks share one 256 MiB budget per replica (core#1862 review L1). Past it,
  `codec.write` answers `overloaded` (logged once per sink with the plugin and org) and an isolated
  web fetch fails as `unavailable`, so concurrent fetches, or a provider filling every sink on
  purpose, cannot hold more memory than the budget.
- Updated dependencies [7aee28a]
- Updated dependencies [bdaeae9]
- Updated dependencies [6c3761d]
  - @capybara-hq/kernel@0.1.0-rc.171

## 0.1.0-rc.198

### Patch Changes

- 8299b71: Truthful device write results and clearer consent text (device model acceptance #1556).
  
  - Kernel: a `Bash` result on a device that merges a command's writes from an overlay ends with notes for the paths the computer did not keep (protected paths such as a new `.git`), the ones it did not merge because they changed there meanwhile, and a merge that failed closed; long lists are clipped with "… and N more" and keep their counts. The notes are part of the logged tool result (no `DriftReason`).
  - SDK: `outsideSandboxConsentMessage` and `outsideSandboxConsentOf` give a device's outside-sandbox consent refusal a machine-readable head (`consent_needed[timeout prompt=0a1b2c3d]: …`) on an ordinary scope denial; `OutsideSandboxConsentReason` and `OutsideSandboxConsentRefusal` name its parts.
  - Device: an outside-sandbox consent refusal now crosses the wire as a scope denial (`denied`) with that head, instead of a generic error. Kernel: the model gets a text per reason (never, not now, no answer with or without a queued prompt id, dialog budget spent, consent file unreadable, allowed after the deadline) saying what happened, what the owner can do on the computer and not to retry in a loop; host service consent refusals say the same per reason.
  - Device: the `outside-sandbox on` text reads in plain English (and its Chinese text matches).
  - `capybara-device logout` gives its credential up at the deployment (`POST /api/v1/device/logout`): the machine is revoked and the device is shown as logged out (已登出), not offline, until a machine signed in to the same device connects; its owner can delete it. An unreachable deployment is said, with how to remove the device there. Migration 0262 adds `devices.logged_out_at`.
  - Kernel: a machine whose hello names another program run than its last one (the program ended, and stopped its host services) has the device's host service placements no stop is owed for forgotten, so the kernel no longer takes a service of the old run for running; the next ensure starts it again. Migration 0263 adds `device_machines.program_run_id`. Device: while the start-up sweep of a previous run's host services cannot read the process table, host services stay off (each launch tries the sweep again first).
- 80fe32c: An OpenAPI connection with credentials must set its API base URL (`baseUrl`): since connector
  credentials became kernel references, the credential is sent only to the `baseUrl` origin, never to
  the document URL or the document's `servers`. An existing OpenAPI connection with credentials and no
  `baseUrl` now fails with an error asking to set `baseUrl`; set it in the connection's endpoint. MCP
  connections are unaffected (their `url` is the credential origin).
- fff72ad: Update the official marketplace and bootstrap pins to the connector credential references release
  (connector-mcp and connector-openapi 0.1.0-rc.18 in bootstrap; browser 0.1.0-rc.30 through the
  marketplace commit). Regenerate the Compose bootstrap review preseeds.
- 464ff45: Update the official marketplace and bootstrap pins to the release that moves the official plugins
  to `ctx.http.registerRouter` and declares embed route `surfaces` (file-preview 0.1.0-rc.9 in
  bootstrap; browser 0.1.0-rc.31, example-board and example-counter through the marketplace commit).
  Regenerate the Compose bootstrap review preseeds.
- f98ac76: The `web-fetch@1` codec for isolated providers (plan task 3.2e). The point stays unmarked until
  3.3a; tests reach it through the isolation test seam's new `webFetchFixture` flag.
  
  - A codec method may declare `lease: true`: its call takes a stream slot and runs past the 60 s
    unary ceiling under an RPC lease the kernel renews: the lane start budget first, then the method
    limit from the ready lane, always capped by the caller's deadline. A unary method above 60 s is
    refused at registration.
  - A codec invocation may carry a bounded result sink (`codec.write`, chunks of at most 64 KiB, an
    absolute cap of 8 MiB). `web-fetch.fetch` sends the page's markdown through it, at most
    `min(web.fetch.maxPageChars, 2,097,152)` characters; the kernel checks it is valid UTF-8 of the
    length the reply states.
  - One `web-fetch.fetch` may make at most 10 `net.fetch` requests, redirect hops included. The
    eleventh is refused and logged with the plugin, org and hop count (never the URL), and the call
    fails with an actionable tool error.
  - `@capybara-hq/testing`: the `isolation-web-fetch` fixture, and the `webFetchFixture` admission
    flag.
- Updated dependencies [fff72ad]
- Updated dependencies [8299b71]
- Updated dependencies [80fe32c]
- Updated dependencies [80fe32c]
- Updated dependencies [b9312bd]
- Updated dependencies [f98ac76]
  - @capybara-hq/kernel@0.1.0-rc.170

## 0.1.0-rc.197

### Patch Changes

- a0de8b0: Declared HTTP routes (plan task 3.2a). `ctx.http.registerRouter({ "METHOD path": handler })`
  replaces `ctx.http.route`: the kernel builds its route table from the reviewed `permissions.http`
  declarations and binds handlers to them. A route may now declare `schema` (`params`, `query`,
  `body`, validated by the kernel before the handler), `body` (`json` or `raw`), extra request
  `headers`, lower-only `limits` and `response` (`unary` or `stream`); handlers get the validated
  input as a third argument. Path patterns are checked (escapes, mixed or misplaced parameters and
  wildcards, ambiguous patterns, privileged headers are refused).
  
  Behaviour changes callers can see:
  
  - A request handler receives only the default request headers (`accept`, `accept-language`,
    `content-type`, `content-length`, `user-agent`, `if-none-match`, `if-modified-since`) and the
    route's declared ones: no cookie, `authorization` (kernel, embed or other token) or forwarding
    header reaches it any more.
  - Response headers pass through an allowlist: `Set-Cookie`, `Access-Control-*` (CORS),
    `Strict-Transport-Security`, `Clear-Site-Data` and other origin-wide or hop-by-hop headers are
    removed; a `Location` outside the plugin's own `/plugins/<name>/` prefix (or absolute) answers
    502 `extension.bad_response`. The kernel adds `Content-Security-Policy: frame-ancestors 'none'`
    and `X-Frame-Options: DENY` (`frame-ancestors 'self'` under `/ui/`) and
    `X-Content-Type-Options: nosniff`.
  - HTML responses (and responses without a `content-type`) outside `/ui/` get
    `sandbox allow-forms` in the kernel's CSP (never `allow-same-origin`); `/ui/` pages keep the
    `/plugin-ui` proxy's embed sandbox.
    A relative `Location` is resolved against the request path and must stay in the plugin.
  - `req.url` has the fixed origin `https://extension.invalid`, never the client's `Host`.
  - A route declared but not bound by the extension answers 501 `extension.route_unbound`.
  - A request path with an encoded `/`, `\` or `.` answers 400 `validation_failed`.
  - A unary response is limited to 16 MiB (or the route's lower `limits.responseBytes`); routes that
    stream (SSE) must declare `response: "stream"`.
- 18b8959: Declared route rate limits, stream deadlines and WebSocket routes (plan task 3.2b, part 1).
  
  - A route may declare `response: "websocket"` (GET only) and bind `{ websocket: handler }` with
    `ctx.http.registerRouter`; the handler gets a kernel-owned `RouteSocket` (`send`, `close`,
    `onMessage`, `onClose`, `signal`). The kernel enforces `limits.messageBytes` (close 1009) and
    `limits.messagesPerSecond` (1008) both ways, pings the client, and closes with 1001 at the
    socket's longest life or shutdown and 1008 when its route is no longer served.
  - New lower-only `limits`: `perMinute`, `concurrent`, `streamSeconds`, `messageBytes`,
    `messagesPerSecond`, capped by the platform's new hot `extensionHost.routes` ceilings (a
    higher declared value is logged at load and the ceiling applies).
  
  Behaviour changes callers can see:
  
  - Every extension route request is rate limited per route and caller (the account, else the
    client IP the kernel's `http.trustProxy` resolves): GETs and authenticated routes included,
    300 / 600 a minute by default, 429 `rate_limited` with `retry-after`. The old per-extension
    limit on public writes is gone.
  - Open streams and sockets are limited per route and caller on each replica (4 public, 16 with an
    account), and a stream ends at its longest life (15 minutes public, 1 hour with an account) or
    an embed token's expiry.
  - An isolated route reached without an account answers 503 while the rate limit storage is down.
  - The WebSocket upgrade listener is shared by extension routes and the gateway's device routes; a
    device frame over `devices.dialIn.maxFrameBytes` still closes with 1009.
- 86273a3: Surface-scoped embed tickets with no kernel API authority (plan task 3.2c).
  
  Breaking changes:
  
  - An `access: "embed"` route must declare `surfaces`: the ids of the manifest's `kind: "embed"`
    contributions whose pages call it (1 to 16; another plugin's id, a view or an id that does not
    exist is refused at review and at load). A plugin built for an earlier SDK, whose embed routes
    lack `surfaces`, no longer loads: republish it with them. A ticket now works only on the routes
    of the surface it was minted for; another route answers 401 `auth.required`.
  - Embed tokens are now tickets: `cap_emb_` + claims (`v: 1`) + MAC, under a new key derivation
    (`capybara-embed-ticket/1`). Every token issued before the upgrade stops working at once; embed
    pages get a new one at their next renewal (within 300 s).
  - The kernel API, the git gateway and the device routes refuse a ticket by its type, valid or
    not, before any lookup: 401 `auth.embed_ticket`. The `/plugin-ui` proxy forwards only
    `Bearer cap_emb_…`.
  
  - Upgrade the web app and the kernel together (the official images ship them together): an older
    web proxy does not forward tickets, and a newer one does not forward old tokens. An open embed
    page holding an old token asks for a new ticket on its first 401 (the bridge's new child message
    `token-expired`, below) instead of waiting for its scheduled renewal.
  
  Also: the embed bridge gains the child message `token-expired` (`EMBED_EXPIRED_MIN_MS`): the host
  mints a new ticket at once and sends it as `token`, and the page retries its request once.
  `ctx.ui.verifyEmbedToken(token, { surfaces })` applies the same surface check for a ticket an
  extension verifies itself. The permission review shows each route's access, surfaces, response
  mode, extra request headers and limits beside it; these facts are bound to the revision and
  enforced by the kernel but, unlike a route's access, need no approval of their own.
- fd9029b: The extension Engine guard sizes itself from its node: a sandbox memory budget (50% of the
  Engine's memory by default), `maxSandboxes` from that budget, and concurrent launches from the CPU
  count, each overridable in the guard's environment (`EXTENSION_ENGINE_SANDBOX_BUDGET` and others;
  see "Engine guard capacity" in `docs/deploy/README.md`). Sandboxes get the resources of their lane
  class (`stream` 384 MiB / 1 CPU; `standard` and `control` unchanged), each live kernel process is
  guaranteed a share of the node, and a launch that finds no free slot waits up to 5 s, demand before
  prewarm, instead of being refused, so two replicas warming up together no longer fail cold calls.
  Capacity refusals name their `kind` (`launches`, `sandboxes`, `budget`; `vaults` is now
  `sandboxes`). Kernels report the node's sandbox memory (`capybara_isolation_node_sandbox_bytes`)
  and skip scale-up lane starts while the node has no room.
- bdcd8b2: Isolated extensions reach PostgreSQL through a multiplexer instead of per-lane gates. Each replica
  keeps one transaction pool per isolated extension login (`extensionHost.capacity.backendsPerLogin`:
  dev 2, standard 4, large 8; idle backends close after `backendIdleMs`), so the login's sessions no
  longer grow with the number of lanes and orgs. A child connection authenticates with a single-use
  lease token for one invocation and serves only that invocation. Before each transaction the kernel
  runs `DISCARD ALL` and sets the org scope and the plugin's search path. Transaction pooling refuses,
  with an SQLSTATE and a hint, what would outlive a transaction: named prepared statements and portals,
  the function call protocol, `COPY`, `LISTEN`, session `SET` / `RESET`, `DISCARD`, SQL `PREPARE`,
  `LOAD`, cursors `WITH HOLD` and session advisory locks; use `SET LOCAL`, `ctx.lock` or
  `pg_advisory_xact_lock`. The kernel cancels transactions past the login's statement or
  idle-in-transaction timeout, and closes a connection that holds too much unfinished input (a batch
  past 1024 messages or 16 MiB before Sync, or not completed in time). Borrows queue per org in turn,
  at most 32 per org and 128 per pool, then are refused with `53300`; client input held in the kernel
  is bounded per lane (64 MiB) and per multiplexer (256 MiB), and a message must arrive whole within
  30 s. Size each login's
  `db.extensionConnectionLimit` to `replicas × backendsPerLogin + db.extensionPoolMax + 3`
  (docs/deploy/README.md); a draining revision shares that budget with its successor.
- c5c4f1f: Isolated extension routes serve large bodies, streams and WebSockets (plan task 3.2b, part 2;
  reachable only through the isolation test seam until HTTP is marked isolatable). A request body
  over 128 KiB is pulled by the sandboxed child in chunks, a large or streamed response is written
  by it with credit (each chunk waits for the kernel's consumer), and a `websocket` route drives the
  kernel's socket. Stream and socket invocations are leased past the 60 s unary call ceiling, up to
  the route's longest life, and count in the lane's stream slots.
- 6cd156a: A host service refused with a queued question now tells the model that the computer's owner can
  answer it with `capybara-device prompts allow <id>`, on the computer or over ssh.
- 88e8140: Update the official marketplace and bootstrap pins to the device model simplification release
  (device-local 0.1.0-rc.27 and device-docker 0.1.0-rc.41 in bootstrap; local-agents 0.1.0-rc.6 and
  device-e2b 0.1.0-rc.41 through the marketplace commit). Regenerate the Compose bootstrap review
  preseeds.
- b776b34: Web: the tool row of a command ask (a directory or host crossing, an escalation, a review rule)
  says what it asks in the page language, built from the ask's facts, instead of the kernel's
  English review reason.
- Updated dependencies [dabc30e]
- Updated dependencies [55ce04c]
- Updated dependencies [a0de8b0]
- Updated dependencies [18b8959]
- Updated dependencies [9276f57]
- Updated dependencies [86273a3]
- Updated dependencies [fd9029b]
- Updated dependencies [24e0843]
- Updated dependencies [b6800e1]
- Updated dependencies [55ce04c]
- Updated dependencies [3a7f9ae]
- Updated dependencies [bdcd8b2]
- Updated dependencies [c5c4f1f]
- Updated dependencies [22b49cf]
- Updated dependencies [ac91b53]
- Updated dependencies [5067c11]
  - @capybara-hq/kernel@0.1.0-rc.169

## 0.1.0-rc.196

### Patch Changes

- 50e2464: Devices with an owner follow the owner rules (device model simplification, phase 1). Every operation on a device whose provider serves dial-in carries the rules of one rule function: the working root and the device workspace, the conversation's approved directories and the device's remembered private hosts, with the internet open. Platform, org and device ceilings (network, project reach, outside-sandbox switches, the kill switch) no longer apply to such a device, never revoke its work and never reset a Full access consent given on it; a network PATCH on it is refused with `device.network_not_allowed`. A command stopped at a private address asks the device's owner instead of a public-host ask: Allow remembers the host on the device (table `device_private_hosts`, audited; its revoke kills the device's running commands and stays owed until the device acknowledges the kill; revoked rows are purged 30 days later), while Approve for me and Full access decide the ask automatically as a run grant. A write outside the write roots proposes the nearest git root (else the directory) for the conversation tree for 24 hours (table `conversation_device_directories`); the home itself, system directories, secrets and protected paths are never proposed, approved or bound as a project. At 256 remembered private hosts or 64 write roots the ask is refused with what to do instead. New routes `GET /devices/:id/private-hosts` and `DELETE /devices/:id/private-hosts/:hostId` with their Platform operations, the error code `device.private_host_not_found`, and the `device_rules_changed` DriftReason for the rules the model sees.
- 50e2464: Web: the device page of a device with an owner shows its Approvals (remembered private addresses, revocable) and the keep-awake setting; conversations show a card for a directory approval (for this conversation, 24 hours) and for a private-address ask.
- 3d03cc0: Switching a device provider off (in an org, on the deployment, by uninstall or rollback, or when its
  revision grant stops serving) owes, in the same transaction, the stop of every host service on its
  devices, and every gateway replica closes the machines of those devices with 4004
  (`DEVICE_CLOSE_PROVIDER_OFF`): the program must stop every host service on it and keep
  reconnecting with backoff (not exit), so it can confirm the owed stops later. A machine that connects while its provider is off is closed with 4004 instead of
  answered 403; the connection's own checks (an event, the periodic credential check) close a machine
  whose switch-off notice was lost. Once the provider is on again, the machine's next connect gets
  the owed stops.
- cc024ad: The host gate follows the machine's consent (device model simplification, phase 1). The kernel
  records the consent a machine reports in its hello and in `consent` events (a higher revision, or
  any revision of a new consent file, audited `device.consent_reported`), refuses host services at
  once when the owner set them to never, and maps the machine's consent refusals to fixed texts. Platform and org ceilings, project reach and
  outside-sandbox settings no longer close the gate or stop host services. A host service's stop is
  now also owed when the machine's consent withdraws it and when the extension's revision grant stops
  covering it (revoked whole, its `permissions.deviceaccess.host:*` key revoked, or any other change
  out of a live grant, or a promotion to a revision whose grant drops it), only for a revision the
  plugin may be running. A delivered external conversation call (`start`, `send`, `answer`,
  `deleted`) gets at least 130 s (`EXTERNAL_CALL_TIMEOUT_MS`), and the stall sweep waits 5 minutes.
  `@capybara-hq/testing`: `setFakeHostRefusal` sets the reason a fake machine refuses a host start
  with; the fake conversation target's `setFakeTargetHold` holds a call.
- ee33362: The permission catalog marks `context@1` isolatable (catalog 10): a context provider runs on the
  isolated tier with no full-access grant. A context provider approved before keeps serving, now
  isolated, and its server full access is retired once every live replica runs catalog 10. The
  testing package adds the `isolation-context` fixture for the isolated plugin harness.
- 0c381da: An isolated `counter@1` provider now serves the admin overview's usage counters: the isolated codec
  bridges `readUsageCounters` (org lane, the overview's per-source deadline, at most 128
  observations) and `configured` (a probe that sees secret fields only as presence flags), beside
  `report`. A custom method on an isolated counter is refused at registration with the closed code
  `contract_refused`. A source whose reply is invalid or whose call fails is left out of the overview
  and logged (the error's class and code only), never failing the report.
- 0c381da: Permission catalog 11 marks `counter@1` isolatable: a usage counter runs on the isolated tier with
  no full-access grant. A counter approved before keeps serving, now isolated, and its server full
  access is retired once every live replica runs catalog 11. **A counter provider that offers a
  custom method (any function other than `readUsageCounters`, `report` and `configured` on the
  provider object, its prototype chain included) fails to load with `contract_refused` on a host with
  isolation, and once catalog 11's retirement has run it cannot go back in process**: publish a
  revision that offers only the SDK methods. The bootstrap review hashes are regenerated for
  catalog 11. The testing package adds the `isolation-counter` fixture.
- ee33362: The permission catalog marks `directory@1` isolatable (catalog 10): a directory provider runs on
  the isolated tier with no full-access grant, its vendor credentials placed by the kernel's
  credential broker. A directory provider approved before keeps serving, now isolated, and the forcing
  key it alone carried is retired once every live replica runs catalog 10. The testing package adds the
  `isolation-directory` fixture.
- ee33362: The permission catalog marks `file-preview@1` isolatable (catalog 10): a file previewer runs on the
  isolated tier with no full-access grant, reading the file only through the kernel's read grant. A
  previewer approved before keeps serving, now isolated, and the forcing key it alone carried is
  retired once every live replica runs catalog 10. The testing package adds the
  `isolation-file-preview` fixture.
- 0c381da: Permission catalog 11 also marks `identity-source@1` isolatable: a sign-in provider runs on the
  isolated tier through the kernel's identity broker, with no full-access grant. A sign-in provider
  approved before, including an extra-manifest pin admitted in process under its full-access grant,
  keeps serving: its provider forcing key, and with it the server full access, is retired once every
  live replica runs catalog 11, and the pin then runs isolated. An identity source outside the
  isolated sign-in slice (a reviewed identity policy, network access and setup checks only) that
  nothing else forces into the server realm (for example one that also declares kv, storage or ui, or
  has no identity policy) gets the kernel's forcing key `execution.identity.unsupported` and stays in
  process under a server full-access grant. **Such a revision approved before catalog 11 goes back to
  review after the upgrade, and so does one on a host that turns isolation on later (as for host
  services): a super admin approves the new key.** A channel that also signs people in
  and syncs the directory (Lark, Slack) is unaffected: its channel key already forces the server, its
  existing grant still covers it, and the retirement removes only the identity and directory keys. In
  process nothing changes. The
  isolated test harness no longer needs `identitySourceFixture` (still accepted, it changes nothing).
- ee33362: When the permission catalog marks an extension point isolatable, the kernel now retires that
  point's forcing keys (the provider's `execution.provider.unsupported:<point>`, a consumer's
  declaration key) from live revision grants, with the server full access whose last forcing key
  they were, audited as `extension.full_access_retired`. It waits until every live replica reports a
  catalog version at least the one that marked the point (`ISOLATED_SINCE` in the SDK; each replica
  reports its version in `extension_replica_isolation.catalog_version`): a live replica without a
  reported version, or a failed read, retires nothing, so a rolling upgrade never sends a revision
  back to review on a replica still on an older catalog. A version counts only when the replica's
  last row write reported it (`catalog_reported_at` equal to the heartbeat), so an older image that
  reuses a replica id does not inherit the newer version. A limit of that window: an older replica whose heartbeat has lapsed
  for longer (stalled, not stopped) counts as gone, and the keys may retire before it is replaced.
- ee33362: Permission catalog 10 marks `push-provider@1` isolatable: a push provider runs on the isolated tier
  with no full-access grant, its sends going through the kernel's push broker. A push provider
  approved before keeps serving, now isolated, and its server full access is retired once every live
  replica runs catalog 10. The bootstrap review hashes are regenerated for catalog 10. The isolated
  test harness no longer needs `pushProviderFixture` (still accepted, it changes nothing).
- ee33362: The permission catalog marks `web-search@1` isolatable (catalog 10): a web search provider runs on
  the isolated tier with no full-access grant, its credentials placed by the kernel's credential
  broker. A search provider approved before keeps serving, now isolated, and the forcing key it alone
  carried is retired once every live replica runs catalog 10. A provider that also offers
  `web-fetch@1` keeps that point's full access. The testing package adds the `isolation-web-search`
  fixture.
- a99eb13: `PATCH /devices/:id` takes `keepAwake` (`off`, `while-busy`, `connected`) for a device with an owner: stored in `devices.keep_awake` (migration 0259), shown as `DeviceView.keepAwake` and sent to the connected machine as a `settings` request after each hello and on change. A device without an owner refuses it with `device.setting_not_allowed`.
- Updated dependencies [50e2464]
- Updated dependencies [3d03cc0]
- Updated dependencies [cc024ad]
- Updated dependencies [e24380c]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [91106f4]
- Updated dependencies [ee33362]
- Updated dependencies [ee132bd]
- Updated dependencies [a99eb13]
  - @capybara-hq/kernel@0.1.0-rc.168

## 0.1.0-rc.195

### Patch Changes

- Updated dependencies [d54449e]
  - @capybara-hq/kernel@0.1.0-rc.167

## 0.1.0-rc.194

### Patch Changes

- fb2fc49: `marketplaces.allowInsecureLoopback` and `tools.oauthAllowInsecureLoopback` are refused in the
  official images and with NODE_ENV=production, like `net.allowInsecureLoopback`. The private
  endpoint diagnosis counts `net.allowInsecureLoopback` only for an extension known to run
  in-process, so it never reports ok what an isolated extension is refused.
- 0c96950: `net.allowInsecureLoopback` is refused (the configuration does not load) in the official images and
  with NODE_ENV=production, like `extensionPermissions.autoApprove`: it is for local development and
  tests only. Wherever it loads it never applies to an isolated extension: an isolated extension's
  `ctx.net` and push egress never reach loopback addresses over plain http.
- Updated dependencies [a6be841]
- Updated dependencies [fb2fc49]
- Updated dependencies [0c96950]
- Updated dependencies [d91493f]
- Updated dependencies [d91493f]
  - @capybara-hq/kernel@0.1.0-rc.166

## 0.1.0-rc.193

### Patch Changes

- a851596: The admin extension isolation view reports a config-declared isolated archive as isolated, from the serving instance itself, instead of in_process (only installs recorded an execution tier).
- 1cc7765: New config `http.host` (platform-only, default `0.0.0.0`): the address the kernel's HTTP server listens on; a gateway's default internal address uses it when it names one address. Kernels started by `@capybara-hq/testing` (`startTestKernel` / `testKernelConfig`, the dual-replica and isolation-load replicas) listen on 127.0.0.1 unless a test sets `http.host`.
- cd67264: An in-process push provider with reviewed push endpoints no longer receives their credentials in
  any config the kernel hands it: `ctx.config`, setup checks, org and platform effective configs
  (tools, hooks, views, actions, routes, providers, previewers, directory sync) and lifecycle hooks
  omit the secret fields the endpoints take credentials from. Requires push plugins that no longer
  read raw credentials: push-apns 0.1.0-rc.7, push-fcm 0.1.0-rc.7, push-jpush 0.1.0-rc.6 or later;
  an older trusted release cannot read its credential when it runs in-process.
- 04e46f0: Update the official marketplace pin to the plugins release with Sign in with Google 0.1.0-rc.9,
  whose isolated setup checks use the kernel's identity policy probe. Refresh the Compose sandbox
  build contexts and the bootstrap review preseed's manifest hash; no bootstrap plugin version moves.
- Updated dependencies [a851596]
- Updated dependencies [1cc7765]
- Updated dependencies [73ec04a]
- Updated dependencies [6a12d64]
- Updated dependencies [cd67264]
- Updated dependencies [3891f61]
  - @capybara-hq/kernel@0.1.0-rc.165

## 0.1.0-rc.192

### Patch Changes

- 08b960d: Revoking `push-provider@1` now also refuses an in-process revision's brokered callbacks (`brokered.apps`, `template`, `classify`), including when `brokered` is a class instance.
- 89ab23d: An in-process push provider with a brokered implementation and reviewed push endpoints delivers
  through the kernel's push broker, as an isolated one does: the plugin builds the template and
  classifies the response, and the device token and credential stay with the kernel.
- 37e049f: Update the official marketplace and bootstrap pins to the brokered-only push providers (push-apns,
  push-fcm and push-jpush deliver through the kernel's push broker and no longer read their
  credentials) and device-docker / device-e2b 0.1.0-rc.40. Regenerate the Compose bootstrap review
  preseeds for both isolation profiles.
- Updated dependencies [2996a5c]
- Updated dependencies [08b960d]
- Updated dependencies [3803ea3]
- Updated dependencies [2075648]
- Updated dependencies [89ab23d]
- Updated dependencies [b823e05]
- Updated dependencies [26ffdc0]
- Updated dependencies [fcc2d55]
  - @capybara-hq/kernel@0.1.0-rc.164

## 0.1.0-rc.191

### Patch Changes

- ecbbf06: A channel's streaming draft and progress card count the edit interval from the completion of the
  previous send or edit, so the platform receives consecutive edits at least the interval apart.
- 02bc078: Update the official marketplace and bootstrap pins to the plugin releases for phase 2 of the
  extension permission model: browser client realms, reviewed member fields and personal
  credential use, brokered directory, web search and push credentials, and reviewed identity
  policies for Google and Slack. Regenerate the Compose bootstrap review preseeds for both
  isolation profiles.
- fc338f1: The permission review shows an identity policy's `emailVerifiedRequireAny` rule under its identity
  exchange entry: each condition (an identity field with a value, or the email's domains), so the
  super admin sees the email authority rule they approve.
- 9dcdf1f: A plugin tool allowed without asking no longer fails as "no longer available" when an unrelated
  grant change lands during the call: the lease confirms again before dispatch, and a refusal says
  whether the permission was revoked, could not be confirmed, or the tool was updated.
- Updated dependencies [ecbbf06]
- Updated dependencies [882f768]
- Updated dependencies [2af6166]
- Updated dependencies [c7d4d13]
- Updated dependencies [fc338f1]
- Updated dependencies [9dcdf1f]
  - @capybara-hq/kernel@0.1.0-rc.163

## 0.1.0-rc.190

### Patch Changes

- 8356979: A connector disabled during a tool call is a tool error even when the connector wraps the
  refresh failure or an isolated connector's RPC drops the error's class.
- e3ba62c: An identity policy can narrow `emailVerified` with `mapping.emailVerifiedRequireAny`: conditions on
  a present claim (`claimPresent`) or the email's exact domain (`emailDomain`). The kernel reports a
  verified email for an isolated identity source only when the provider's `emailVerified` claim is
  `true` and one condition holds, so Google can keep `hd` or `gmail.com` as the authority. The rule
  is part of the reviewed exchange key; a policy without it keeps its key and behavior.
  
  The isolated identity broker now reads public list fields, and so an allowed-tenant list, of up to
  64 entries (was 48), so a Google source configured with its maximum of 50 hosted domains signs in.
- 6db68f8: Place isolated calls using per-principal lane reservations and recent CPU pressure. During a staged
  reload, revoke only the affected organization's lanes and keep other authorized organizations serving.
- 2fc094d: Reuse checked connections for the kernel's own catalog, marketplace, npm, provenance, Git
  source, bootstrap and CLI requests, each owned by its service or operation and closed with it.
  A connector disabled during a tool call's credential read is now a tool error, not a failed run.
- 5da1262: A push delivery answered 401 or 403, or classified as an auth failure, drops the derived provider
  token it used, so the next delivery signs or exchanges a new one.
- Updated dependencies [8356979]
- Updated dependencies [e3ba62c]
- Updated dependencies [6db68f8]
- Updated dependencies [2fc094d]
- Updated dependencies [4521fbc]
- Updated dependencies [8e1a71c]
- Updated dependencies [5da1262]
  - @capybara-hq/kernel@0.1.0-rc.162

## 0.1.0-rc.189

### Patch Changes

- 8bf9c23: A `ctx.net` request made after a revocation unloaded the extension instance now gets the
  revocation's `NetDeniedError` (or "ctx is closed") instead of a bare AbortError.
- Updated dependencies [8bf9c23]
  - @capybara-hq/kernel@0.1.0-rc.161

## 0.1.0-rc.188

### Patch Changes

- b898a59: Reuse checked connections for serving Git and OAuth requests. Keep connector and credential
  ownership separate, and retire the affected connections when access is withdrawn.
- 1a3a9f9: Reuse checked connections for serving extension network calls while preserving per-request egress
  checks, tenant isolation, and revocation.
- 81c0445: The workspace sidebar's Customize entry opens the first page of its menu for the viewer's role: Marketplace for org admins, Plugins for members, Connectors for guests.
- 67799a4: Add reviewed push delivery endpoints, kernel-held device token and credential placement, and
  pinned reusable egress for the isolated push broker. Use the declared operation to identify
  directory and web-search credential exchange permissions.
- Updated dependencies [a3d3271]
- Updated dependencies [b898a59]
- Updated dependencies [1a3a9f9]
- Updated dependencies [237d30a]
- Updated dependencies [d8f2200]
- Updated dependencies [31192e0]
- Updated dependencies [67799a4]
- Updated dependencies [b7dcdce]
  - @capybara-hq/kernel@0.1.0-rc.160

## 0.1.0-rc.187

### Patch Changes

- 21574c4: Add reviewed, invocation-scoped placement of configuration credentials for isolated directory and
  web search providers, including credential exchange. The kernel retains credentials and derived
  tokens and revokes their use through the grant epoch.
- 328f6ec: Let the sidebar navigation scroll on short windows, so the admin console's last items and the account row stay reachable.
- Updated dependencies [e00581b]
- Updated dependencies [0f826de]
- Updated dependencies [d67284f]
- Updated dependencies [9175109]
- Updated dependencies [78b2c0f]
- Updated dependencies [ecd02de]
- Updated dependencies [a312fd7]
- Updated dependencies [2fd034f]
- Updated dependencies [21574c4]
- Updated dependencies [621b494]
- Updated dependencies [3dc35f0]
  - @capybara-hq/kernel@0.1.0-rc.159

## 0.1.0-rc.186

### Patch Changes

- 7f8bbed: Retire the capability page prototypes and update documentation and model setup links to the current navigation.
- 5cf4de3: Activate capability and marketplace navigation, preserve old links, and keep model setup and extension filtering available in the new surfaces.
- c9b9cc6: Add organization capability pages, scoped extension inventory, an imported-package marketplace, and directory sync in Members. Expose saved trigger-source preferences and platform pauses to organization administrators.
- a5fa5ac: Add the opt-in counter usage reporting contract and an organization-scoped report for super admins. Extension counters are reported separately from platform billing totals.
  
  Add fixtures for counter reporting and trusted placement. Plugin checks now recognize that reporting receives the organization’s effective configuration.
- Updated dependencies [7f8bbed]
- Updated dependencies [df0c3e6]
- Updated dependencies [067c0e1]
- Updated dependencies [aee736c]
- Updated dependencies [7fa911a]
- Updated dependencies [c3eb2bb]
- Updated dependencies [c9b9cc6]
- Updated dependencies [a0a0f91]
- Updated dependencies [92c2cb0]
- Updated dependencies [a5fa5ac]
  - @capybara-hq/kernel@0.1.0-rc.158

## 0.1.0-rc.185

### Patch Changes

- c346b85: Add platform marketplace, extension inventory, capability settings, push, and storage pages.
- 4a4041a: Avoid redundant availability reads in trigger dispatch and unnecessary conversation locks for paused context providers. Explain who can help when a capability is unavailable.
- 400109d: Define the shared routes, role gates, and provider query contracts for capability management pages.
- c2cc006: Clarify that the storage overview reports local provider registration and batch the platform policy read for push provider discovery.
- eff5d9e: Apply provider availability at context injection, new local conversation binding, and trigger source selection and dispatch.
- 16acec5: Enforce platform provider availability for model calls, model selection, and file previews.
- 731f6af: Store independent platform and organization capability provider policies and notify live views after committed changes.
- 8e86edf: Pause channel provisioning and dispatch independently of other extension capabilities, and preserve sign-in choices while their identity source is unavailable.
  
  Include the platform capability policy and push and storage controls in the kernel release.
- 1ac6b99: Honor platform capability pauses for new device provisioning and directory sync while retaining existing device bindings, directory members, and sync status.
- 7889a1b: Apply the platform push-provider pause to advertising, new registrations, and delivery, and expose the active object store's availability to super admins.
- d21ee90: Add a platform Usage page with the seven-day run and model report, its reporting window, and when the source data was aggregated.
- 956408d: Ship the official plugin revisions with reviewed silent tool permissions and refresh the
  bootstrap approvals. Update the Ark pin to the revision that declares its control-plane alias.
- faa5246: Enforce platform web provider availability and resolve web tools through organization and platform defaults.
- Updated dependencies [6f07b33]
- Updated dependencies [c2cc006]
- Updated dependencies [8e86edf]
- Updated dependencies [1ac6b99]
- Updated dependencies [777bab6]
  - @capybara-hq/kernel@0.1.0-rc.157

## 0.1.0-rc.184

### Patch Changes

- 7bd5c30: Name the sandbox isolation check that failed and report only allowlisted sandbox-local values.
  Use fixed RPC failure categories for worker initialization and setup. Worker stderr stays private.
- 2441f27: Show silent tool declarations and grant status in permission reviews. Treat silent invocation grants
  as individually revocable capabilities and check plugin tool defaults against the static manifest.
- Updated dependencies [7881bdf]
- Updated dependencies [7f4b2a5]
- Updated dependencies [d5ec9d5]
- Updated dependencies [78e690f]
- Updated dependencies [b79665a]
- Updated dependencies [7bd5c30]
- Updated dependencies [ae5580a]
- Updated dependencies [a7bec5b]
- Updated dependencies [2441f27]
  - @capybara-hq/kernel@0.1.0-rc.156

## 0.1.0-rc.183

### Patch Changes

- Updated dependencies [0e52dd3]
- Updated dependencies [0e4e57d]
- Updated dependencies [4300dd1]
- Updated dependencies [ebbf689]
- Updated dependencies [94cb9fb]
- Updated dependencies [43fa060]
- Updated dependencies [21ca43e]
  - @capybara-hq/kernel@0.1.0-rc.155

## 0.1.0-rc.182

### Minor Changes

- 25c0a6b: Surface invalid kernel config values that fell back to their preset or default beyond the log warning: `capybara config check` loads the config read-only and exits 1 listing each path (or when the config is invalid), and the admin overview health section (`configFallbacks`) lists this replica's fallbacks.

### Patch Changes

- 0297077: Update the official marketplace and bootstrap pins to releases that read extension
  database and KV capabilities when they are used. Regenerate the Compose bootstrap
  review preseeds for both isolation profiles.
- Updated dependencies [25c0a6b]
- Updated dependencies [70efe6a]
- Updated dependencies [a9b8a54]
- Updated dependencies [7ab50c7]
  - @capybara-hq/kernel@0.1.0-rc.154

## 0.1.0-rc.181

### Minor Changes

- e41c533: Add `capybara doctor isolation` to run `docker/isolation-host/setup.sh precheck` on a host checkout and print the standalone host precheck command when invoked inside a container.
- 9ef99b2: Extension admission is enforced by revision grants (extension permission model plan task 1.5a,
  part 1). An extension loads only when its exact revision (version and package digest) has a live
  grant that covers it; the legacy permission snapshot no longer admits anything. A required
  bootstrap or config-declared revision without a serving grant stops the kernel from starting
  (`BootstrapStartGateError`, naming the revisions, the batch hash and the command to run), and so
  does a required plugin whose package cannot be read. An `auto` grant does not count in the official images or with `NODE_ENV=production`: it is shown as
  needing review, is no continuity source, and a person's review (or the operator CLI) retires it and
  records the next generation. `extensionPermissions.autoApprove` also grants a required install a
  super admin moved off its pin. A replica is bound to the grant of exactly the revision it serves
  (`extension_replica_status.serving_sha512`, migration 0244), so a replica still running an older
  package of the same version never borrows a newer one's grant. Isolated deployment config schemas
  accept the `purpose` annotation. `capybara extensions approve` requires `--review-hash`.
  
  Upgrading is a one-time stop-the-world step at this milestone: review and approve the bootstrap
  batch (`capybara bootstrap review`, then `capybara bootstrap approve --review-hash <hash>`) and
  re-approve any other installed extension in the admin console before serving.
  
  A grant revoked key by key keeps those revocations through a new review; a review that would
  reopen it with every key revoked is refused with the restore command, and a bootstrap entry in
  that state is named in the start gate's `--restore` list instead of reopening unaudited. The
  operator's `--restore` of a full-access key is copied into every affected org's audit log
  (`extension.permission_keys_restored`). On an isolation host (`docker/isolation-host`) init now
  has the isolation config, so it applies the isolation profile's bootstrap preseed and readies the
  granted extensions' database logins before the serving roles start.

### Patch Changes

- e1db28e: The bootstrap pins move to the official plugins that declare their `net.privateEndpoints` alias
  (plugins commit 10aec5c6b): object-store-s3 0.1.0-rc.16 (`object-store`), anthropic 0.1.0-rc.17,
  openai 0.1.0-rc.19, openai-compatible 0.1.0-rc.20, ark 0.1.0-rc.19, bailian 0.1.0-rc.20 and
  deepseek 0.1.0-rc.18 (`llm-gateway`), jina 0.1.0-rc.14 (`web-gateway`), and device-docker
  0.1.0-rc.39 (no change); the Compose sandbox build contexts follow the commit. The Compose
  quickstart's bootstrap review preseed is regenerated. On a deployment that already approved the
  earlier pins, the batch review changes: approve it with `capybara bootstrap review` and
  `capybara bootstrap approve --review-hash <hash>`.
- f25d118: Adding a token to the composer (a connector from the + menu) no longer logs React's "Cannot update a
  component (`Placeholder`) while rendering a different component (`TokenView`)" error.
- d104423: A detail page with three or more form sections shows them in two columns again (each section's
  title beside its card); fewer than three stack. The "stack at every count" change is reverted.
- de5c36c: Refuse direct npm/file/git and cross-marketplace imports onto marketplace-owned catalog items (`409 catalog.marketplace_item`), and enforce `installedExtensionTier` trust admission in `ExtensionAdminOps.install` (`409 extension.admission_refused`) before advancing `extension_installs`.
- ef39363: The web permission reviews show each private endpoint alias (#1536): the permission confirm page,
  the catalog import review and the update dialog show the origin the deployment configures for each
  declared alias, or say it is not configured for the plugin and name the config key. An alias that
  lists the plugin without its declaring it gets a warning: it is admitted in shadow mode only and
  the enforcing release refuses it. The plugin's Extension tab counts such aliases in its pending
  notice. The catalog import and update reviews carry `privateEndpoints` (deployment config, never
  in the review hash).
- 454429b: Update the official marketplace pin so Anthropic, Bailian, Collab, and Memory declare the
  shared capabilities they use. Refresh the bundled Anthropic and Bailian pins and regenerate
  the Compose bootstrap review hashes for both isolation profiles.
- 273ad10: A plugin's setup guide that names its capability (`setupGuides[].capability`) is no longer
  dropped by the kernel, and the rendered guide carries `capability` (the admin guides route and
  `extensions.platform-guides`). Kernel and Platform tool texts point at the extension's page. A
  detail page stacks its form sections at every count (each section's title above its card), so
  extension pages look the same whatever their number of sections.
- ace5c43: Members can open a plugin's page (`/plugins/<id>`) and its extension's page
  (`/plugins/extensions/<name>`) read-only: the states, the components, the capabilities and, for a
  channel, their own connections and the way to connect their own agent while the organization
  allows it; no switch, configuration or permissions, and no read of an org admin's route. Members
  read both pages on a phone too; they stay desktop-only for org admins. The org
  plugin page has the tabs 概览 · 组件 · 权限 (org admins: the declared permissions and the
  platform's approval) · 版本 (the organization's own upload); 概览 is 插件状态 with a link to the
  extension page, 详情, this organization's installs and connectors. The org extension page's path
  goes through its package, and its 扩展详情 links to the package (an org admin: the grant it runs
  under and the package's 权限 tab).
- ef44483: The super admin's extension page names its plugin package in the path (平台 / 插件 / package /
  扩展) with an 扩展 badge, and moves 清空配置, 卸载扩展 and "uninstall and delete data" into the
  head's ⋯ menu (卸载扩展 stays disabled with its reason while the extension runs). Its 运行状态 drops
  升级 and shows how the extension runs (isolated or full access), its plugin package, a line when the
  package has a newer version (linking to the package's 版本 tab) and that the version follows the
  package; 扩展详情 says which version's grant it runs under and links to the package's 权限 tab.
  Every org's directory sync (各组织的同步) now sits on the extension page after 通讯录 for every
  directory extension; the plugin package page's 范围 tab no longer shows directory columns, and its
  facts no longer carry a 权限 row (the 权限 tab holds the permissions).
- 10d5989: Every extension is configured on its own page (`/admin/plugins/extensions/<name>`,
  `/plugins/extensions/<name>`), whatever plugin ships it: the plugin pages lose their 扩展 tab, and
  an old `?tab=extension` link goes on to the extension page with its query and hash. The platform
  plugin page's tabs are 组件 · 权限 · 版本 · 范围 (the new 权限 tab shows where the version runs, its
  declared permissions and each version's approval; `?tab=orgs` reads as 范围). On an extension page
  a setup guide that names a capability sits in that capability's section, after its fields, and
  every other field is in one section named 配置 on both levels (共用设置 is gone). The platform
  plugin update's result names the plugin, and the Platform tool's handoff for a revision waiting
  for consent opens the extension page.
- 9645d32: Remove the legacy extension permission snapshots. Catalog and extension administration read
  revision grants, and the admin extension view batches its grant and scope reads. The inventory
  reports actual replica placements under `placements`, with the `placement` of each revision. Stop
  all serving replicas before running the migrations for this release.
- 34a2385: A review that would reopen a revoked grant without the full access the host forces is refused
  with the restore command, like one that carries every key, and the bootstrap approval skips such
  an entry unless `--restore` names it. A generation the restore brings back to serving is granted
  and audited as an approval (`extension.permissions_approved`) with its database login wanted
  active. A confirm whose revision a replica granted and promoted automatically meanwhile binds
  the approval it was prepared against. On an isolation host, init refuses to start with an
  isolation-host overlay from an earlier release: rerun `docker/isolation-host/setup.sh compose`.
- d34f954: Polish inline reference tokens in the composer and sent messages with smaller labels, softer outlines, and more spacing.
- Updated dependencies [e1db28e]
- Updated dependencies [9ade029]
- Updated dependencies [644f9ce]
- Updated dependencies [0dc0391]
- Updated dependencies [5b291ed]
- Updated dependencies [de0b410]
- Updated dependencies [9ef99b2]
- Updated dependencies [f88be7d]
- Updated dependencies [07dbc11]
- Updated dependencies [15fff5c]
- Updated dependencies [de5c36c]
- Updated dependencies [c1ae450]
- Updated dependencies [85af07b]
- Updated dependencies [93f0e45]
- Updated dependencies [10d5989]
- Updated dependencies [9645d32]
- Updated dependencies [c2b89ae]
- Updated dependencies [ba78f0b]
- Updated dependencies [06a3507]
- Updated dependencies [34a2385]
  - @capybara-hq/kernel@0.1.0-rc.153

## 0.1.0-rc.180

### Minor Changes

- cf260ab: Docker Compose runs split database roles with row level security enforced by default
  (`CAPYBARA_DB__MODE=split`, `CAPYBARA_DB__RLS=enforce`; closes #1175). The quickstart's `.env`
  gains three generated passwords (`CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`,
  `CAPYBARA_DB_PROVISIONER_PASSWORD`) and needs no other step. The `db-roles` service is no longer a
  profile: it runs `db-roles.sql` on every `up`, before `init`, and closes the bundled cluster's
  `postgres` database to PUBLIC. The kernel roles serve as `capybara_runtime`; `init` migrates as
  `capybara_owner` and gets the provisioner URL and the bundled superuser for the conversion, the
  worker gets the provisioner URL, `api` and `gateway` neither. An existing single-login Compose
  volume converts on its next `up` once the three passwords are in `.env`. `db-roles.sql` reruns
  keep the effect relay's grants on handoff tables the provisioner owns (and on their schemas), for
  disabled extensions too, and reach the PostgreSQL version check on PostgreSQL 14.
  `@capybara-hq/testing` ships that `db-roles.sql`.
- 8b436c3: Extensions declare the `net.privateEndpoints` aliases they may use:
  `permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]` (at most 10 aliases; the
  purpose is required). Each alias matches the new `PRIVATE_ENDPOINT_ALIAS_RE`: lower-case words of
  letters and digits joined by single hyphens, at most 63 characters. The kernel config's alias rule
  is now the same, so an alias such as `a-` or `a--b`, which has no environment form, is refused
  there too. Each alias is one sensitive, isolatable, blocking permission key
  `permissions.net.privateendpoints:<alias>` (new catalog family; `PERMISSION_CATALOG_VERSION` is 3,
  so every review hash and the Compose bootstrap preseed change), shown as sensitive in the legacy
  approval views too (its own "privateEndpoints" group, reason `private_endpoint`).
  
  The permission review route and `capybara extensions review` show, beside the review, each
  declared alias with the origin this deployment's alias of that name grants the plugin, and every
  alias that lists the plugin without its declaring it (admitted in shadow mode only). That
  deployment config is not part of the review hash. The admin overview's private endpoint list
  reports such undeclared aliases too (kind `undeclared`, never blocking yet).
  
  Shadow mode: aliases still admit the plugins they list; the enforcing cutover (plan task 1.5a)
  admits only a plugin whose revision grant holds the alias key. The manifest fixes the alias name:
  configure exactly `object-store`, `llm-gateway`, `e2b`, `telegram-api` or `web-gateway`
  (docs/deploy/upgrade.md).
  
  Upgrade notes: a kernel without this release refuses a plugin version that declares an alias, so
  upgrade the kernel before such plugins. Upgrading a plugin that is not a bootstrap plugin to the
  version that declares an alias needs a new approval even when the deployment configures no alias:
  the new key holds the upgrade until a super admin approves it.

### Patch Changes

- e0b6dad: The super admin's extension permission confirm page follows option A (#1512): where each realm
  runs and why, permissions grouped by purpose and family with the standard ones folded, and one
  acknowledgement in the action row beside 批准. The plugin's Extension tab and the 待确认 page lead
  held-back revisions straight to it. The kernel's review answers each realm's `placement`, and
  `PUT /api/v1/admin/catalog/items/:id/update` takes `fullAccessAcknowledgement`, approving the
  target revision in the update's transaction (更新到 asks for it when the target needs full access;
  the Platform tool never sends it, and a personal access token carrying an acknowledgement is
  refused with `extension.full_access_ack_token_refused` on every route that takes one; an
  acknowledgement of a blocked review is refused with `extension.permission_review_blocked`). The
  design `ActionRow` gains `consent` and `note`; a compact object row's meta line no longer starts
  with a stray separator.
- 7340310: On a phone or tablet an org admin's new channel form shows "Manage this on a computer", and the
  agent page offers admins no "Connect channel"; members still connect their own agents there.
- b05b8b9: Channels and Plugins move under Customize. Members read the plugins list and the channel
  connections, and connect channels to agents they own when the org allows it (organization settings
  → Channels). The plugins list and channel pages are readable on touch.
- cd5154d: Members can connect channels to agents they own: they see every channel connection of the org
  (others' without config or secrets), change and remove only their own, and never set the unbound
  policy or webhook inbound. The org switch `channelsMemberConnect` (on by default; an API token or
  the Platform tool may only turn it off) stops new member connections.
- fa4cd0c: The workspace sidebar reads 新会话 · 智能体 · 自动化 · 个性化 (Customize) · the org's plugin pages · 更多:
  个性化 opens Skills and Connectors under one section sub-nav (Channels and Plugins follow), More
  keeps Files, Devices and Evals & runs, and the org settings are a gear after the org switcher
  (members read, admins change; guests have none). On phones 个性化 is a row on the drawer's first
  level.
- b140780: On a phone or tablet the Customize pages no longer offer the admins' configuration actions
  (plugin upload, switches, connector configuration, channel connection settings). Members' own
  actions stay.
- Updated dependencies [2517f96]
- Updated dependencies [8b436c3]
- Updated dependencies [31fc65b]
- Updated dependencies [9be6b61]
- Updated dependencies [cd5154d]
- Updated dependencies [b885a3a]
  - @capybara-hq/kernel@0.1.0-rc.152

## 0.1.0-rc.179

### Minor Changes

- 36e7bb4: The super admin manages extension database logins from the admin console in split database mode.
  The extension page says "Database login not ready" with the cause and a Retry while the login keeps
  the extension off, and shows the login's state among the facts. `POST
  /api/v1/admin/extensions/:name/db-login/retry` retries the login reconcile (Platform operation
  `extensions.retry-db-login`). "Uninstall and delete data" (`POST
  /api/v1/admin/extensions/:name/delete-data`, session only, body `{ "confirm": "<name>" }`) turns
  the extension off, then uninstalls it and writes the purge confirmation in one transaction; a
  failure after the disable returns `extension.purge_incomplete` and running it again resumes. It
  never deletes a catalog plugin: while a declaration, a required install or any catalog plugin of
  any owner still ships the extension it is refused before any write (`extension.purge_blocked`,
  each plugin listed), and `GET /api/v1/admin/extensions/:name/delete-data` lists those blockers for
  the web confirmation, which links each plugin to its own delete. The Platform operation
  `extensions.delete-data` returns the same check and only opens the confirmation. The extension
  list returns `dataKept`, the uninstalled extensions whose data is kept, which the Plugins page
  lists with their own page, and `extensions.platform-get` reads their login state.
- 58b6c8f: The one-shot schema transfer becomes the conversion from one login to split roles
  (`convertToSplitRoles`, run by `capybara migrate` with `db.extensionProvisioningUrl`, a superuser,
  and `db.provisionerUrl`). In one transaction under the schema migration lock it creates each known
  extension's login or adopts the existing `cap_ext_*` role whose comment marks it, grants it to the
  provisioner `WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`, revokes other roles' memberships in and
  database privileges other roles granted an adopted login, transfers plugin schemas, hands handoff tables to the provisioner, writes
  `extension_db_logins` rows with owed reconciles and records the `split` marker; a database already
  in split mode is left alone. It never reads password files. The operator provisioning path
  (`provisionExtensionRole`, `createProvisionedExtensionSchema`, `provisionExtensionHandoff`) and
  `db.extensionEffectRelayLogin` are removed. `capybara extensions db-login reconcile` (new) reconciles
  every active login one at a time; it exits 1 only when a required bootstrap extension's login is
  not ready and warns about any other (that extension stays off). Compose `init` runs it after
  `bootstrap approve`. `capybara migrate` and the reconcile need `db.provisionerUrl` in split mode.
  Split mode's preflight also refuses any database of the cluster, the Capybara one included, that
  grants `CONNECT` to PUBLIC, naming the exact `REVOKE` statements. `capybara migrate` in split mode
  leaves extensions whose login is not ready to the host. `@capybara-hq/testing` revokes PUBLIC
  `CONNECT` on the test databases it creates. The reconcile refuses (`role_attributes`) a login
  another role than the provisioner is a member of, and `db-roles.sql` no longer grants `CONNECT` to
  extension logins.
- f1aa334: Split database mode now provisions extension logins itself. Approving or enabling an extension
  desires its login active; disabling it or uninstalling it while keeping its data desires it
  disabled. Each change bumps the login's generation and owes the `cap-extension-db-reconcile` job
  (`extension-db-reconcile-<name>-<generation>`) in the same transaction. The worker's reconcile
  brings the login, its schema and the provisioner-owned handoff table to the current desired state
  through `capybara_provisioner`, under the extension's lock. It records the handoff table's OID and
  owner, and only then marks the login ready. The worker role therefore requires `db.provisionerUrl`
  in split mode; `api` and `gateway` never need it. An extension whose login is not ready stays off,
  with the cause in its replica status (`reason: db_login`) and in the admin view's `dbLogin`.
  `capybara extensions db-login rotate <name>` rotates a password intent first and recovers from a
  crash before the promotion. The relay claims only from the recorded handoff relation; a missing
  or replaced table raises the health alert and owes a repair. A refused password retries at most
  once per extension every 30 seconds on a replica, and when neither password works the reconcile
  re-asserts the verifier (`extension.db_login.verifier_reasserted`). Data is purged only with a
  super admin's confirmation bound to the login's generation, after the owed handoff rows settle.
  Migration `0242` adds the reconcile and handoff columns. `@capybara-hq/testing` provisions test
  logins through the provisioner and returns its URL with the split-mode config.

### Patch Changes

- b4539d0: Provisioner operations for automatic extension logins (not wired up yet): through the non-superuser
  `capybara_provisioner` (PostgreSQL 16+), the kernel can create or verify an extension's login
  (marker, restricted attributes, connection limit and role defaults re-asserted on every run, a
  client-side SCRAM verifier), its schema and the append-only handoff table the provisioner owns,
  disable a login and end its sessions, and purge a login and its data once owed handoff rows have
  settled. `db-roles.sql` now also gives the provisioner `CONNECT` with grant option (it grants
  `CONNECT` to each login it creates and revokes it on purge) and `SET` on `temp_file_limit`, which
  needs a superuser bootstrap administrator, and validates both. Reruns no longer grant `CONNECT` to
  dedicated extension logins the provisioner administers.
- 04c2143: Groundwork for automatic extension login provisioning. New config `db.mode` (`single` or `split`,
  default `single`) is read by every process and checked against the mode persisted in the database
  (`capybara.database_mode`, written by the one-shot transfer to split roles): a mismatch is refused,
  and so is going back from split to single. An existing deployment with dedicated extension logins must
  set `db.mode: split` and run its first `capybara migrate` after upgrading with
  `db.extensionProvisioningUrl`, which writes the marker. New config `db.provisionerUrl` (secret) is
  refused in single mode. Split extension logins need PostgreSQL 16 or newer: `capybara migrate`,
  `init` and serving startup refuse split mode on older servers. On PostgreSQL 16+ `db-roles.sql`
  creates `capybara_provisioner` (`CREATEROLE NOINHERIT`, its own validator, password from
  `capybara.bootstrap_provisioner_password` / `CAPYBARA_DB_PROVISIONER_PASSWORD`); on 15 it keeps
  preparing only the owner and runtime logins and refuses a provisioner. It revokes
  `CONNECT` on the database from PUBLIC with explicit grants to the Capybara roles, and gives the
  runtime login SELECT only on `capybara.database_mode`. Migration 0241
  adds `extension_db_logins` and `extension_data_purges`; `capybara secrets rewrap` also rewraps the
  sealed extension database passwords.
- 5eff441: Split database mode keeps extension passwords sealed in PostgreSQL instead of operator files.
  `db.mode: split` alone declares split mode: `db.extensionsUrl`, `db.extensionCredentialsDir` and
  the shared `capybara_extensions` login are removed (`db-roles.sql` no longer creates it or takes
  `capybara.bootstrap_extensions_password` / `CAPYBARA_DB_EXTENSIONS_PASSWORD`). Each extension
  connects as its derived `cap_ext_…` login on the host, port, database and parameters of `db.url`,
  with the password of its `ready` row in `extension_db_logins`, sealed under the master keyring and
  bound to the extension, login and revision (`capybara secrets rewrap` covers it). An extension
  without a ready row is refused with `extension.db_login_not_ready`, never another login. Pools
  follow a rotation through the `extension-db-login-changed` hint, or on `28P01` retry once with the
  current then the pending password. `@capybara-hq/testing` provisions
  test logins as sealed rows (`prepareRlsTestDb(db, inspect, { masterKey })`, `TEST_MASTER_KEY`).
- Updated dependencies [36e7bb4]
- Updated dependencies [58b6c8f]
- Updated dependencies [86da5a5]
- Updated dependencies [b4539d0]
- Updated dependencies [f1aa334]
- Updated dependencies [04c2143]
- Updated dependencies [5eff441]
  - @capybara-hq/kernel@0.1.0-rc.151

## 0.1.0-rc.178

### Patch Changes

- 7c8f92c: The bootstrap pins move to the official plugins that declare a purpose for every permission, route their egress through `ctx.net` (or declare `permissions.fullAccess.rawEgress`) and carry provenance (plugins commit 77336d5; object-store-s3 0.1.0-rc.15, file-preview 0.1.0-rc.8, device-docker 0.1.0-rc.38, device-local 0.1.0-rc.25, todo 0.1.0-rc.21, the model providers, connectors and jina). The Compose quickstart's bootstrap review preseed is regenerated and now grants the whole batch on a fresh `up`. object-store-s3 0.1.0-rc.15 reaches its endpoint through `ctx.net`, so the bootstrap preflight now refuses a private object-store endpoint without an `object-store` alias (the Compose files ship it), and the CLI's object store (`capybara bootstrap`'s second pass, which stores the builtin plugins' skills) gets the kernel's guarded `ctx.net` for the platform. device-docker defaults to gVisor (`runsc`): the Compose files set `runtime: runc` (override with `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` once gVisor is installed). See docs/deploy/upgrade.md.
- Updated dependencies [7c8f92c]
  - @capybara-hq/kernel@0.1.0-rc.150

## 0.1.0-rc.177

### Patch Changes

- 03fb824: Add the `capability` config UI hint: a top-level deployment field names the extension point (or
  points) whose capability reads it, so the extension page can draw one section per capability.
  `validateConfigUi` takes `{ provides }` and refuses a point the extension does not provide, and
  `fieldExtensionPoints` maps each top-level field to its points. A `plugin.json` `extension-deployment`
  setup guide may name the `capability` it sets up. `capybara-plugin pack` and `check` refuse a hint
  or guide naming a point the extension does not provide; the kernel drops such hints at load.
- 2d8badf: Record each org's directory sync state per extension (`directory_sync_state`, RLS): when a run
  started, its trigger and outcome (synced, partial, removal blocked, failed), its counts, the
  kernel's reason code and the extension's message with the org's and the platform's secret config
  values masked, the last success and the failures in a row. A crashed run's "running" lapses with
  its lock; a run that loses its lock stops and records partial with the reason `lock_lost`, and
  never overwrites a newer run's state.
  `GET /api/v1/orgs/:orgId/extensions/:extension/directory` returns `{ state }` and
  `GET /api/v1/admin/extensions/:name/directory/orgs` the orgs where the extension is enabled.
- 409027d: The admin extension view lists `provides`, the manifest's extension points in declared order.
  `GET /api/v1/admin/extensions/:name/channel-connections/summary` counts an extension's channel
  connections across orgs and lists the failing ones, those not switched off whose last error is set
  (Platform operation `extensions.platform-channel-summary`).
- Updated dependencies [03fb824]
- Updated dependencies [2d8badf]
- Updated dependencies [409027d]
- Updated dependencies [339fa5c]
  - @capybara-hq/kernel@0.1.0-rc.149

## 0.1.0-rc.176

### Patch Changes

- 4949a43: Fix the isolation-host Compose overlay: init no longer fails to start with `unknown config key initBootstrapApprove`. The overlay's switch that leaves the bootstrap review preseed to the kernel start is now `INIT_BOOTSTRAP_APPROVE` (no `CAPYBARA_` prefix: the kernel reads every `CAPYBARA_*` variable as config and refuses unknown keys, and a failing init kept api, worker and gateway from starting). A new check, `check:compose-env` (part of `pnpm check`), refuses any compose file that gives a kernel service an unknown `CAPYBARA_*` variable.
- 45bdb51: Accept `permissions.fullAccess.rawEgress` in extension packages and legacy approval. The approved
  snapshot records it with its purpose as one sensitive, blocking key (`raw_egress`, its own
  "fullAccess" review group), `capybara extensions review` / `approve` print it with the purpose, and
  the execution decision forces the server realm into full access with it. `capybara-plugin pack`
  and `check` accept it with a purpose.
- Updated dependencies [45bdb51]
  - @capybara-hq/kernel@0.1.0-rc.148

## 0.1.0-rc.175

### Minor Changes

- e20fb64: Isolated extension capacity is now configurable through `extensionHost.capacity`: a `preset`
  (`dev`, `standard`, `large`; `standard` keeps today's limits) with every limit overridable, and
  invalid values falling back to the preset. The isolated host exports its metrics
  (`capybara.isolation.*`: queue time, call overhead, lanes, utilization, lane starts, cold waits,
  rejections, streams, grant epoch lag) with per-org labels only for the largest orgs
  (`metrics.orgLabelMinMembers`, `metrics.orgLabelMaxOrgs`), and each replica flushes usage counters
  per org, plugin and hour into `extension_usage` every 10 s. The isolation-load harness reads its
  queue, saturation, lane start, cold-wait and rejection figures from these metrics and takes
  `--capacity`.
- ef971e9: `net.privateEndpoints`: named private destinations a super admin grants to plugins. An extension's
  `ctx.net.fetch` made outside an organization may reach an alias's exact origin, under its path
  prefix and with its methods, when the alias names the plugin. The host is still resolved, checked
  and pinned. Link-local and metadata addresses stay closed, loopback needs `allowLoopback`, and the
  isolation Engine API is never reachable. Alias requests bypass `net.httpsProxy`, and redirects are
  not followed. Organization requests keep their own allowances. A refused platform request names the
  alias variables to add. `capybara bootstrap` and a starting kernel warn (and, once object-store-s3's
  pin is its `ctx.net` build, refuse before installing) when object-store-s3's private endpoint has no
  alias. The admin health overview shows the same gap. The compose file ships the `object-store` alias
  for the bundled SeaweedFS.
  
  `configUrlFetch` (plugin SDK) no longer returns the global `fetch` for the platform's own URL: it
  routes it through `ctx.net.fetch` without `orgId`, so a `net.privateEndpoints` alias granted to the
  plugin can admit a private platform endpoint, while an org's own URL keeps its `orgId`. The plugin
  egress lint (`capybara-plugin check`) accepts `configUrlFetch(ctx.net, { url, platform, orgId })` as
  routed; a global `fetch` fallback is still reported.

### Patch Changes

- 97c0c0b: Bootstrap review and approval (extension permission model, shadow mode). `capybara bootstrap review [--print-review]` shows the permission review of every bootstrap pin and config-declared extension with its batch hash, and `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in one transaction, refusing a stale hash. A matching `bootstrap.approvedReviews` preseed (the hash binds each revision's previous approval on this deployment, so a published hash matches fresh installs; others recompute it) is applied by `bootstrap approve` and at start, audited as operator (config). The start logs a missing required approval with the hash and the command, without refusing. An extra-manifest npm pin, such as Google sign-in, runs in process under an explicit server full-access grant of its exact revision (#1371). `extensionPermissions.autoApprove` now grants with source `auto` and a startup banner. **Breaking for misconfigured deployments:** the setting is refused in the official images and with `NODE_ENV=production`, so such a deployment with `autoApprove: true` no longer starts (its configuration does not load). Fix: remove `extensionPermissions.autoApprove` (or `CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE`) and approve the bootstrap batch with `capybara bootstrap approve --review-hash <hash>` from `capybara bootstrap review`. The testing package adds `grantPackageRevision` and `approveBootstrapReview`.
- eb0be64: The Compose quickstart preseeds the bootstrap review: `docker/compose.yaml` sets `bootstrap.approvedReviews` to the batch hashes a fresh deployment of the release's pins has (without and with the isolation host settings, recorded in `docker/bootstrap-preseed.json` and recomputed by `pnpm version-packages`), and init runs `capybara bootstrap approve`, so a fresh `docker compose up -d` needs no approval step. A deployment where a pinned plugin was approved at another revision has another hash: init reports it and goes on, and the start logs the hash and the command (see docs/deploy/upgrade.md). Set `CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS='[]'` to turn the preseed off. The start reports a preseed that matches nothing (a warning while something is pending or missing). The bootstrap review's previous approval falls back to the newest live grant of another revision of the plugin, so an upgraded pin never reviews like a fresh one. On an isolation host init leaves the preseed to the kernel start (`CAPYBARA_INIT_BOOTSTRAP_APPROVE=false`). The kernel exports `freshBootstrapReview` and `bootstrapPinInputs` to compute a fresh deployment's batch hash without a database.
- b8ff1ca: Device permission support may carry the current connection's project reach facts
  (`projectReach: { owner, enforces }`), and `projectReachNeedsUpdate` decides whether a device
  program must be updated for a platform or org project reach ceiling. The member permission
  preview reports such a device as unavailable with the `device-update` cause, and the web shows an
  upgrade notice.
- df905ac: Full-access audit in the affected orgs (plan task 1.4c). A full-access approval, continuity,
  revocation, retirement or browser kill is written once to the deployment audit and copied, in the
  same transaction, into each org it reaches: the grant's named orgs for a named scope, otherwise the
  orgs where the plugin is on. An org enabling an optional plugin with full access records
  `extension.full_access_enabled` in that org and in the deployment audit. An org's copy carries an
  allowlisted detail only, so no reason text, hash, publisher identity, secret, session or payload.
- c42dfe2: Wire the execution-realm decision into extension admission (plan task 1.3b, shadow mode). Isolated
  admission reads the catalog's isolated points and admits a client entry beside an isolated server
  under a browser full-access grant. Each replica computes and logs where every install would run,
  including whether its grant covers `host.no-isolation`, without refusing anything. Once the
  isolation supervisor answers a readiness probe, `host.no-isolation` is retired from live grants in
  an audited, epoch-bumping write with one writer per grant generation. A proofless official revision
  is admitted under pin-only through its human-reviewed grant (#1368).
- 8512d2c: A run's `git.fetch` audit summaries are owed through the outbox in its terminal transaction (the
  `git-fetch-audit` maintenance job) instead of written after the commit, so a crash after the run
  ends no longer loses them; a redelivered job writes no second summary.
- c598596: Before a package has a stable version, `capybara-plugin release` publishes prereleases under the
  npm dist-tag `latest` (then `next` once a stable exists), so an install without a version gets the
  newest release candidate. The device upgrade hints no longer name `@next`.
- f756931: Disclose the platform's full-access approval in the organization plugin enable screen and require an explicit full-access acknowledgement during CLI imports.
- 96f5648: Review plugin permissions by risk, require a separate acknowledgement for each full-access realm, and move extension approvals to revision-bound reviews.
- 21edf63: Re-importing a plugin right after deleting it no longer fails with 500: the re-import's relink of
  the deleted plugin's connectors and the delete's owed uninstall locked the same connector rows in
  opposite orders and deadlocked. Every writer that changes several connectors of a plugin now locks
  them in id order first.
- 7fc41c1: Remove the pre-rc.167 upgrade tails of the conversation event organization backfill: the
  migrate guard before 0219, the erasure checks for events without an organization, and the
  retention purge's join for the old event shape. Migration 0220 made `org_id` required.
  Also remove the 0210 history export script and the pre-release cleanup notes; every
  deployment is past them.
- 1c11032: An unattended run whose command review asks now records the held class on its task run
  (`review:command`, `review:write`, `review:read` in `missing_grants`). The automation page's run
  history shows it; it is never a grant: `addGrants` refuses it, and it raises no inbox attention.
- Updated dependencies [97c0c0b]
- Updated dependencies [eb0be64]
- Updated dependencies [b8ff1ca]
- Updated dependencies [df905ac]
- Updated dependencies [c42dfe2]
- Updated dependencies [8512d2c]
- Updated dependencies [e20fb64]
- Updated dependencies [ef971e9]
- Updated dependencies [c598596]
- Updated dependencies [96f5648]
- Updated dependencies [21edf63]
- Updated dependencies [7fc41c1]
- Updated dependencies [1c11032]
  - @capybara-hq/kernel@0.1.0-rc.147

## 0.1.0-rc.174

### Patch Changes

- d98136d: Execution-realm and provenance primitives for permission review: the permission catalog says
  where each family runs (`PERMISSION_REALM_FIT`) and which extension points run isolated
  (`ISOLATED_EXTENSION_POINTS`); the kernel computes the execution decision (isolated, or full
  access per server, browser and device realm with its forcing keys and `host.no-isolation`),
  normalizes and classifies publisher evidence for any GitHub Actions publisher, and hashes the
  reviewed display. `capybara-plugin check` lints manifests on the shared catalog and prints where a
  plugin would run. The `config-source` and `secret-store` points leave the catalog's custodian list.
- 3cd208f: Revoking revision grant keys: the grant state and its audit change in one transaction that advances
  the grant epoch, then the replica fences locally and hints the others. Each loaded instance holds a
  permission lease on its revision grant that recomputes its decision within 5 s even when the hint is
  lost. Until the enforcing cutover the decision is computed and reported only (logs and the
  Partially revoked view); the legacy approval path keeps governing, and nothing is refused,
  withdrawn or unloaded.
- Updated dependencies [d98136d]
- Updated dependencies [3cd208f]
  - @capybara-hq/kernel@0.1.0-rc.146

## 0.1.0-rc.173

### Patch Changes

- eeb00ef: The admin agent detail lists its connectors, pending connectors and sub-agents as compact one-line
  rows: the connector's icon (else its initial), its name linking to the connector's admin detail,
  its slug, and its state, with 停用 and 待配置 in the warn tone. The admin agent read returns each
  connector's `setup` and `icon`. ItemList plain rows take a mono `code` and a `warn` status tone.
- 1db2fa6: Official marketplace installs imported before the kernel recorded publisher proofs are no longer
  refused for good after upgrading across rc.165: a worker job verifies the npm publish and workflow
  attestations of the installed revision against the bundled trust root and recorded integrity and
  records the proof, so the revision is admitted to the trusted tier on the next convergence. A
  revision that cannot be verified stays refused with "Publisher proof missing for this revision;
  upgrade it from the official marketplace".
- Updated dependencies [eeb00ef]
- Updated dependencies [1db2fa6]
  - @capybara-hq/kernel@0.1.0-rc.145

## 0.1.0-rc.172

### Patch Changes

- be0cffe: The grant epoch fences in-flight isolated grants at 4 s instead of exactly at the 5 s revocation
  bound, leaving 1 s for timer and event-loop lag under load; `extensionHost.capacity.grantEpochMaxAgeMs`
  now accepts at most 3500 ms.
- 4fc9a2f: Isolated extension grants follow a deployment grant epoch instead of a 60 s TTL: a revocation
  reaches every replica within 5 s even when its bus hint is lost, and a replica that cannot read
  the epoch refuses new isolated calls. New settings `extensionHost.capacity.grantEpochMaxAgeMs`
  and `extensionHost.capacity.grantCacheEntries`; migration 0234 adds `extension_grant_epoch`.
- 691c55d: Ship the isolation proxy configuration as a file alongside the Compose overlay so Docker Compose
  can mount it into the read-only HAProxy service.
- 79e815a: Add the revision grant store: migration 0235 creates `extension_revision_grants` (one admin
  approval per exact package revision, keyed by plugin, version and sha512) with its named org
  scope, and adds the approved and candidate revision to `extension_installs`. Shadow mode: the
  legacy permission snapshots still govern admission, and grant writes advance the grant epoch.
- 02187bb: Shadow revision approvals: each installed revision is resolved against its own revision grant and
  the enforcing start gate is computed and logged, while the legacy permission snapshots keep
  governing admission (nothing is refused). Package archives now record their sha512 at ingest, and
  a worker job backfills packages stored earlier. Promotion records a continuity grant under the
  grant store's rules.
- Updated dependencies [8729ba1]
- Updated dependencies [be0cffe]
- Updated dependencies [4fc9a2f]
- Updated dependencies [96215d3]
- Updated dependencies [6b86813]
- Updated dependencies [5277601]
- Updated dependencies [79e815a]
- Updated dependencies [02187bb]
  - @capybara-hq/kernel@0.1.0-rc.144

## 0.1.0-rc.171

### Patch Changes

- 543c4f0: Fix the web build after the account invalidation stream and the per-account SSE cap landed together: import `onForeground` from its new module.
- 0965d02: The kernel's writers now publish account invalidation hints after their commit (a rollback
  publishes nothing): catalog requests (`requests` to the requester, the followers and the org's
  admins; a request the super admin decides also `platform-inbox`), tool approvals, personal inbox
  items, automation offers, org notices and their dismissal, and skill change requests (`inbox`),
  the org's extension, model and connector switches, catalog intent changes and settled plugin
  effects (`capabilities` to the org's members), and platform notices and their dismissal
  (`platform-inbox` to the super admins). Open `me/stream` connections refetch on them. The
  Redis-free CLI contexts publish nothing (no bus).
- 3eb9e9e: Cap each account's org UI, platform UI and conversation SSE streams independently per replica.
  The oldest stream receives a superseded close when a new stream exceeds its family's runtime
  limit. Web clients wait for the page to return to view before reopening a superseded stream.
- 94145a3: Refuse migration 0219 before applying pending SQL when conversation events need the rc.159 worker backfill.
- 2055338: The web app refreshes the inbox, requests and capability pickers from the account invalidation
  stream (one stream per browser per org, shared between tabs through Web Locks and a
  BroadcastChannel), and pauses the 30 s inbox polls while it is connected.
- Updated dependencies [0965d02]
- Updated dependencies [3eb9e9e]
- Updated dependencies [94145a3]
  - @capybara-hq/kernel@0.1.0-rc.143

## 0.1.0-rc.170

### Patch Changes

- 64ae8d1: New account invalidation stream `GET /api/v1/orgs/:orgId/me/stream` (SSE, any org member, a guest
  included): it forwards content-free hints (`event: hint`, `data: {"kind"}` with kind `inbox`,
  `requests`, `capabilities` or `platform-inbox`) addressed to the caller's account, its org role
  and, for a super admin, the platform. Topics come only from the authenticated account, the
  membership the kernel verified and the super admin flag. Every `runtime.sseRecheckMs` the stream
  re-checks the credential, membership, role and account status: a lost membership, a disabled
  account or a revoked session or token ends it with `event: error`, and a role change moves its
  subscriptions. New config `runtime.meStreamMaxPerAccount` (default 8, hot,
  `CAPYBARA_RUNTIME__ME_STREAM_MAX_PER_ACCOUNT`) caps an account's streams per replica; a new
  stream over the cap closes the oldest with `event: closed` (`superseded`). Nothing publishes hints
  yet; the kernel's writers and the web follow.
- Updated dependencies [64ae8d1]
  - @capybara-hq/kernel@0.1.0-rc.142

## 0.1.0-rc.169

### Patch Changes

- dcd9cbe: Org and admin extension views report `canonicalItemId` (the one live source plugin that owns the
  extension's tab) and `sourceItemIds`, so the Plugins surface no longer guesses an extension's plugin.
- 702f7e1: Give org admins one Plugins surface: a plugin table with locked builtin and failed setup rows,
  deployment extensions, and plugin detail tabs where the Extension tab holds the extension switch and
  organization configuration. Members no longer get plugin management routes, and `/extensions`
  redirects permanently to `/plugins`.
- 3fb0697: Members can ask to turn on a model, connector or agent template that is off in their organization,
  right where they pick it: the composer's model picker, the agent's model and tools settings and
  the template cards show it as unavailable with "Ask to turn on", then "Request sent to organization
  admins". Org admins see the status without an ask, and guests see no such entries. The picker
  lists refresh as a picker opens, and a decision notice links back to where the item is used.
- 2485066: Give super admins the Extension tab on the platform Plugins surface: a plugin's detail holds the
  extension's deployment status, permission review and deployment configuration, and extensions
  without one plugin get their own page under Plugins. The Plugins list is a table with locked
  builtin rows and a Deployment extensions section. The platform nav has four groups (Operations,
  Access, Capabilities, Settings), `/admin/extensions` redirects permanently to `/admin/plugins`, and
  Platform operation handoffs link to the new pages.
- 827f84b: Members can ask their org admins to turn on what a picker entry needs
  (`POST /api/v1/orgs/:orgId/catalog-requests/enable`, Platform `plugins.request-enable`): the
  kernel resolves the owning switch (a plugin, an extension, a skill, agent template or connector
  template, a model or a connector), returns the pending request on a duplicate, checks the target
  again at approval and calls that switch's ordinary writer. A switch change cancels a stale
  request and tells the requester. The model, connector and component lists carry
  `requestable` and `pendingRequestId` on entries a member may ask for.
  
  Migration 0233 needs no maintenance window: it backfills the target of existing enable requests
  (idempotent) and rebuilds two small indexes on `catalog_requests` with a bounded lock wait.
  Split-role deployments run it as `capybara_owner` as usual. Its new check requires every enable request to name
  its target, so during a rolling deploy an older replica's item enable request is refused until
  that replica is replaced; upgrading with the writers stopped avoids it (acceptable before 0.1.0).
- 4e95d2f: Translate the Data erasure audit filter in English and Chinese.
- Updated dependencies [dcd9cbe]
- Updated dependencies [2485066]
- Updated dependencies [827f84b]
  - @capybara-hq/kernel@0.1.0-rc.141

## 0.1.0-rc.168

### Patch Changes

- ccc541e: A `conversation-target@1` target can close an `external_request` it no longer needs an answer to
  with the new `external_request_closed` event (`cancelled`, `expired` or `superseded`): the kernel
  resolves the request's inbox item, refuses later answers with 409 `conversation.request_closed`,
  and the web shows the request as closed. The kernel also recognises a provider's
  `DeviceAccessError("capability_missing")` from another SDK copy by name and code.
- Updated dependencies [ccc541e]
- Updated dependencies [a76c916]
- Updated dependencies [d725c0c]
  - @capybara-hq/kernel@0.1.0-rc.140

## 0.1.0-rc.167

### Patch Changes

- cc8f2c4: Refresh official plugin and Compose pins for the supervised extension promotion.
- Updated dependencies [5d52f5d]
- Updated dependencies [cc8f2c4]
  - @capybara-hq/kernel@0.1.0-rc.139

## 0.1.0-rc.166

### Minor Changes

- b17fcaa: Run third-party extensions through a supervised Linux host with dedicated PostgreSQL sessions and bounded private RPC. Trusted bootstrap and verified official marketplace extensions continue to run in the kernel process.

### Patch Changes

- 9d4532c: Sweep abandoned extension Engine bind vaults after verifying the startup inventory, and cap live vaults and launches.
- 73a342b: Release the isolated extension runtime image and ship the private restricted Engine API proxy.
- 41149bb: **Maintenance window required for migration 0231.** Stop the API, worker, gateway, and any
  other kernel writers. Take and verify a full PostgreSQL dump before running migration and
  bootstrap with the new image. Split-role deployments migrate as `capybara_owner` and retain
  `capybara_runtime`, their dedicated extension logins, and enforced RLS for serving. Keep Redis
  and object storage in place. Start the new roles together after init succeeds. A rollback to
  the previous images requires restoring the pre-upgrade PostgreSQL dump. Follow the
  [plugin effect delivery upgrade procedure](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md#plugin-effect-delivery).
  
  Record plugin effect delivery by organization and generation.
- Updated dependencies [9d4532c]
- Updated dependencies [73a342b]
- Updated dependencies [d74f31e]
- Updated dependencies [f02131b]
- Updated dependencies [41149bb]
- Updated dependencies [b17fcaa]
  - @capybara-hq/kernel@0.1.0-rc.138

## 0.1.0-rc.165

### Patch Changes

- Updated dependencies [8d7a4ae]
- Updated dependencies [c859550]
- Updated dependencies [a82166d]
  - @capybara-hq/kernel@0.1.0-rc.137

## 0.1.0-rc.164

### Minor Changes

- 27fcc44: Hold conversations with local agents on the web: the new conversation page picks a local agent
  with its device and options, the conversation page renders the mirrored messages, activity,
  requests (answered in place; more than two choices stack on compact) and turns, and the sidebar
  groups them per target with their working and waiting state.

### Patch Changes

- Updated dependencies [27fcc44]
  - @capybara-hq/kernel@0.1.0-rc.136

## 0.1.0-rc.163

### Patch Changes

- 2b7245e: Provision individually authenticated database logins and scoped schema ownership for extensions.
- de8ff1c: Refresh the official marketplace and sandbox build pins to the published Collab durable-effects
  release. Verify the exact bootstrap packages and rehearse the enforcement cutover.
- Updated dependencies [2b7245e]
- Updated dependencies [838306d]
- Updated dependencies [de8ff1c]
  - @capybara-hq/kernel@0.1.0-rc.135

## 0.1.0-rc.162

### Patch Changes

- Updated dependencies [134b9fd]
  - @capybara-hq/kernel@0.1.0-rc.134

## 0.1.0-rc.161

### Patch Changes

- 84ae525: Pin device-local rc.20 and todo rc.17, which stage dark org-scope row policies for their tenant tables.
- Updated dependencies [5b81d4c]
- Updated dependencies [31980aa]
- Updated dependencies [84ae525]
- Updated dependencies [5bb1128]
- Updated dependencies [dbfb9a7]
- Updated dependencies [81644ba]
- Updated dependencies [b57c7dd]
  - @capybara-hq/kernel@0.1.0-rc.133

## 0.1.0-rc.160

### Patch Changes

- 0201d75: Use the configured extension login for plugin migrations, journal reads and scoped runtime pools.
  The one-shot migrator transfers known plugin schemas to that login without rewriting their journals. Set `db.extensionPoolMax` to tune the connection limit per active extension instance.
- Updated dependencies [a999b74]
- Updated dependencies [0201d75]
  - @capybara-hq/kernel@0.1.0-rc.132

## 0.1.0-rc.159

### Minor Changes

- 9b94a7a: Export kernel operational metrics over OpenTelemetry and apply a shared default request quota to authenticated principals and anonymous public API clients.

### Patch Changes

- Updated dependencies [67c86b1]
- Updated dependencies [9b94a7a]
- Updated dependencies [69ca45e]
- Updated dependencies [9fa8212]
  - @capybara-hq/kernel@0.1.0-rc.131

## 0.1.0-rc.158

### Patch Changes

- 423a15a: Remove the retired organization policy storage and its write fences. Keep the active organization
  tool and Git rules, automation settings, and connector declaration defaults.
- c3eac84: Prepare separate PostgreSQL owner, runtime and extension logins. Support a migration-only owner URL
  and read-only migration readiness for serving and administrative commands using split roles.
- Updated dependencies [423a15a]
- Updated dependencies [cab3407]
- Updated dependencies [762ccd5]
- Updated dependencies [c3eac84]
- Updated dependencies [6c9dab8]
  - @capybara-hq/kernel@0.1.0-rc.130

## 0.1.0-rc.157

### Patch Changes

- b45719c: First-start fixes (#1226): the org settings open in the setup frame while the org is not ready
  (automations stay disabled in the settings nav with the reason); joining from an invite no longer
  reads the used invitation again (a 409 in the console); /channels/new says the platform has no
  channel plugin yet and who adds one; the setup home's model step tells the org to add its own API
  key unless the platform configured a connection (readiness reports `needsOrgConfig` per fixable
  provider); plugins, components and extensions share one on-state vocabulary; a first visit follows
  the system color scheme until the visitor picks one.
- 45b34c4: Apply organization tool policies and platform and organization ceilings for permission profiles and project reach.
- 8437e50: Pin device-local rc.19, which also fences a negotiated generation when a response frame is malformed.
- Updated dependencies [b45719c]
- Updated dependencies [45b34c4]
- Updated dependencies [8437e50]
  - @capybara-hq/kernel@0.1.0-rc.129

## 0.1.0-rc.156

### Patch Changes

- 1c57317: A plugin version pinned in the bootstrap manifests is the super admin's consent to its permissions:
  the preinstalled plugins of a fresh deployment no longer wait in 待确认 or the platform inbox, and
  existing deployments' items of that kind clear on upgrade. A version off the pin that asks for more
  still waits for confirmation. The admin plugin list labels bootstrap installs 部署预装 / Preinstalled
  instead of 手动安装.
- Updated dependencies [1c57317]
  - @capybara-hq/kernel@0.1.0-rc.128

## 0.1.0-rc.155

### Patch Changes

- 745a78a: Pin device-local rc.18, which forwards negotiated project reach ceilings and fences a generation whose device acknowledgment is missing or mismatched.
- Updated dependencies [745a78a]
- Updated dependencies [2678a74]
  - @capybara-hq/kernel@0.1.0-rc.127

## 0.1.0-rc.154

### Patch Changes

- 9292dd0: An org's extension switch now starts or stops the extension only and no longer uninstalls its
  plugin. Switching on an extension whose plugin is not installed in the org is 409
  `extension.plugin_not_installed`; the Plugins page installs it. The org's Extensions and Models
  pages list only the extensions of installed plugins (plus those without a plugin path), switching
  one off asks for a plain confirmation, and the Models page links to the Plugins page when more model
  services are offered.
- Updated dependencies [40fd88a]
- Updated dependencies [9292dd0]
  - @capybara-hq/kernel@0.1.0-rc.126

## 0.1.0-rc.153

### Patch Changes

- cadc25d: Launch polish, second batch: a new cloud device says it has not started yet instead of "the
  provider did not answer"; centered result cards on the device link and app authorize pages; the
  connectors tab gets its description; the composer permission menu is redesigned (larger icons,
  key caps, one-line descriptions, effort on one row) and composer menus open above their trigger;
  config forms save with an optional list left empty, stop showing stale server issues on edited
  fields and keep browsers from autofilling secret fields; the org config comparison reads as field
  names and values, and its reset is "Clear org config"; no switch divider before a conversation's
  first message; a delivered file ends the process block so later steps start a new one.
- Updated dependencies [df1eca8]
  - @capybara-hq/kernel@0.1.0-rc.125

## 0.1.0-rc.152

### Patch Changes

- 816eb71: Pin the preinstalled plugins to the releases with admin-facing localized descriptions
  (plugins#378), and move the marketplace and device-docker build refs to that plugins commit.
- a486928: Configure conversation sandboxes by default in Docker Compose and log unconfigured optional preinstalled extensions at info level.
- Updated dependencies [5770323]
- Updated dependencies [d9d7935]
- Updated dependencies [88a420d]
- Updated dependencies [816eb71]
- Updated dependencies [279c500]
- Updated dependencies [a486928]
- Updated dependencies [f03ceab]
- Updated dependencies [0768c21]
- Updated dependencies [3179f31]
- Updated dependencies [e01f219]
  - @capybara-hq/kernel@0.1.0-rc.124

## 0.1.0-rc.151

### Patch Changes

- a4bcdc0: Pin device-local rc.16, which drops the retired local device retirement proof.
- Updated dependencies [a4bcdc0]
  - @capybara-hq/kernel@0.1.0-rc.123

## 0.1.0-rc.150

### Patch Changes

- daad799: Use current device sandbox settings in configuration, stored policy, and the org settings API.
  Reject unknown startup keys through ordinary config validation and retain the validated permission
  publication barrier and transactional revocation.
  
  The database migration preserves restrictions from stored permission settings and inherited
  device allowlists before the current readers start.
- be24e4e: Remove the release-candidate permission cutover commands and their kernel entry points.
- Updated dependencies [84628a3]
- Updated dependencies [1d72888]
- Updated dependencies [6e3f0ce]
- Updated dependencies [b2abd56]
- Updated dependencies [d4253c8]
- Updated dependencies [daad799]
- Updated dependencies [be24e4e]
  - @capybara-hq/kernel@0.1.0-rc.122

## 0.1.0-rc.149

### Patch Changes

- ddd67c1: `docker/compose.yaml`: api and gateway join the internal `sandbox` network with worker. Every kernel
  role calls the sandbox provider, and without it the browser live view (`/device/stream`) never
  opened. `sandbox-proxy` stays unpublished and allowlisted, and web still cannot reach it.

## 0.1.0-rc.148

### Patch Changes

- Updated dependencies [d516b5e]
  - @capybara-hq/kernel@0.1.0-rc.121

## 0.1.0-rc.147

### Patch Changes

- 79c3018: Pin device-local rc.15 so an owner can verify the durable receipt for a quarantined local device.
- Updated dependencies [79c3018]
  - @capybara-hq/kernel@0.1.0-rc.120

## 0.1.0-rc.146

### Patch Changes

- Updated dependencies [084aad8]
  - @capybara-hq/kernel@0.1.0-rc.119

## 0.1.0-rc.145

### Minor Changes

- 4816975: Plugins can draw project cards (maintainer decision 2026-11-29): ObjectCard takes a short code as
  its mark (`avatar={{ text: "ACC" }}`), a `progress` line and `members` (a new AvatarStack: people
  circles, agent squares with presets, `+N` past max), and its phone row keeps attention chips and
  the whole state after the text column. Board columns share the board's width down to 240, so four
  fit the content width. A compact detail title may take two lines. `@capybara-hq/plugin-client`
  forwards ObjectCard, CardGrid, AvatarStack, Disclosure, Card, TextLink and StatusMark, and widens
  Avatar and PrincipalPicker avatars to presets, Badge to `fail`, ListPage to `scope`, header
  buttons to an icon and DetailPage's loading shapes.

### Patch Changes

- 54e3bef: Use a file from the Files detail menu in a new conversation. The composer attaches the existing
  library file by reference.
- Updated dependencies [deb5324]
- Updated dependencies [17deb8e]
- Updated dependencies [8aa8cb2]
- Updated dependencies [acf56b7]
- Updated dependencies [d99b8e5]
  - @capybara-hq/kernel@0.1.0-rc.118

## 0.1.0-rc.144

### Patch Changes

- 2006bc7: Composer menu rows share one 32 px lead column (a file's type badge no longer sticks out), the
  active row's connector mark keeps its tile, and an in-box Callout's sentence is centred on its
  button.
- 67a4c60: Devices: an instance its provider reports gone is now destroyed with confirmation, and that
  destruction recorded, before it is rebuilt (a limits recreate records its destroy too). A revoked
  background start on the old instance then settles instead of quarantining the device with
  `device.recreate_required`. A device that a retirement obligation blocks now says so in the device
  view (`retirement`), on the web ("Needs attention" with what helps) and in the Platform tool. The
  tool text of that refusal also says that attachments can still be read with Read and file_id.
- 9a65708: Workspace navigation (option B): the sidebar reads 新会话 · 智能体 · 技能 · 连接器 · 自动化 · the
  org's primary plugin pages · 更多. Skills and Connectors are one entry opening a page with the two
  as header tabs; Files moves into More, which now lists the org's plugin pages first, then one
  separator, then Files, Devices, Channels, Plugins, Extensions, Evals & runs and Organization
  settings. The compact drawer and the rail follow the same order.
- 6528bb1: Page heads: the path row now follows navigation. Every page the sidebar reaches directly (its
  items, the 更多 menu, 个人设置, the admin console's nav, extension pages it opens), their tabs and
  their settings sub-pages draw no path row; pages opened from inside a page keep it
  (`PageLevelContext`). An extension page's path starts with its own name instead of 扩展页, a project
  opened from 项目 reads `capybara / 项目 / <project>`, and personal pages are named 个人设置
  instead of `~`.
- Updated dependencies [a32cd64]
- Updated dependencies [8f54d57]
- Updated dependencies [67a4c60]
- Updated dependencies [216d868]
- Updated dependencies [9480909]
- Updated dependencies [a8604f0]
  - @capybara-hq/kernel@0.1.0-rc.117

## 0.1.0-rc.143

### Patch Changes

- 84fb1df: Desktop shell: the band search field opens the command palette again. It now renders after the
  content column, so the paper gutter and head drag fillers no longer cover it (#1120).
- af0ec96: Composer frame: one even `space.2` inset (the field is the box; ＋, send, the attachment strip and
  the text no longer pulled into its padding), and from 600 with a fine pointer the place (device and
  project) moves out of the input into a `hover` tray above it, which the field overlaps; the pickers
  lose the "/" separator and get a pill ground only on hover. On touch, send is concentric with the
  pill's round end. The UI part `composer` (and its `aria-busy`) is now the field, the box: the place
  tray and the open menu sit outside it, in the frame.
- 12a20da: Web: an extension embed (such as the browser panel) no longer flashes white when it opens in the
  dark theme. The frame stays hidden until its document has loaded and no longer inherits the dark
  color scheme, so the browser keeps the embed's canvas transparent instead of painting it light.
- c94a643: A message may carry `tokens` (connectors, connector resources, library files, project files,
  conversations), each marked in `text` with U+FFFC, beside the older reference fields (not both).
  The kernel resolves them as the sender before writing: each marker becomes an English placeholder
  (`[connector: Slack]`, `[resource: … from …]`, `[file: …]`, `[project file: …]`,
  `[conversation: …]`), a named connector adds a mention block (a connector of at most 20 tools
  records its tool keys, loaded from that message by steps that run with tool search), and
  `payload.inline` / `payload.connectorMentions` record them. Every file block, uploads included, is
  now preceded by a `[file: <name>]` line, which conversation bubbles never show, and a resource block
  says "from the connector". New refusals: `conversation.connector_unavailable`
  (`not_found`, `needs_config`, `not_offered`) and `connector.resource_unreadable` (`ui_template`,
  `empty`), with zh / en copy.
- 4894752: The composer switches to inline tokens: everything picked through `/` or `@` (a skill, a
  connector, a connector resource, a library file, a conversation) and ＋ 项目文件 picks stand in the
  sentence as tokens, while uploads stay cards. `@` lists the agent's connectors first (→ opens a
  connector's resources), then files and conversations; ＋ loses 连接器资源 and its connector rows
  insert a token. At most one skill per message. A message goes out as `text` with one U+FFFC per
  token and its `tokens`; a refusal marks the token and offers 移除. Bubbles draw a message's tokens
  from `payload.inline`, the skill chip first. The design adds `openTrigger` / `setTriggerQuery` to
  the editor's handle and a `@capybara-hq/design/testing` entry with the editor's test drivers;
  `FileDrop` leaves a paste a child already took alone.
  A sent bubble's conversation token links to its conversation and a library file token opens the
  file; a connector prompt picked mid-sentence goes where its `/` stood.
- a0e1dfd: Page heads: a head whose tabs are routes stands at its first tab's level on every tab, so a tab's
  own route (such as the admin 模板, 市场 or 待确认 tabs) no longer shows a path row its sibling tabs
  do not (`headPath`). Path segments are now place names (管理后台 / 连接器 / 模板) instead of URL
  slugs. In the desktop shell the strip above a first-level page's title drags the window too.
- 3702282: Pin file-preview rc.5: the file previewer paints no ground of its own before the host's `init`, so
  it no longer flashes white in the dark theme.
- 588cfd2: Prompt suggestions share the prompt cache with the run again: tool definitions read back for a
  rebuilt request keep the key order they were sent with (`tool_specs.spec_text`, migration 0201;
  jsonb had reordered the input schemas, so every suggestion re-wrote the whole history), and the
  suggestion's usage event keeps the provider's per-lifetime cache write split.
- aa0371c: Toasts in the desktop shell start below the window's top row (the rail form's start band, the
  caption buttons' end band, the full sidebar's brand row) instead of lying over it, and a toast
  equal to one already shown folds into it (its timer starts over) instead of stacking a second one.
- Updated dependencies [b41536f]
- Updated dependencies [7651f27]
- Updated dependencies [3b6a67c]
- Updated dependencies [c94a643]
- Updated dependencies [87a51b6]
- Updated dependencies [40cf427]
- Updated dependencies [4ee14be]
- Updated dependencies [ecfef5f]
- Updated dependencies [9ed473c]
- Updated dependencies [3702282]
- Updated dependencies [901b2ed]
- Updated dependencies [588cfd2]
  - @capybara-hq/kernel@0.1.0-rc.116

## 0.1.0-rc.142

### Patch Changes

- 0b25581: Pin bailian rc.15, deepseek rc.14 and openai-compatible rc.16: a `toolChoice: "none"` request (the
  in-context summary and the step-limit wrap-up) no longer drops the tool definitions on DashScope
  and DeepSeek, so it reads the conversation's prompt cache instead of rewriting it in full.
- 6992dd1: A `compaction` model purpose: a platform or org admin can map a cheaper summary model for
  compaction (kind `chat`); an unmapped or unusable mapping falls back to the conversation's model.
  With a compaction model, idle compaction gains a transcript mode that does not need a warm cache:
  it runs after `idleDelayMinutes` of inactivity (default 30). Cache mode keeps its timing from the
  cache and has no delay field.
  
  Data residency: with a compaction model, the conversation transcript is sent to that model's
  provider, not the conversation model's. Choose a provider the deployment may send it to.
  
  Measured transcript recall of the compaction model (idle spec quality gate, 20 seeded
  conversations): `qwen4-max` 97.1%, `qwen3.8-flash` 90.0%, `deepseek-flash` 87.5%,
  `claude-haiku-5-5` 81.3%, `deepseek-v4-pro` 80.4%, `claude-sonnet-5-5` 73.8%. OpenAI `gpt-5-nano`
  keeps only 19.6% (8/20 constraints) and is unsuitable as a compaction model.
- Updated dependencies [0b25581]
- Updated dependencies [6992dd1]
  - @capybara-hq/kernel@0.1.0-rc.115

## 0.1.0-rc.141

### Minor Changes

- 5743a33: Browser access to a granted loopback port: the kernel's loopback grants, the approval card for a
  local port and the patched sandbox proxy ship in the images.

### Patch Changes

- Updated dependencies [1f54362]
  - @capybara-hq/kernel@0.1.0-rc.114

## 0.1.0-rc.140

### Patch Changes

- c36595e: Acceptance rules move from the personal page `/account/automations` into a 接收规则 / Acceptance
  rules sheet on the automations page (`/automations?rules=1`), opened from the page head while a
  source directs events to you; acceptance automations carry the same tag in the list, and the
  rules' copy is neutral about the source.
- 9d1f819: A new conversation with a device project picked lists that project's skills in the `/` menu (as
  last read in one of your conversations, without asking the device), and its first message can
  invoke one; a bound conversation whose first run has not read the project yet does the same.
- Updated dependencies [9d1f819]
  - @capybara-hq/kernel@0.1.0-rc.113

## 0.1.0-rc.139

### Patch Changes

- 0cd9067: The process block's planning row draws the capybara at 21 × 15 (1.5 CSS px per art pixel),
  between the 28 × 20 that was too big and the 14 × 10 that was too small beside the rail's icons.

## 0.1.0-rc.138

### Patch Changes

- 277e995: The composer's `@` menu lists your own conversations under 会话, and a picked one is sent with the message as a referenced conversation and shown on the bubble as a link.
- 87d22ce: Light cards step toward the middle (layered shell rule 3): `panel` `#F9F8F5`, `panel-2` `#FBFAF8`,
  light `fail` `#C42E28`; menus, dialogs, sheets, the palette, tooltips and toasts sit on `raised`; a
  new `field` token (white in light, clear in dark) grounds inputs, selects, textareas, steppers, the
  segmented track and checkbox / radio boxes. The theme token report gains `field` and the new
  contrast and separation pairs. A theme scheme that recolours `panel` without naming `field` keeps
  clear fields (`themeSchemeFallbacks`, used by `mergeThemeSchemes` and the kernel's theme stylesheet).
- 23d3e04: `ctx.inbox.post` takes `title` and `body` as a single string or as `{ zh, en }` (like action
  labels); a bilingual text is stored as given (migration 0197) and the inbox, the push preview and
  the Platform tool's dismiss confirmation show it in the reader's language. The acceptance
  automation's prompt now states the mechanism for any directed event instead of "this work was
  assigned to you"; migration 0198 updates unedited acceptance prompts.
- Updated dependencies [45f62d4]
- Updated dependencies [87d22ce]
- Updated dependencies [23d3e04]
- Updated dependencies [b0a9f97]
  - @capybara-hq/kernel@0.1.0-rc.112

## 0.1.0-rc.137

### Patch Changes

- b43b201: A client component in `conversation.properties.section` that renders nothing (returns `null`)
  no longer leaves an empty titled section: the host draws the section only while the component
  renders a node, checked after every commit before paint. A component panel whose component
  renders nothing shows the panel's empty state instead of a blank pane. Design: `PropertySection`
  takes `hideWhenEmpty`, `RightPanel` takes `emptyText`.
- Updated dependencies [b217214]
- Updated dependencies [1f75908]
  - @capybara-hq/kernel@0.1.0-rc.111

## 0.1.0-rc.136

### Patch Changes

- bf47be9: Idle compaction: a conversation that goes quiet is compacted in the background from the prompt cache
  before the cache expires, so the next message neither waits for a compaction nor re-reads the long
  context at full price. Three settings (platform and org): `idleEnabled`, `idleMinTokensFloor` and
  `idleMinWindowRatio`; a person can opt out with a personal preference. It is on by default
  (`idleEnabled`), but it does not fire in the default config: it runs only where a model's cache
  lasts at least 30 minutes and its in-context summary is gated, which with the default
  `promptCache.longTtl: false` is no model today. Turning on the long cache tier (Sonnet, Qwen4-max)
  enables it and costs every cache write the long tier's price (Anthropic about 2× instead of 1.25× of
  input). Gating an OpenAI model waits for OpenAI credits.
- Updated dependencies [bf47be9]
  - @capybara-hq/kernel@0.1.0-rc.110

## 0.1.0-rc.135

### Patch Changes

- 14e987a: Directed events and acceptance (collaboration spec §4.4): an extension's directed event (work
  assigned to a member and their agent) follows the member's acceptance rule for its source, else
  the org's `automations.directedDefault` (default `auto`). `auto` makes the member's acceptance
  automation once (subject mode, no grants, asks the member on anything outside them) and runs the
  work; `confirm` posts a work offer to the member's inbox (accept runs it, decline tells whoever
  assigned it; an offer left unanswered for seven days expires and the trigger event sweep closes
  it); `off` runs nothing. Members set their rules on `/account/automations` (`GET`/`PUT
  automations/acceptance`, Platform operations `automations.acceptance-get`/`-set`); offers are
  accepted or declined only by the member on the web (`POST automations/offers/:id/accept|decline`).
  Directed events stored before this release are dispatched again by migration 0194.
- 0a86a3c: Add personal inbox items (collaboration spec §4.9). Extensions with `permissions.inbox` post
  items for one member with `ctx.inbox.post` (title, body, a link to their own `/p/<plugin>/` pages,
  up to three buttons naming their UI actions, an expiry, an optional dedupe key) and close them with
  `ctx.inbox.resolve`. The kernel stores them in `inbox_items` (migration 0192), lists them in the
  person's inbox only, calls a button's UI action as the person who clicks
  (`POST /orgs/:orgId/inbox/items/:id/actions/:actionId`) and resolves the item, or dismisses it
  (`POST …/dismiss`, also the Platform operation `inbox.item-dismiss`). New items push under the new
  category `inbox`. A trigger event stopped at the chain depth now posts a kernel item to the owner
  of the chain's last automation. The review shows `permissions.inbox` (blocking, not sensitive),
  `capybara-plugin check` reports `perm-inbox`, and the `fake-trigger-source` fixture gains
  `ctx.inbox` and an `org.page` view with a recording UI action.
  
  `ctx.triggers.causeOf(call)` returns a handle (24 hours, bound to the call's org and run and to the
  extension; table `trigger_cause_handles`, migration 0193) that a `ctx.queue` job passes as
  `emit({ cause: { handle } })`, so a queued event keeps the call's chain depth and self-trigger
  check. The trigger event sweep no longer flushes a window the dispatcher just opened, backs off
  re-owing a lost window and gives up after a day, deletes expired handles, and deletes inbox items
  closed or past their expiry more than `inbox.retentionDays` (new platform config, default 30) ago.
  
  `ctx.agents.usableBy`, `ctx.conversations.bySubject` and `ctx.people.get / search` give pages
  read-only org facts, each behind its own permission (`permissions.agents: { read: true }`,
  `permissions.conversations: { subjects: true }`, `permissions.people: { read: true }`; blocking,
  not sensitive). `usableBy` lists the agents an active member may use; `bySubject` returns the
  metadata (state from the latest run, never content) of the live conversations of the extension's
  own subjects; `people` returns members' names and avatars (at most 200 ids per `get`, `search`
  limit 50), never email. A call needs the extension enabled in the org (`CtxReadError`
  `org_disabled`). `capybara-plugin check` reports `perm-agents`, `perm-conversations` and
  `perm-people`.
- Updated dependencies [14e987a]
- Updated dependencies [0a86a3c]
- Updated dependencies [f1a8d71]
  - @capybara-hq/kernel@0.1.0-rc.109

## 0.1.0-rc.134

### Patch Changes

- 34d7dab: Composer menus phase B: the composer's top strip holds the device and project pickers (one
  「device / project」 sheet on phones, the project picker disabled while its projects load), the
  control row carries ＋, the mode menu, the model with its effort and send, and the @ menu lists
  library files (最近文件 / 匹配的文件) with 文件库 in the ＋ menu.

## 0.1.0-rc.133

### Patch Changes

- 73516ef: Pin the model provider plugins that declare prompt cache support (anthropic, ark, bailian,
  deepseek, openai, openai-compatible) and the plugins marketplace commit they were released from.
- Updated dependencies [73516ef]
  - @capybara-hq/kernel@0.1.0-rc.108

## 0.1.0-rc.132

### Patch Changes

- 4c7d149: File library: files belong to the person and conversations refer to them; bytes are per-org blobs
  deduplicated by sha256 and shared by files and shares (no more copies per share). A new Files page
  (`/files`, nav 文件) lists the person's uploads and agent deliveries with a preview, details,
  share, download, delete and upload; the conversation's file panel links to it. A daily blob sweep
  frees bytes nothing refers to (deleted files keep their bytes for `files.deletedRetentionDays`,
  default 30), and a one-off hashing job merges migrated duplicates. The Platform tool gains
  `files.list`, `files.get`, `files.usage`, `files.delete` (handoff to the Files page) and
  `files.add` (a conversation file into the library).
- efaf3e7: Compaction summaries reuse the prompt cache: every compaction first summarizes from the
  conversation's last request (its cached prefix) plus a summary instruction, for models that pass
  the in-context quality gate, and otherwise summarizes the transcript as before;
  `compaction_summary.method` records which path ran.
- 19b28a9: Org admins put plugin pages in the primary navigation: the sidebar and the compact drawer take
  `primaryExtensions` (after the built-in entries), the web places each page by the admin's saved
  choice, else the plugin's `nav` suggestion (at most 3 primary), and the organization settings get a
  Navigation page (导航) to choose. Component queries show their own error messages
  (`errors.ui.query_*`).
- 6332845: Full plugin pages contract: `ctx.ui.query`, the `usePluginQuery`, `usePageParams` and
  `useNavigate` hooks, `frame` / `nav` on `org.page` components, the `params` prop of `org.page`,
  new `UI_LIMITS` for queries and page params, and fake-host support in `/testing`.
  
  `@capybara-hq/plugin-client` forwards the page templates (`ListPage`, `DetailPage`, `FormPage`,
  `FormSection`, `SettingsPage`, `ActionRow`), data components (`DataTable`, `CellTitle`, `ItemList`,
  `ItemListItem`, `Markdown`, `EmptyState`, `Avatar`, `PersonName`, `FilterChip`), inputs (`Input`,
  `Textarea`, `Field`, `Tabs`, `Segmented`, `PrincipalPicker`), overlays (`Dialog`, `DangerConfirm`,
  `Sheet`, `Menu`, `Popover`) and `Board`, with behaving stand-ins in `/testing`; the web host
  prepends its scope crumbs to a forwarded template's `header.path`. The density of `Select`,
  `Input`, `Segmented` and `FilterChip` is typed as the design's own steps.
  
  The web renders full plugin pages: an `org.page` component with `frame: "page"` draws its page on
  `/p/<plugin>/<id>` without the host's DetailPage and must render exactly one forwarded template
  (dev and tests throw, production logs once); its params come from the query string (2 048 bytes),
  `useNavigate` changes them or opens another page of the plugin or a conversation, and
  `usePluginQuery` reads through the query cache, refetched on `ctx.ui.invalidate` and an action's
  `invalidate`. The host drops links in forwarded components other than same-origin paths and
  http(s) URLs. The contributions list names a component page's `frame`. The `/testing` DataTable
  stand-in draws `empty` / `noResults` and its `state`.
- 48e8860: Add the `promptCache.longTtl` setting to the platform and org settings.
- a5b4a02: Ask for the long prompt cache tier per request when `promptCache.longTtl` is on, record it in the
  model call and replay it with zero drift.
- Updated dependencies [d3e9ad6]
- Updated dependencies [5aaf693]
- Updated dependencies [efaf3e7]
- Updated dependencies [ca30a43]
- Updated dependencies [6332845]
- Updated dependencies [48e8860]
- Updated dependencies [a5b4a02]
  - @capybara-hq/kernel@0.1.0-rc.107

## 0.1.0-rc.131

### Patch Changes

- 5937a95: Scheduled tasks are renamed to automations in the kernel, with no change in behavior. Migration
  0188 renames the tables (`automations`, `automation_runs`, `automation_grants`) and rewrites the
  stored values that name the feature. The HTTP API moves to `/api/v1/orgs/:orgId/automations`, the
  builtin tools become `AutomationCreate`, `AutomationUpdate`, `AutomationList`,
  `AutomationTargets` and `AutomationDelete`, the Platform operations `automations.*`, the error
  codes and audit actions `automation.*`, the roles `automations.use` / `automations.manage`, the
  org settings group `automations`, the push category `automations` and the inbox kind
  `automation_attention`. The kernel config group `schedules.*` becomes `automations.*`: a
  deployment that sets `CAPYBARA_SCHEDULES__*` must rename those variables to
  `CAPYBARA_AUTOMATIONS__*`, and rename the `schedules` group in its config file and in Nacos too:
  the kernel refuses to start while the old key is present. Stop old replicas before migrating
  (0188 cannot run beside them); `sched-fire` and `sched-settle` jobs already in Redis are dropped
  and the ticks they carried are lost (pending runs settle when the automation next fires; a `once`
  automation may stay pending). See the upgrade guide.
- 92469e2: The composer's ＋, `/` and `@` menus replace the command palette, and 项目文件 references files of the
  conversation's device project as chips sent with the message.
- Updated dependencies [5937a95]
- Updated dependencies [92469e2]
- Updated dependencies [995fd1d]
- Updated dependencies [72d4c06]
  - @capybara-hq/kernel@0.1.0-rc.106

## 0.1.0-rc.130

### Patch Changes

- d05a120: A connector created from a template takes its default slug even when a loaded extension has the
  same name: re-creating the Slack connector is `slack` again, not `slack_2`. Connector tools are
  `mcp__<slug>__<tool>` and extension tools `plugin__<plugin>__<tool>`, so the names never meet; an
  explicit slug already worked this way.
- e0a95f0: Layered shell: from 600 up the sidebar and gutters sit on a ground and the page, the conversation
  and the right panel are paper on it (inset, rounded, no border or shadow), told apart by colour
  alone. The status bar is gone: the run state is announced to screen readers, round and elapsed
  time are in the properties panel's Context section, the context used is a small meter beside the
  composer's send button, and version and time zone are the account menu's last line. First-level
  pages draw no path row, the org switcher shows the org's name only, and the admin context is one
  row with its way back. Compact is unchanged.
- 252bdfa: A manual compaction (`/compact`) now summarizes every turn before the latest one, whatever
  `keepRecentTurns` says, and inside the latest turn keeps verbatim only the most recent tool pairs
  that fit about a fifth of the model's context window. It records `compaction_skipped` (reason
  `nothing_to_summarize`) only when nothing precedes the kept tail; the web divider reads "Nothing to
  compact · the conversation is still short". Automatic and reactive compaction are unchanged.
- a17f265: The `/` menu shows a project skill by its bare name, tagged "project" like a plugin's skill, and a
  typed `/<name>` no other skill has invokes the project's skill.
- 6c9f1d6: Native shells finish connector OAuth and login-method linking in the system browser: the connect
  and link starts take `handoff: { returnScheme? }` and answer a single-use handoff URL; the web page
  `/handoff/<ticket>` redeems it in the person's signed-in browser (`POST /api/v1/auth/handoffs/redeem`)
  and the flow comes back to `/handoff/done`, which links back into the app.
- 2fbe6d2: A watched wait (a tool watching something, such as a browser wait with a condition) reads 正在等待 / Waiting instead of "waiting for your answer".
- Updated dependencies [d05a120]
- Updated dependencies [252bdfa]
- Updated dependencies [6bab73b]
- Updated dependencies [6c9f1d6]
- Updated dependencies [2fbe6d2]
  - @capybara-hq/kernel@0.1.0-rc.105

## 0.1.0-rc.129

### Patch Changes

- c4311d1: After a run that failed or was stopped, the next request tells the model, at that run's place in
  history, that the run ended before it finished and why (a neutral category of the recorded reason,
  never the raw provider text; new `run_outcome_note` drift reason). The compaction summary's framing
  now says plainly that the earlier conversation was compacted into it. A manual compaction with
  nothing to summarize records `compaction_skipped`, and one whose model or attachment storage is
  unavailable records `compaction_failed`. The thread draws one divider per manual compaction and no
  run row for it (compacted, nothing to compact, failed, stopped), a divider for a person's model
  switch, and one line for a sub-agent that hands back a report and then finishes.
- Updated dependencies [c4311d1]
  - @capybara-hq/kernel@0.1.0-rc.104

## 0.1.0-rc.128

### Patch Changes

- a169b0f: Pin the model provider bootstrap plugins with the prompt-cache fixes (plugins#304): bailian
  0.1.0-rc.13 (the history is cached, not only the system prompt), ark 0.1.0-rc.14 and
  openai-compatible 0.1.0-rc.14 (implicit cache reported per model, a per-conversation
  `prompt_cache_key`, qwen dialect cache markers), openai 0.1.0-rc.14 (`prompt_cache_key` per org and
  system prompt); device-docker 0.1.0-rc.35 (docs only, listed at the same marketplace commit); and
  the plugins marketplace commit with the compose sandbox image build contexts to 87ca221.
- 3e0c357: The process block's planning row draws the capybara at 14 × 10 (one CSS pixel per art pixel),
  no larger than the rail's other marks; it no longer shows while calls of a parallel step are still
  queued, waiting or running (a sibling's result or an approval record ended the step too early);
  and a running `Platform` row names its operation instead of just "call".
- e948833: Live tool rows open by themselves: a streaming `Write` / `Edit` diff, an `Agent` prompt, a generic
  tool's input and a running call whose output grows show their detail without a click and follow
  its tail; when the call ends, a row the person never toggled folds back, a toggled row keeps the
  person's choice. Every tool detail box (finished and live diffs, outputs, the IN command and
  inputs, the trajectory view's IN / OUT blocks) is one compact viewport of about twelve lines that
  scrolls, with an expand control (展开 / 收起) to a tall cap when its content overflows.
- Updated dependencies [d7fd2a8]
- Updated dependencies [7e996c8]
- Updated dependencies [a169b0f]
- Updated dependencies [2f6bb23]
  - @capybara-hq/kernel@0.1.0-rc.103

## 0.1.0-rc.127

### Patch Changes

- f060da3: Conversation page polish: a sub-agent's input is labelled 提示词 / Prompt (no longer 任务, which
  reads as a background task) in its panel and in the agent map's detail, and the agent map detail's
  后台任务 section says 暂无后台任务 / No background tasks when opened with none.
- 3aad176: A model step cut off at the output token limit no longer ends the run as completed: request
  building tells the model right after the cut-off reply that it was truncated and an unfinished
  tool call did not run, and the run gets another step. After three truncated steps in a row the run
  ends with the new reason `max_output`; the web shows runs that ended at a limit with a warning
  instead of "Done" (#951).
- 06a0200: Pin the todo bootstrap plugin to 0.1.0-rc.15, which records the pinned card's badge (`card.badge`,
  plugins#293) so a finished process block head keeps its "待办 n/m" summary after a reload (#928), and
  device-local to 0.1.0-rc.13 (the version that commit lists), and the plugins marketplace commit with the compose sandbox image build context to ff7f845.
- 3c190bc: The conversation's process block reads calmly while a run is live: spinners only in the block's
  head and on each of several concurrent command rows, rail nodes keep their kind icon, a parallel
  command group says "Running 2 commands · 0 done", the head names commands by their description,
  live thinking shows its last three lines as rendered Markdown and collapses when it ends,
  narration renders its Markdown, Bash rows show only their description (the command and exit code
  move into the detail, a non-zero exit stays on the row), the planning capybara is the rail's last
  row instead of a line under the block, and the fold row's chevron lines up with the rail.
- Updated dependencies [3aad176]
- Updated dependencies [06a0200]
- Updated dependencies [803bcc4]
  - @capybara-hq/kernel@0.1.0-rc.102

## 0.1.0-rc.126

### Patch Changes

- 9615f3c: A streaming `Write` from a model that sends `content` before `file_path` now gets a live diff: the
  kernel guesses the file from the conversation's recent unchanged files, the row marks the path as a
  guess until the path confirms it, and a wrong guess is withdrawn at once. `Write`'s `file_path`
  description asks for the path first, and each streamed `Write` logs its input order.
- Updated dependencies [9615f3c]
  - @capybara-hq/kernel@0.1.0-rc.101

## 0.1.0-rc.125

### Patch Changes

- 7238964: Watched input waits (plugins#207, browser long waits spec): an extension tool's `InputRequired`
  may carry `watch: { deadlineMs }` and its registration a watcher (`ctx.tools.register(spec,
  handler, { watch })`, `ToolWatcher`). The kernel parks the run as a question (no model turns, no
  worker held) and polls the watcher every 10 s on the new `cap-kernel-tool-watch` queue; a settle
  wakes the question (new status and card state `woken`), and `ctx.resume.outcome` tells the handler
  how the round ended (`answered` / `woken` / `expired`). `ctx.deviceAccess.request` gains
  `ifRunning` (`DeviceAccessError` `not_running`), forced for watchers, which never resume or start
  anything. New config `tools.watchConcurrency` and `tools.maxWatchedWaitsPerAccount`; a watched
  wait skipped by a message reads `WAIT_SKIPPED_TEXT`; the web draws a wait card with one end button.
  The testing package gains the `fake-watch` fixture.
- 4ccde8f: Deleting a conversation now tells its device's services right away: the kernel owes a
  conversation-deleted notice in the deleting transaction and delivers it to every running extension
  service of the device (an offline device gets it once it is back; a stopped service once it runs
  again within the restore window). The SDK's device service protocol gains the notice
  (`encodeConversationDeleted`, `parseConversationDeleted`) and `DEVICE_SERVICE_RESTORE_MAX_AGE_MS`,
  the window within which a service may restore saved state. The browser plugin uses it to close a
  deleted conversation's tabs at once.
- Updated dependencies [7238964]
- Updated dependencies [18cce4b]
- Updated dependencies [4ccde8f]
  - @capybara-hq/kernel@0.1.0-rc.100

## 0.1.0-rc.124

### Patch Changes

- 77170f1: Marketplace manifest, archive and git downloads retry transient failures (a connection error or HTTP
  502 / 503 / 504, three tries with backoff) and their errors name the URL, the upstream status and, for
  a connection failure, the `net.httpsProxy` setting (core#886).
- 00a3e35: A sandboxed `Bash` result blocked at the address layer now carries one instruction about running
  outside the sandbox: the kernel's private-address network note replaces the trailing `[sandbox]`
  line when it says how to retry escalated (or why that is not possible), and the line keeps only its
  retry part when the note states just the fact; without a network note the line is unchanged.
  `Grep` and `Glob` also skip `.cache` directories while walking (a docker device's HOME is the
  workspace); a path passed explicitly is still searched.
- 47275d2: Bootstrap pins device-docker 0.1.0-rc.34 (plugins 1f142e1): an instance's egress proxy is replaced
  when its image id differs from the configured image's, so a rebuilt image under the same tag reaches
  existing instances on resume or next use.
- af68d0f: Pin the model provider bootstrap plugins that stream tool call input (anthropic 0.1.0-rc.11, openai
  0.1.0-rc.13, openai-compatible 0.1.0-rc.13, ark 0.1.0-rc.13, deepseek 0.1.0-rc.12, bailian 0.1.0-rc.12:
  `tool_call_start` / `tool_call_delta`, plugins#279), todo 0.1.0-rc.14 (pinned card, plugins#280) and the
  plugins marketplace commit with the compose sandbox image build context to 8a89f4b.
- 7dbb9b4: `ToolResult.card.badge` (pinned cards only, at most `CARD_BADGE_MAX` = 32 characters): the card's state as its view's badge, recorded on `tool_result.card` (display only). A finished process head shows the pinned summary ("Todos 3/5") after a reload from it, without reading the card's view. A running process head now times the run from `run_started` (its working time, waits for a person left out, as the status bar counts it) on the run's latest block only.
- d5675a5: The process block's rail is sectioned by the todo item that was current when each step ran (a
  done item's section starts closed), long rails mount only the rows near the viewport instead of
  paging 200 steps at a time, and a used or expired device code and an ended sub-agent wait fold
  into the rail as one line instead of staying below the block.
- 27547aa: Streaming tool rows show no key argument until the tool's path has parsed (a Write that streams its content first no longer shows the content), the process head follows a streaming call's label, and an Edit that is still writing `old_string` shows its size only.
- Updated dependencies [523c1fb]
- Updated dependencies [77170f1]
- Updated dependencies [00a3e35]
- Updated dependencies [47275d2]
- Updated dependencies [af68d0f]
- Updated dependencies [7dbb9b4]
  - @capybara-hq/kernel@0.1.0-rc.99

## 0.1.0-rc.123

### Patch Changes

- 7ff5147: The conversation thread draws a run's process as one block (conversation process blocks spec):
  thinking, narration and tool calls on a rail with kind icons, open while the run goes (its last
  four steps) and closed once it finishes, with the pinned todo card under the head; handoffs are one
  list of pending actions, then files and output cards, then the answer. Sub-agent transcripts and
  the sub-agent panel draw the same blocks.
- ace1b2b: Streaming tool input (spec 2026-11-26): the kernel forwards a provider's `tool_call_start` /
  `tool_call_delta` as display-only `tool_start` / `tool_input` stream deltas and keeps them in the live
  draft (`tools`, capped at 512 KiB per step); every stream event re-arms the idle watchdog, so a long
  tool call no longer times out. For a builtin `Write` over a file the conversation already read
  unchanged, the kernel reads a display-only base (`tool_base`) through a new `write_base` kernel read
  that never wakes a device. Tool info returns each tool's `inputView`. `@capybara-hq/testing` gains
  `checkToolStream` in the model conformance suite; model-fake streams every tool call's input and adds
  the `streamtool:<ms>:<name>:<json>` directive.
- 76af792: The conversation page shows a tool call while the model writes it (spec 2026-11-26): a streaming
  row (「生成中」 with lines and size) appears as soon as the call starts, `Write` streams as a live
  diff against the file's current content (or a numbered preview for a new or unread file), `Edit` as a
  live diff, `Bash` as its growing command, and the logged row replaces it in place.
- Updated dependencies [ba80ae7]
- Updated dependencies [ace1b2b]
  - @capybara-hq/kernel@0.1.0-rc.98

## 0.1.0-rc.122

### Patch Changes

- 6f19220: Step 3 of the runtime change for #907: `SANDBOX_RUNTIME_SOURCE.files` is the current
  `native-files.py` again (it answers `NOT_REGULAR_FILE` for a FIFO, device or other special file)
  and the staged copy is gone; `accepted` keeps the earlier helper's digest for one revision so
  device containers made from an earlier device-docker image stay available until they are
  recreated. The bootstrap manifest pins device-docker 0.1.0-rc.33 at plugins 5cb8d1f (the restaged
  image), the compose sandbox build contexts follow, and capybara-device's docker mode pins the
  sandbox image 0.1.0-rc.33.
- Updated dependencies [6f19220]
  - @capybara-hq/kernel@0.1.0-rc.97

## 0.1.0-rc.121

### Patch Changes

- bc6d7b1: A device provider's own `ToolError` answer is a definite outcome, not an unknown one (#903): a read
  (`readFile`, `stat`, `list`, `scan`) answered with any `ToolError`, and an effectful operation
  answered with an ordinary one (`kind: "error"`) on its first dispatch, complete their recorded
  intent with the failure and reach the model as the provider wrote them; the same identity replays
  that answer. A transport loss, an `unavailable` answer to an effectful operation and any answer to
  a reconciled effectful operation stay unknown. A background start answered with a `ToolError` is
  refused with the kernel's reason.
- Updated dependencies [bd6dd67]
- Updated dependencies [bc6d7b1]
  - @capybara-hq/kernel@0.1.0-rc.96

## 0.1.0-rc.120

### Patch Changes

- 98658ac: Pin the device-docker bootstrap plugin to 0.1.0-rc.31 (rebuilds a missing or stale egress proxy before use,
  reports and rolls its device services on new files, an empty /run no longer reads as an outdated image) and
  the plugins marketplace commit with the compose sandbox image build context to 2b69fe6 (sandbox images
  0.1.0-rc.31: ripgrep in the sandbox image, egress proxy refusals reported with their reasons).
- Updated dependencies [98658ac]
  - @capybara-hq/kernel@0.1.0-rc.95

## 0.1.0-rc.119

### Patch Changes

- 7c691af: `ctx.deviceAccess.ensureService` and `request` hand an extension the device and provider failures
  as the sandbox tools say them (an actionable `ToolError`: the provider cannot be reached, the
  machine is offline or needs an update, the outcome is unknown, ...), instead of the raw error that
  extensions could only report generically. A browser tool on a device whose provider is down now
  says what a Bash call says.
- 41d7498: Third-party sign-in is turned on, ordered and trusted in the admin console (Platform → Extensions →
  the login extension → Sign-in, and Platform → Settings → Login methods) or through the
  `login-sources.*` Platform operations. **Remove `CAPYBARA_AUTH__LOGIN_SOURCES` and
  `CAPYBARA_AUTH__TRUSTED_IDENTITY_SOURCES`** (`auth.loginSources` / `auth.trustedIdentitySources`):
  startup fails while either is set. Signing in with an unlinked external account now leads to a link
  page (username and password) instead of creating an account; self sign-up is opt-in per method.
- 7d032f0: `extensions.platform-config` lists the extension's platform setup guides (`guides`: id and title,
  in the optional `locale`) and, when a guide exists and the deployment config is invalid or leaves a
  required field without a value, a `next` step naming `extensions.platform-guides`. An agent reading
  the config now learns that the extension ships a setup guide instead of guessing the operation.
- e0a320f: Device service rolls (an extension upgraded while its service runs), follow-ups:
  `deviceServiceFilesDigest` caches per files object, and `DEVICE_SERVICE_FILES_DIGEST_VECTOR` pins the
  digest for every implementation (capybara-device now uses the SDK's). The kernel never rolls a
  service to the files of a draining instance, of another package than the replica runs or than the
  deployment enabled, and keeps a service that answers the new roll check (`DEVICE_SERVICE_ROLL_CHECK`,
  `parseRollCheck`, `isRollCheck`) busy. A provider that keeps the old files after the start is
  refused with the cause instead of every later call being reviewed again. The
  `device.service_started` audit row says `reason` (`start` or `files_changed`), the files digest and
  what a roll replaced, and a call that finds the row of the same start writes none.
  A busy answer holds a roll onto the same files for at most an hour, and the holds apply at the
  re-check after the review too.
- 5a8cd3b: The side panel's header drags the desktop window like the rest of the top edge.
- Updated dependencies [7c691af]
- Updated dependencies [f10820e]
- Updated dependencies [086129e]
- Updated dependencies [6984d37]
- Updated dependencies [7d032f0]
- Updated dependencies [e0a320f]
  - @capybara-hq/kernel@0.1.0-rc.94

## 0.1.0-rc.118

### Patch Changes

- 449d337: A device service keeps running after its extension is upgraded no longer: the provider reports the
  files a running service was started from (`DeviceServiceStatus.filesDigest`, the new
  `deviceServiceFilesDigest`), and `ctx.deviceAccess.ensureService` treats a service running other
  files like a stopped one: the start is reviewed, then the provider restarts it on the new files.
  capybara-device restarts a running service whose ensure names other files (its `filesDigest`, or
  the digest of the files sent) and reports the digest in its status. Providers that report no digest
  keep the old behaviour; device-local passes it through from its next release.
- 58a6a91: Pin the device-local bootstrap plugin to 0.1.0-rc.12 (reports the running service's files digest, so an
  extension upgrade restarts its device service; core#874) and the plugins marketplace commit with the
  compose sandbox image build context to a48ecd8.
- Updated dependencies [449d337]
- Updated dependencies [58a6a91]
  - @capybara-hq/kernel@0.1.0-rc.93

## 0.1.0-rc.117

### Patch Changes

- de210cf: Browser tabs owned per conversation, core part. `ToolCallContext.rootConversationId` gives every
  tool handler the root of its conversation tree (set by the kernel). A viewer stream on a device
  service now starts with a kernel-written viewer context message (`DeviceServiceViewerContext`,
  `encodeViewerContext`, `parseViewerContext`: the ticket's conversation and its root); a later
  `{"kind":"viewer"}` from the panel is never context. `ctx.deviceAccess.answerHandoff` takes
  `handoffConversationId` and answers a sub-agent's handoff from the root's panel, only within the
  scope conversation's tree. `@capybara-hq/testing`: `FakeDialInMachine.streamOpenGate` holds a
  `stream-open` answer for ordering tests. During a rolling upgrade, viewer tickets minted by an older
  replica are refused (a ticket lives 60 s; reopen the panel).
  The browser plugin's panel Done / Cancel needs the browser release that passes
  `handoffConversationId`; upgrade both together.
- 095e00b: Plugin embeds delegate Chrome's local network access permission: after a network change (VPN,
  hosts file, a proxy) leaves the app's page on a public connection while the embed's own requests
  reach the same host at a private address, Chrome now asks once instead of blanking the embed.
- 016a74a: Questions can be answered with buttons. `InputForm` gains `body` (longer text under a short title)
  and, on its single field, `choices` (labelled values). When that field is required and a single
  choice (a `boolean`, or a string `enum` without `multiSelect` / `allowOther`), it renders as one
  button per choice, the first primary, and pressing one answers at once. Examples are a confirm
  (完成 / 取消) and a one-value wait (结束等待). `validateInputForm` checks the rule, and the
  kernel keeps `body` and `choices` in `question_asked`. The conversation's question card shows the
  body. When the plugin tool's `InputRequired` names a panel (`open`), the card also offers an action
  that opens that panel.
- Updated dependencies [de210cf]
- Updated dependencies [016a74a]
  - @capybara-hq/kernel@0.1.0-rc.92

## 0.1.0-rc.116

### Patch Changes

- 2c09b84: Pin the bootstrap device providers to the releases that take namespaced device service ids (core#840):
  device-docker 0.1.0-rc.30 (services as their own user, pinned read-only Chromium in the sandbox image)
  and device-local 0.1.0-rc.11 (sealed service install directory, gone at once after a machine restart),
  plus the plugins marketplace commit and the compose sandbox image build context at 44fa9a1. The kernel
  and these providers move together: deploy them in one step, together with device-e2b 0.1.0-rc.30 and
  browser 0.1.0-rc.5 where installed, and capybara-device 0.1.0-rc.37 on machines.
- aa535be: Images in tool results reach the agent and the person. The pipeline stores every image block a
  tool returns (a browser screenshot, an MCP image) as a copy of the conversation and names it in the
  result (`file_id`); a model with vision sees it after the step's results, a model without vision is
  told it was not shown and how to read it, and an image that cannot be stored says why. The web
  shows the images as thumbnails on the call's row (opening the image viewer), and `Deliver` takes a
  `file_id` to hand such an image (or any attachment or artifact of the conversation) to the person
  without a device.
- Updated dependencies [2c09b84]
- Updated dependencies [e6a1fb9]
- Updated dependencies [aa535be]
  - @capybara-hq/kernel@0.1.0-rc.91

## 0.1.0-rc.115

### Patch Changes

- c9a563b: Device services are namespaced per extension (core#817): a device provider now receives every service
  by its id `<extension>.<name>` (`DEVICE_SERVICE_ID_RE`, `deviceServiceId`) in `ensureService`,
  `stopService`, `serviceStatus`, `serviceRequest` and `openStream`, never by the extension's bare name,
  so two extensions declaring the same service name never start, stop or reach each other's process.
  `ctx.deviceAccess` keeps the extension's own names and maps statuses back. `capybara-device` accepts
  service ids only (a machine on an older version refuses them: update it with the deployment), and the
  device service conformance starts `conformance.echo`.
- 5a8031d: Dial-in stream data can travel as binary WebSocket messages. A machine's hello offers `transport.binaryStreamData` and the kernel's `ready` agrees; from then on both sides send `stream-data` as one binary message (`encodeDialInStreamData`: tag, stream id, the raw bytes) instead of base64 inside JSON, which cuts a quarter of the bytes of every device stream (the browser live view). `capybara-device` offers it; a machine that does not offer it stays on JSON, and a `capybara-device` whose offer an older kernel refuses (4400 before `ready`) reconnects without it, so the device and the deployment can be upgraded in either order. `FakeDialInMachine` takes `binaryStreamData` to test both.
- 7a178bf: The conversation's right panel keeps an embed mounted across full mode: maximising or restoring
  the panel no longer reloads its iframe, so a panel's document and connections survive the switch,
  and a panel embed fills the panel (borderless) in both modes instead of sizing itself by `resize`.
  The embed bridge tells a `conversation.panel` embed the panel's mode: `EmbedParentMessage` gains
  `panel-mode { full }`, sent right after `init` and on every change, whoever made it (the embed's
  own ask, the close control or Esc, the host refusing full mode on a phone). A plugin tool's
  `InputRequired` may carry `open` (a `UiOpen` naming a `conversation.panel` of the same extension):
  the kernel writes it to `question_asked` after checking it, and the conversation page opens that
  panel when the question arrives.
- Updated dependencies [c245a0d]
- Updated dependencies [dd481a3]
- Updated dependencies [e2ca2ff]
- Updated dependencies [c9a563b]
- Updated dependencies [5a8031d]
- Updated dependencies [7a178bf]
  - @capybara-hq/kernel@0.1.0-rc.90

## 0.1.0-rc.114

### Patch Changes

- 04fb7d0: Pin the device-local bootstrap plugin to 0.1.0-rc.10 (a widened network applies in place, so the browser
  panel's allow restarts a running browser on the new network) and the plugins marketplace commit (with the
  compose sandbox image build context) to d03e463.
- Updated dependencies [04fb7d0]
  - @capybara-hq/kernel@0.1.0-rc.89

## 0.1.0-rc.113

### Patch Changes

- b210cae: A skill's 文件 tab is now a file browser: a tree of the version's files beside the shared file preview (Markdown, text and code, CSV, images through the web's built-ins, and `file-preview@1` previewers that take skill files), with SKILL.md selected by default, `?file=` / `?version=` in the address and 查看文件 on each version row; HTML and SVG files show as source text only. The kernel serves a skill version's file list and file bytes (checked against the manifest) for it.
- Updated dependencies [7e5299a]
- Updated dependencies [89099aa]
  - @capybara-hq/kernel@0.1.0-rc.88

## 0.1.0-rc.112

### Patch Changes

- de2b404: An embed in the conversation panel now fills the panel when the panel is maximised, instead of keeping its default height.
- 69e678d: Install, update, enable and the plugin pages show a plugin's contents through one view, cut by stage
  and audience: the description's first sentence with 完整说明, the license as a fact opening a dialog,
  connector templates whose host line opens their details, and the state each connector will be in
  after enabling. The platform update is one review page with change marks on the package's rows and
  an 更新后 section. The org enable page shows the plugin's description and its components'
  descriptions; the org plugin page lists the org's connectors from the plugin with their state and
  each member's own connection. The switch-off dialog groups what is removed, switched off and kept;
  a plugin without an extension or connector templates is switched on directly with an undo toast. An
  invalid plugin package lists its problems. Copy across these pages is plainer.

## 0.1.0-rc.111

### Patch Changes

- 684ec6e: Pin the device-docker bootstrap plugin to 0.1.0-rc.29 and device-local to 0.1.0-rc.9 (device services and
  streams for browser use), and the plugins marketplace commit (with the compose sandbox image build context)
  to 5aaf638, the release that also carries the browser plugin 0.1.0-rc.1.
- 4cd8780: The workspace skills page shows skills as cards with the plugin filter as a list scope, like the plugin market.
- 142ec7e: A marketplace source card shows a short state (OK, Failed) beside its name and the entry count and
  last refresh, or the error sentence, under it, so the name is no longer cut off. A list page that has
  both a source filter and field filters draws them on one row (the plugin market's 市场源 button sits
  after its source filter).
  An update through the import page shows the installed → staged versions in the review's chip for a
  plugin without an extension too (it read 安装 v<new>).
  The plugin market's card state names the installed version only (the 更新到 button carries the
  newer one), and a card's state takes at most half its head, cut with an ellipsis, so a long state
  never squeezes the name away.
  The plugin review follows the approved mockup: 完整说明 and 许可证全文 are one row of small links
  under the facts, a connector template is one row whose host line opens its description and full
  endpoint (no 端点详情 line), skills and agent templates open their texts from an inline link, and
  the dependencies lose their explanatory sentence. The design system gains `DisclosureLinks`.
- Updated dependencies [684ec6e]
  - @capybara-hq/kernel@0.1.0-rc.87

## 0.1.0-rc.110

### Patch Changes

- bace32a: `permissions.deviceAccess` is reviewed: each declared device service is a sensitive, blocking
  permission key (`permissions.deviceaccess:<service>`), so an extension declaring it, or an upgrade
  adding a service, waits for approval; the review lists the services in a "Device services" group.
  `capybara-plugin check` reports `ctx.deviceAccess` used without `permissions.deviceAccess`
  (`perm-device-access`).
- 612b262: `ctx.deviceAccess` works (browser use spec §7): an extension starts its declared device services in
  the conversation's device (a stopped service is launched only after the command review allowed the
  command as it runs, `env K=V … node <codeDir ?? stateDir>/<entry> …`: the entry in the service's
  code directory where the provider keeps code apart, the state directory as the working directory;
  the verdict is recorded with the tool call and a start is audited `device.service_started`; specs whose files or
  environment would escape the code directory or change what runs are refused), sends them requests,
  reports hosts the device's allowlist refused (an always-only network ask in the call's conversation,
  with the page's URL), mints single-use 60-second viewer tickets, adds hosts to the device allowlist
  (running services get the new limits) and answers its own tool call's handoff question. Every call
  is limited to the conversation's owner on their own personal device and to the services the
  extension declares. A `DeviceAccessError` an extension tool lets through reaches the model with its
  own message.
  `addNetworkHosts` takes exact host names only, as an approved network ask grants. A launch reviewed
  in a tool call round that then asks for input keeps its review record (and the hosts its service
  reported refused) for the call's result, which the resumed round writes.
- a66a83a: Network asks for extension service calls (browser use spec §7.1): hosts a device service reports
  refused during a tool call (the call scope) raise a network ask in the call's conversation, offering
  only "add to this device's list"; approving widens the device allowlist and runs the call again. The
  ask is recorded under the call's tool key; the web and IM cards name the agent's browser and say
  that open network mode stops the asks.
- c69d39b: An embed in the conversation's right panel may ask the host to maximise or restore the panel with a
  `panel-mode` bridge message.
- cee3e9a: The gateway role serves the device stream viewer `GET /device/stream?ticket=`: it takes the
  single-use viewer ticket, checks its record again, holds the device for the viewer's life and pipes
  the device service's stream to the browser (close codes 4401, 4404, 4409, 1001, 1012). A local
  device's viewer that reaches another gateway replica hops once to the replica holding the machine
  (`/internal/device-stream/<ticketId>`, authenticated with an HMAC under the master key). Opens and
  closes are audited (`browser.view`, `browser.view_closed`). Stream holds move the device's last use
  when taken, and a hold ending for a lifecycle change logs at debug.
  Viewer messages over 256 KiB, or ones the device stream cannot carry, close the viewer (1009);
  sockets are pinged and a socket paused for 30 s closes (1013); viewer upgrades are limited per
  client address (`device-stream-ip`, 120 a minute).
  The web tier's upgrade proxy sends the client address as `X-Forwarded-For` on `/device/stream`
  only, so the per-address viewer limit counts each client; a valid ticket refunds its attempt.
  An open viewer checks its record again every minute and closes when the access lapsed: 4401 (the
  extension switched off, the service no longer declared, the conversation deleted or its owner
  changed), 4404 when the device's provider is off in the org.
- 41a10bc: The web server forwards `/device/stream` WebSocket upgrades (browser live view) to the gateway, like
  `/device/connect`.
- b6acad0: `DEVICE_SERVICE_WORKSPACE_ENV` (`CAPYBARA_SERVICE_WORKSPACE`): providers set it for every device
  service to the device's workspace root, and services confine the files they take in and let out
  (uploads, downloads) to it. `DeviceServiceStatus` gains optional `codeDir`, the directory the entry
  runs from when the provider keeps code apart from state (absent: the state directory); the kernel's
  launch review shows `node <codeDir ?? stateDir>/<entry>`, still in the state directory.
- 2fa4887: Device services and stream holds in the kernel's SandboxService: `DeviceServices` starts, requests
  and stops a device's named service process through its provider, and `holdForStream` keeps a
  running device from idle suspension while a stream to it is open. The idle sweep is refused the device's lease while a stream hold is live (a viewer that opened
  after its first look is seen under the lease). Every `ifRunning` ensure sends the provider the
  name-only spec, and a service spec may not set `OPENSSL_CONF` or `OPENSSL_ENGINES` either.
- 6ab55eb: Dial-in device streams: `ctx.dialIn.openStream` opens a credit-controlled byte stream to a machine
  straight over its socket on the gateway replica holding it (`stream-open` / `stream-data` /
  `stream-credit` / `stream-close`, never through Redis or PG); another replica throws
  `DialInStreamElsewhereError`. The holder records its internal address under
  `capk:device-holder-addr:<deviceId>` next to its lease (new config `gateway.internalUrl`, default
  `http://<hostname>:<http.port>`). `FakeDialInMachine.onStream` serves streams in tests.
- Updated dependencies [bace32a]
- Updated dependencies [612b262]
- Updated dependencies [a66a83a]
- Updated dependencies [cee3e9a]
- Updated dependencies [b6acad0]
- Updated dependencies [2fa4887]
- Updated dependencies [6ab55eb]
  - @capybara-hq/kernel@0.1.0-rc.86

## 0.1.0-rc.109

### Patch Changes

- caf9873: Connectors can be created without listing their tools (`ConnectorsService.createDeferredIn`, for
  installs, scope syncs and upgrades): the row is written with no outbound call and the tool list
  follows through the outbox (`connector-tools-list` on the new `cap-connector-tools` queue, shown on
  the health overview). A `needs_config` connector gets the job when an org admin saves its missing
  input (its first OAuth client can now be saved on the connector), a personal one on a member's first
  credential; whoever writes the first snapshot (the job, a refresh, the drift scan) applies the
  template's default policies. A dcr connector created without a client registers it on the first
  connect, once across replicas. A connector the kernel creates has no creator (`created_by` nullable,
  shown as System on the admin pages). Agents get no tools from a `needs_config` connector, and the git gateway tells a member
  that an org admin must configure the connector instead of asking them to reconnect.
- 02f1b38: A platform plugin update creates the connectors of the templates it turns on (added ones, and ones
  no longer shipped off) in every org where the plugin is on and no connector from the template
  exists, inside the update's transaction and without an outbound call (builtin plugins excepted).
  A template whose connector plugin is not on in an org is deferred there: the update owes the org's
  template connector ensure, which creates it once the plugin is on. Its preview lists them per org
  (`connectorOrgs[].created` with display name and starting setup state, `connectorOrgs[].deferred`;
  `needsConfig` is gone) and names the orgs where the scope sync will try to install the plugin
  (`scopeInstalls`, `failing` with the last failure); all are part of `diffHash`. A template update that clears credentials and leaves a connector ready lists its tools
  again through the outbox.
- cd792a5: Installing, enabling and the scope sync of a plugin ask for no connector input: every connector
  template on in the org becomes a connector without an outbound call (its tool list follows through
  the outbox), one that needs an org credential or OAuth client waits as `needs_config` until an org
  admin configures it, a personal static one is ready for members to connect. The install and switch
  bodies no longer take `connectors`, `POST …/catalog/:itemId/connectors` and the Platform operation
  `plugins.configure-connectors` are gone, `plugins.install` asks for no secrets, and
  `plugins.set-enabled` switches on plugins with templates. The scope sync installs plugins with
  templates in every org; a plugin's own `needs_config` state comes only from an invalid effective
  extension config. An install's connectors take the first free name and slug, so an org connector
  of the same slug no longer blocks it. The import review gains each connector template's icon and
  the connectors each agent template needs.
- fd68429: Plugin pages are cards, and the marketplace sources page is cards with an add and edit dialog.
  Installing a plugin is two steps (choose the package, then review and confirm), and the review
  page shows less text: one sensitive total, config fields as chips, and what an update adds marked.
- 33d0490: The connector templates on in an org that the org never had a connector from (none live or
  deleted, none recorded on an install) now get their connector without input. This happens after an
  install commits and after an org switches an extension on (a `template-connectors-ensure` job on
  the new queue `cap-template-connectors`, retried while the connector extension is not loaded on
  the replica yet), when the scope sync adds a plugin's dependencies, and once at the first start
  after this release (under `lock:bootstrap`, skipped by a replica that does not get it, marked done
  in `deployment_settings`); a five-minute sweep (`template-connectors-sweep`, once per tick across
  replicas) catches what none of these re-trigger, such as a kind loaded after the queued ensure gave
  up or an always-on connector extension. A connector an admin deleted is never made again. During a rolling
  upgrade, replicas of the previous version neither owe nor consume these jobs: the startup pass of
  the first upgraded replica covers what was waiting, and jobs owed meanwhile wait in the outbox until
  an upgraded worker takes them. The first start after this release runs that reconciliation pass inside
  the start sequence, before the replica reports ready: on a large deployment (many orgs with
  installed plugins that have connector templates) that first start takes longer. The health overview lists the new queue ("Template connectors" /
  连接器模板补建). The dual-replica harness takes `beforeStart` to seed the fresh database before the
  replicas start.
- eab2d81: The web enables a plugin from one review page with 启用 and no input (the per-template steps and the
  补充配置 page are gone). A connector that lacks its org input shows 待配置 with 配置 for org admins
  (its 凭据 tab: the template's setup guide, the endpoint fields the template lets the org edit, the
  credential or OAuth client; saving records the guide) and 待管理员配置 for members; extensions whose
  config is invalid read the same way, and the agent page marks such connectors 待配置. The plugin
  review shows template icons and the connectors an agent template needs.
  The enable page lists what the package brings (its extension, skills, connector templates, agent
  templates and dependencies), and a plugin with an extension is reviewed there before it comes on.
  An installed plugin whose extension config is invalid reads 已启用 (the extensions page shows
  待配置). A connector template that is on without a connector says so, with 创建连接器 for org
  admins.
- Updated dependencies [d5aa819]
- Updated dependencies [caf9873]
- Updated dependencies [aa5b99c]
- Updated dependencies [02f1b38]
- Updated dependencies [cd792a5]
- Updated dependencies [ff6aeb8]
- Updated dependencies [33d0490]
  - @capybara-hq/kernel@0.1.0-rc.85

## 0.1.0-rc.108

### Patch Changes

- Updated dependencies [6730339]
- Updated dependencies [18b24bc]
  - @capybara-hq/kernel@0.1.0-rc.84

## 0.1.0-rc.107

### Patch Changes

- 0591382: A manual directory sync that cannot read the extension's state for the org (a transient failure
  such as a database error) now answers 503 `directory.unavailable` instead of 400
  `extension.config_invalid`; real configuration problems keep their 4xx (`extension.needs_config`,
  `directory.not_configured`). The skip reason of a scheduled sync is renamed from `config_invalid`
  to `state_unreadable`.
- Updated dependencies [0591382]
- Updated dependencies [c3475c6]
  - @capybara-hq/kernel@0.1.0-rc.83

## 0.1.0-rc.106

### Patch Changes

- 2a87cde: Bootstrap plugins are pinned to the plugins release built on the unified plugin config (core#720):
  every pinned extension is repacked without the removed `config.org` list, model providers and
  web tools read org-overridable fields per call, and `marketplace.commit` plus the compose sandbox
  build contexts move to plugins `1abf9e6`.
- f0e1138: Pin the device-docker bootstrap plugin to 0.1.0-rc.28 and the plugins marketplace commit (with the compose
  sandbox image build context) to 727f62b, the release that carries device-e2b's read-only `appliedNetwork`.
- Updated dependencies [2a87cde]
- Updated dependencies [f0e1138]
  - @capybara-hq/kernel@0.1.0-rc.82

## 0.1.0-rc.105

### Patch Changes

- 76f58f0: A background Bash start the kernel sent but could not confirm (a transport loss) no longer shows as
  failed in the thread while the kernel reconciles it. Its result keeps the same error text for the
  model and adds the display-only `launch_unconfirmed` view; the background tasks list gains
  `starting`, and reconciling a start announces `changed: background`. The row reads "正在确认是否已启动"
  / "Confirming whether it started" until the task is confirmed running or ends, and becomes a
  failed row only when the launch is given up, revoked or refused (#790).
- 43eb3a1: RLS phase 2 (issue #115): the kernel carries an org scope from its entry points (org guard, super
  admin routes, extension routes, jobs, cron ticks, run claims, channel and dial-in events, the start
  sequence, CLI commands) and, with the new `db.rls` config (`off` by default, `scoped`, `enforce`),
  sets it on every PostgreSQL connection. No behaviour change while `db.rls` is `off`.
- Updated dependencies [76f58f0]
- Updated dependencies [af84f8c]
- Updated dependencies [3efbc4b]
- Updated dependencies [43eb3a1]
- Updated dependencies [c7b4dcf]
  - @capybara-hq/kernel@0.1.0-rc.81

## 0.1.0-rc.104

### Patch Changes

- ab71de9: The plugin enable wizard opens on a 选择连接器 / "Choose connectors" step when the plugin has more
  than one connector template or a default-off one: every template with its icon, name, description
  and a mark saying what its step needs (nothing, an OAuth client, an address, a credential). Default-on
  templates start checked, default-off ones unchecked, one the org already has a connector for is kept
  (locked on); only checked templates get a step and a connector. The org install body
  (`PUT …/catalog/:itemId/switch` inputs, `POST …/catalog/:itemId/install`) takes `templatesOn`: the
  template ids to switch on with the install; the plugin's other templates are switched off in the org
  (audited `component.org_switched`) and stay available on /connectors. Unknown, disabled or not offered
  ids are refused (`validation_failed` at `templatesOn`); absent keeps the templates on in the org now.
  The Platform operation `plugins.install` takes `templatesOn` too. The design `CheckList` row takes an
  optional `mark` (a 24 px mark tile before the name).
- Updated dependencies [36738ec]
- Updated dependencies [ab71de9]
  - @capybara-hq/kernel@0.1.0-rc.80

## 0.1.0-rc.103

### Patch Changes

- b22a19d: Connector template descriptions in zh and en: component lists, the install wizard's templates
  (`OrgCatalogTemplate`) and the import review (`PluginReviewTemplate`) carry `descriptionZh` next to
  `description` (null when the template has one text). Connectors made from a platform template return that template's description
  (`templateDescription`, `templateDescriptionZh`; its current version, under the same visibility
  gate as its icon; null for a custom connector). A connector may also carry its own description
  (`description`, migration 0181 `connectors.description`, plain text up to 1024 characters): org
  admins set it in the create body or by PATCH (null or blank clears it; audited in
  `connector.updated`), and the Platform operations `connectors.create` / `connectors.update` take it
  too. The web shows the own description, else the template's in the page language, on the connector
  cards of /connectors and at the top of the connector's detail page; the add-connector wizard and the
  connector's 设置 tab edit it (the template's text as the placeholder). Template cards, the admin
  template page, the plugin page and the install wizard pick the text for the page language too.
- efdeb87: Rename the deployment config key `marketplaces.allowPrivateHosts` to `net.allowPrivateHosts`
  (environment variable `CAPYBARA_NET__ALLOW_PRIVATE_HOSTS`, was
  `CAPYBARA_MARKETPLACES__ALLOW_PRIVATE_HOSTS`). It is the one list of internal hosts for every
  outbound request the kernel resolves itself (marketplace, archive and git downloads, npm registry
  downloads, OAuth discovery, registration and token requests, git identity), so it now sits next to
  `net.httpsProxy` and `net.noProxy`. Refusal hints and the web's download error name the new key.
  A config file that still sets `marketplaces.allowPrivateHosts` fails startup as an unknown key:
  move the list to `net.allowPrivateHosts`.
- 855e6d9: The conversation's properties panel reads more calmly: the Context section lays out labeled rows
  (model, device with its mark under it, connectors, last run, total with sub-agents) instead of
  dot-joined lines, and the last run no longer repeats the model when it is the current one. A
  property section can carry a hint behind an info button with a tooltip (Background tasks' note on
  the permissions running work keeps moves there). The right panel can be narrowed to 360 (was 520).
  The client API forwards the design system's `Switch` (`checked`, `onChange`, `label`, `disabled`),
  with a `role="switch"` stand-in in `@capybara-hq/plugin-client/testing`.
- Updated dependencies [b22a19d]
- Updated dependencies [efdeb87]
- Updated dependencies [2b2b48c]
  - @capybara-hq/kernel@0.1.0-rc.79

## 0.1.0-rc.102

### Patch Changes

- ff74e46: The bootstrap step retries each npm package download (registry lookup and tarball) up to three
  times with backoff when it fails transiently (a dropped connection, a timeout, HTTP 408 / 429 /
  5xx), never on a 404 or a package that differs from its pin; the final error still names the
  plugin. Docker Compose upgrades now run `docker compose run --rm init` before `docker compose up
  -d`, so a failing migration or bootstrap no longer takes the serving containers down.
- c0dc748: `openai-compatible` is an optional bootstrap preinstall, no longer required: only `object-store-s3`,
  `skills-core` and `file-preview` are fixed in every org. On an existing deployment the
  demoted plugin keeps scope `all`: the bootstrap owes its scope sync, which installs it in every org
  that has not switched it off, so it stays on there.
- c55f359: The kernel drops the org-only extension config: an org's config of an extension is its copy of the
  overridable deployment fields. `PUT /orgs/:orgId/extensions/:extension` takes `{ enabled, force,
  confirm }` only, the org extension view loses `config`, `secrets` and `orgConfigSchema`
  (`configurable` now means "has an overridable field", `needsConfig` comes from the effective config
  alone), the install body loses `extensionConfig`, `extension.no_org_config` and the
  `extensions.set-org-config` operation are gone, and point providers, directory sync, web tools and
  setup checks get the org's effective config only. Deployment fields are org-overridable by default
  (`platformOnly` marks the rest). The testing fixtures move their org fields into `deployment`
  (fake-web's `token`, fake-im's `directoryUrl`) and mark the fixtures of points without org config
  platform-only. `plugins.set-enabled` switches a plugin on whose
  extension still needs the org's config (as the web does) and says so in `configNeeded`. A
  `platformOnly` mark below a top-level key (a hand-made package) makes that whole key platform-only,
  and a pipe or transform deployment root is read through to its input object.
  
  A config field's meta is merged across its default / optional / nullable / prefault / catch /
  readonly wrappers, and `secret` counts on any of them: a mark on a wrapper
  (`platformOnly(secret(x).optional())`) no longer hides the secret below it, which made the load
  fail as an unreachable secret.
- 1ae08aa: Load installed plugins packed before core#720 again: the reviewed static manifest stored with
  their install record still lists `config.org`, which the module's manifest no longer has, so every
  such plugin was refused with `manifest_mismatch`. The legacy list is dropped before the comparison.
  With the SDK's temporary `orgAccess` no-op and `defineExtension` dropping `config.org` (same
  release), modules such as deepseek, jina, ark, bailian, lark and slack import and load again; their
  org-only fields reach no permission set or view. Removed in core#720 plan Task 17.
- 6c2a7da: The model purposes pages (`/admin/models` and `/settings/models`, tab 用途默认) draw each purpose as
  its own section: the label, 已覆盖 and its one line in the head, warnings and the model select in
  the card, and the model's parameters folded in a disclosure (closed by default, its summary counts
  the customized parameters, a parameter error opens it).
- 2c45b54: An approval asked by a member's own tool policy no longer fails to record (`approval_requested`
  now takes `policy: "member"`). The web's API types now match the kernel routes they call
  (checked by `check:web-api-parity`): plugins with themes, an org's upload awaiting confirmation,
  migration-warning permissions, network grant refusals and skipped questions are typed and labeled,
  the account avatar upload no longer sends a field the route refuses, and an agent avatar of another
  image type is refused before the upload.
- 93ecec3: The web app has one org config form per extension: the overridable deployment fields (following
  the platform or the org's own copy). The org-config section, Save and enable and the install
  wizard's extension step are gone, and the platform's config form tags each field `Platform only`
  or `Org can override`.
- fb58f12: In the conversation thread, a tool call that returned an error shows a small red dot (named "The
  call returned an error" for screen readers and as a tooltip) instead of the red word "Failed", and
  a group header shows the dot and the count instead of " (N failed)". The error text stays visible.
- Updated dependencies [ff74e46]
- Updated dependencies [c0dc748]
- Updated dependencies [8bdbb9b]
- Updated dependencies [c55f359]
- Updated dependencies [1ae08aa]
- Updated dependencies [2c45b54]
  - @capybara-hq/kernel@0.1.0-rc.78

## 0.1.0-rc.101

### Patch Changes

- b0b933c: Connector templates and the connectors made from them show the template's own icon (for example
  Gmail, Drive and Calendar of one Google plugin) instead of their plugin's icon; a template without
  an icon of its own still shows its plugin's. The plugin install wizard lists the connector
  templates with their icons. A connector's icon is served on its own route, so guests, who see the
  connector pages but not the catalog, can load it too. New routes:
  `GET /api/v1/orgs/:orgId/connector-templates/:templateId/icon`,
  `GET /api/v1/admin/catalog/connector-templates/:templateId/icon` and
  `GET /api/v1/orgs/:orgId/connectors/:connectorId/icon`.
- 019b6ed: Marketplace labels: the official marketplace is named "Capybara" (it was "Official marketplace" /
  "官方市场"), and a marketplace managed by the deployment config (an extra bootstrap manifest)
  shows the `owner.name` of its marketplace.json once a refresh has read it, instead of its config
  key. The config key stays the row's name, its id (`config:<name>`) and its token's env name.
- 4c1002a: `SANDBOX_RUNTIME_SOURCE.files` is now the Linux launcher with exact file read roots (the
  `current` of core#742; `current` and `files` are the same again), and `accepted` keeps the earlier
  launcher's digest for one revision so device containers made from an earlier device-docker image
  stay available until they are recreated. The image pins device-docker rc.25 (its image stages the
  new launcher and checks staged files against `accepted`) and device-local rc.7, at plugins commit
  03a53c8.

## 0.1.0-rc.100

### Patch Changes

- 4e207e4: The bootstrap step now moves the platform version of a pinned plugin with an extension along with
  its extension: once the extension runs the raised pin, a platform version that came from the
  bootstrap and is lower is applied through the platform plugin update, so the plugin's skills,
  connector templates, themes and org installs follow it. A platform version the super admin moved to
  is kept, a disabled plugin is left for the super admin, and a platform an earlier run left behind
  is caught up.
- 9abdccd: The image pins device-local rc.6 and device-docker rc.24: each device report says how to change
  its limits, and device-local names the owner's ceiling as the limit when it applies.
- b4c0d80: `Skill` on a project skill whose recorded root makes no clean absolute SKILL.md path now names that
  cause instead of claiming the path is outside what the device can read in sandbox mode.
- Updated dependencies [4e207e4]
- Updated dependencies [b4c0d80]
  - @capybara-hq/kernel@0.1.0-rc.77

## 0.1.0-rc.99

### Patch Changes

- c6d4a02: The bootstrap step now raises a pinned plugin without an extension (a theme, skills or connector
  templates) like one with an extension: when its platform version came from the bootstrap and is
  lower than the pin, the pinned version is imported and applied through the platform plugin update
  (`upgraded`). A version the super admin moved to (another source or a higher version) is kept, and
  the run reports the version actually in place instead of the pin.
- 61e77a7: The new conversation's device picker no longer opens an empty list: with no device but a device
  provider on, it reads "No device" and offers only New device (the Devices page's dialog); with no
  way to create one it is gone. The org Models page shows a locked model service's state on a
  disabled switch, as the Extensions page does.
- 99a2c5b: Deleting a device whose provider plugin is no longer installed no longer retries forever: the
  instance is marked abandoned (migration 0180), its provider-side names are kept on the row and in
  a `device.instance_abandoned` platform audit event, and the destroy job finishes.
- e71a6c5: A device report's limit value is text now: `DeviceReportLimit.value` is `DeviceText`
  (`{ en, zh? }`, at most 60 characters per language, checked by `parseDeviceReport`) instead of a
  string, so a provider can translate words in it; a string value no longer passes. Migration 0179
  turns the string values of stored reports into `{ en }`, and the device page shows each value in
  the UI language.
- ae21a49: Settings → Models gives each model service the Extensions page's on / off switch, so org admins can
  switch a service off there too, including one the platform turns on by default (scope `all`), which
  keeps its "on by platform default" state beside the switch. Locked services (platform-wide, not
  switchable, unavailable, or waiting for config while off) keep their state with no switch.
- 8e9fe85: Org readiness agrees with the agent form: the model step is ready only when the org has a chat
  model an agent can pick (the same cached lists and time limit as the agent form's model list).
  Providers that are on but give no model make the new state `no_models`, with each provider and
  why (its list failed, with the error kind such as `auth`, or it has no chat model on in the org).
  The setup checklist names the provider and the problem and links to `/admin/models` or
  `/settings/models`; the agent form says the configured model services list no usable model
  instead of asking to install a provider.
- 7cbe0e2: The kernel's legacy sandbox route is gone: `SandboxService.withSandbox`, the protocol-2 held
  provider, the builtin tools' legacy entry and `device_paths` writer, and the
  `PERMISSION_CONTEXT_ACTIVATION` test seam with every dormant branch behind it. Every use of the
  instance through the sandbox service's use entry is an operation invocation, a trusted preparation
  or a kernel read. Production already took only
  these routes, so nothing changes for a deployment; `device_paths` events already in logs still
  render and replay as before.
- Updated dependencies [c6d4a02]
- Updated dependencies [99a2c5b]
- Updated dependencies [e71a6c5]
- Updated dependencies [8e9fe85]
- Updated dependencies [7cbe0e2]
  - @capybara-hq/kernel@0.1.0-rc.76

## 0.1.0-rc.98

### Patch Changes

- d0fbb13: Kernel device follow-ups: adding hosts to a device's list from a network approval asserts every
  authority lock of its prelude, not only the device's; a failed project list never shows the
  machine's own error text; the test-only `DialInMachines.revoke` is gone. A network ask decision
  the device refuses (its network closed, it follows the org's hosts, or the host is no longer
  addable) names the reason, and the web says what changed and what the person can do.
- 1365ca1: The devices page holds the New device action's place with a placeholder while the list loads, so
  the button no longer pops into the header after load.
- f3dbb74: The kernel never proposes a sandbox approval for the new device deny entries (mise's config
  directory and home config files, Maven and Gradle credential files): it reads them from
  `DEVICE_DENIED_SECRET_PATHS` in the plugin SDK.
- 91346a7: The image pins device-local rc.4 (`@capybara-hq/plugin-device-local@0.1.0-rc.4`): an unreadable or
  too-long shared project root list keeps the stored roots, the limits text tries shorter roots, and
  the "+N more" suffix no longer shows English in the zh UI.
- 7e42a47: The image pins device-local rc.5 (`@capybara-hq/plugin-device-local@0.1.0-rc.5`): the connect guide
  names the device in its commands (`-c <device id>`) and no longer mentions the desktop app.
- Updated dependencies [d68c9fc]
- Updated dependencies [ef9ac57]
  - @capybara-hq/kernel@0.1.0-rc.75

## 0.1.0-rc.97

### Patch Changes

- 479c8a2: The composer's options sheet shows the model as one row that drills into a model page inside the
  sheet (spec §6.59 "In-sheet drill-in"): above eight models a search field (model and provider
  names), the current and the agent's default model first, a pick goes back to the options. The wide
  model menu gets the same search and pinned group. `BottomSheetContent` takes `page` and `back`,
  `SheetGroup` a visible `heading`, `SheetOption` a `tag` and a badge, `PickerItem` `pinned`.

## 0.1.0-rc.96

### Patch Changes

- a448d91: Bootstrap contract (migration 0178): a recorded run counts as done only while the latest completed
  run has the same extra-manifest part, so an extra manifest added back after its removal runs again
  and restores `required` / `builtin` (#534). A run records itself as started before its first write
  (`bootstrap_run_started`, with its extra entries), so a process without
  `CAPYBARA_BOOTSTRAP__EXTRA_MANIFEST` is refused from the first pass of an npm-only extra manifest on
  (#533). `BootstrapService.isDone` takes the manifest instead of its sha256.
- 7190039: Web: a native form post's same-origin check compares the Origin with the host the CSP names
  (a valid `X-Forwarded-Host`, else `Host`), so both agree behind a proxy other than server.mjs.
- a284fac: A device provider that finds its instance gone before a managed operation reached the machine
  throws `DeviceRequestNotSentError` with the `SandboxGoneError` as its `cause`: the operation is
  recorded as not started (the model is told nothing ran and may retry) instead of an unknown
  outcome, and the kernel rebuilds the instance at once so the retry runs on it.
- 8f225e9: The image pins device-docker rc.23 (`@capybara-hq/plugin-device-docker@0.1.0-rc.23`): the provider's
  own scripts run on a root-owned system PATH, so a tool planted in a writable PATH directory can no
  longer lift the in-sandbox time limit or run as root (capybara-hq/plugins#106).
- f770795: `capybara secrets rewrap` also rewraps unexpired sealed approval inputs (`platform_sealed_inputs`),
  so a resumed Platform call still reads them after the old master key is removed, and prints their
  count.
- 6aa42a6: Setup guides: a `connector-template` guide names one or more templates (`templates: string[]`,
  replacing `template`; a template still has at most one guide), so one guide can serve several
  templates of a plugin. `{{templateId}}` / `{{templateName}}` render the template the guide is shown
  for: the target connector's, the new `templateId` query parameter of the guide routes, or the
  guide's only template (else unresolved with reason `no_template`). The `extension-deployment`
  place now offers `{{signInCallbackUrl}}` (`<publicUrl>/api/v1/auth/sso/<plugin>/callback`), built
  from the same path constant as the SSO flow's redirect URI. `capybara-plugin pack` / `check` refuse a guide naming
  a scanned template the plugin lacks.
- e44ecab: Toasts: a touch swipe up dismisses on compact, a swipe down from 600 wide as before.
- f99d11c: `ToolCallContext.idempotencyKey`: the key of one logical tool call (64 lowercase hex, derived from
  the conversation, the run and the call id), the same across every `InputRequired` round of the
  call. A tool with an external side effect passes it downstream (for example as an
  `Idempotency-Key` header). The SDK docs now state that a call id is unique only within its run and
  that the kernel never retries a call whose result is unknown.
- Updated dependencies [a448d91]
- Updated dependencies [d837927]
- Updated dependencies [6aa42a6]
  - @capybara-hq/kernel@0.1.0-rc.74

## 0.1.0-rc.95

### Patch Changes

- 3284d6a: The image pins device-local rc.3 (`@capybara-hq/plugin-device-local@0.1.0-rc.3`): shows project
  directories shared with another connection.

## 0.1.0-rc.94

### Patch Changes

- 827062e: One device page for every provider (概览 / 网络 / 项目, provider origin on the nameplate), 新建设备
  offers the org's providers with their connection guides, and a network ask can add its hosts to
  the device's own list, with the moment that takes effect shown on the card.
- 7a5b3da: The image pins `device-local` `@capybara-hq/plugin-device-local@0.1.0-rc.2` (device protocol 6:
  per-connection project reach and coded project refusals) as the bootstrap preinstall with scope
  `all`, and the device-docker build contexts move to the plugins commit that lists it. Upgrade
  `capybara-device` to 0.1.0-rc.29 or later together with the kernel.

## 0.1.0-rc.93

### Patch Changes

- Updated dependencies [87ddef5]
  - @capybara-hq/kernel@0.1.0-rc.73

## 0.1.0-rc.92

### Patch Changes

- 5bbe04b: Back on compact no longer traps the person on a section's first page. Without an in-app history
  entry behind the page, back went to the last linked path segment, which on `/account/profile`
  (and `/settings/organization`) is the page itself: a link to the same address replaces the entry
  and changes nothing, so back never left. Back now skips a segment that links to the current page.
  
  Settings sub-nav items and link tabs are sibling views of one page: switching between them now
  replaces the history entry instead of pushing one, so back leaves the page rather than retracing
  every switch. `LinkComponent` takes an optional `replace`.
- 6a50bf4: Compact: the quick-return bar (and the settings sub-nav) docks right under the top row again
  instead of leaving a row-high gap the list shows through; a toast no longer stops the desktop top
  row from dragging the window; toasts on compact sit at the top under the top row, slide down and
  are dismissed by a swipe up (maintainer decision 2026-11-23).
- d0e209d: The image pins `device-local` (`@capybara-hq/plugin-device-local@0.1.0-rc.1`) as a bootstrap
  preinstall with scope `all`: local devices work again, on in every organization, and an org admin
  may switch them off. Local devices made before the upgrade are deleted and must be reconnected;
  upgrade `capybara-device` together with the kernel.
- Updated dependencies [d0e209d]
  - @capybara-hq/kernel@0.1.0-rc.72

## 0.1.0-rc.91

### Patch Changes

- bda4e7b: The super admin pages follow the responsive system. The admin views' choices (the owner filter of
  the template lists and the like) are scopes, and the super admin lists page through their list
  (`onLoadMore`) instead of loading everything at once.
  
  `ItemList` pages: `onLoadMore`, `hasMore`, `loadingMore` and `loadMoreError` draw the Load more row
  at its end.
  
  The `SCOPE_PENDING` and `LOAD_MORE_PENDING` allowlists of the guards are gone: `check:web-ui` now
  fails a `Segmented` / `Tabs` inside `ListPage.filters` and a Load more row drawn by a page.
  
  Sizing audit: three super admin pages (a list, a detail and a form) join the responsive visual
  matrix, with the 44 px hit-size and no-horizontal-scroll checks at 390.

## 0.1.0-rc.90

### Patch Changes

- Updated dependencies [9318195]
- Updated dependencies [d5d295f]
  - @capybara-hq/kernel@0.1.0-rc.71

## 0.1.0-rc.89

### Patch Changes

- 14978b9: The new conversation's composer in the mobile form sits at the window bottom (space.3 over the
  safe-area inset, as the conversation's), no longer over an empty ~128 px band: the thread's reserve
  for the floating composer applied to the new conversation's scroll too, whose composer is inside it.
- a938c37: The composer exposes its pieces as UI parts: `composer.box` (the text with ＋ and send; the
  floating pill in the mobile form, `:focus-within` while one of them has focus, never for the control
  row), `composer.options` (the mobile settings chip) and `composer.send` (send, and stop in its
  place). The pill is now that real element instead of the frame's `::before`, so a theme's frame,
  corners and run effects can follow it without enclosing the chip row; the control row sits outside
  it (the DOM order is the text, ＋, send, then the row). In the mobile form send keeps its place at
  the pill's end when the agent picker above it is wider. `Button` and `IconButton` let a caller's
  `data-cap-part` name the control too.
- 5f10f47: The org admin pages (settings members, tokens, schedules and audit, extensions, trajectories, evals)
  use the responsive compact rows, and join the responsive visual matrix.
  
  The conversation list counts its matches only when asked (`withTotal=true`, first page), so the
  compact drawer's 30 s poll no longer pays for the count.
  
  DataTable columns can be `compactOnly`: drawn only in the compact grouped rows, never in the wide
  table.
- Updated dependencies [5f10f47]
  - @capybara-hq/kernel@0.1.0-rc.70

## 0.1.0-rc.88

### Minor Changes

- 5bef1fd: Local device semantics leave the kernel: the kernel-internal `@local` provider, its machine
  reports, owner reports, instance bindings and boot history are gone; the kernel knows only
  generic dial-in devices (a provider implementing `DeviceProvider.dialIn` and declaring
  `permissions.dialIn`), and the `device-local` plugin takes local devices over. Until it is
  installed, a deployment has no local device provider. Local devices registered before the upgrade stay
  bound to the removed `@local` provider and are unavailable (`device.unavailable`; their files stay
  on the machine); their owners delete them on the devices page and connect the machine again with a
  `capybara-device` that signs in to the `device-local` provider. Migration 0177 drops `device_machines`'
  `features`, `local_policy`, `owner_report`, `pending_policy_ops`, `home`, `roots`, `mode` and
  `session_isolation`, the tables `device_machine_boots` and `device_instance_bindings`, and
  `devices.source`; a machine credential is accepted for any device a machine signed in to, and the
  connection's provider check decides the rest. The error codes `device.policy_refused`,
  `device.policy_unsupported` and `device.owner_report_stale` are removed. The dial-in config moves from
  `devices.local.*` to `devices.dialIn.*` (`CAPYBARA_DEVICES__LOCAL__*` becomes
  `CAPYBARA_DEVICES__DIAL_IN__*`); rename any value you set.
  
  The SDK's `device-protocol` subpath drops the protocol 4 surface: `LEGACY_DEVICE_PROTOCOL_VERSION`,
  `LegacyDeviceHello`, `LegacyDeviceFrame`, `parseLegacyDeviceFrame`, `KernelReq`, `KernelCancel`,
  `DeviceRes`, the policy op types and constants (`LegacyDevicePolicyArgs`,
  `LegacyDevicePolicyResult`, `LegacyDevicePolicyStatus`, `DevicePolicyStatusArgs`,
  `DevicePolicyOpReport`, `DevicePolicyOpOutcome`, `isPolicyOpId`, `POLICY_ADD_REFUSED`,
  `MAX_POLICY_OP_ID_LENGTH`, `MAX_RECENT_POLICY_OPS`) and the `policyOp` / `policyOpId` features;
  `DeviceOp` no longer lists `policy` / `policyStatus`.

### Patch Changes

- b8588c5: Responsive system, phase 1: the member pages (schedules, the account tables, skill detail) draw
  compact grouped rows below 600, and every action a row offers is reachable on its detail page.
  Conversation rows carry their agent and the list an exact total (kernel API and web). Dialogs keep
  their state across the 600 boundary, and every compact CSS block uses the ClassForms query.
- Updated dependencies [f761d8f]
- Updated dependencies [c69c0f0]
- Updated dependencies [6265634]
- Updated dependencies [76b2320]
- Updated dependencies [b449aa8]
- Updated dependencies [5bef1fd]
- Updated dependencies [b8588c5]
  - @capybara-hq/kernel@0.1.0-rc.69

## 0.1.0-rc.87

### Patch Changes

- c6935ea: Mobile interaction model (#606): on compact, dialogs and danger confirmations are bottom sheets
  (close or 取消 focused first, a fixed footer, typed names kept) and a Select opens a picker sheet
  (searchable over ten options); toasts sit at the bottom, one at a time, and a queued toast's timer
  starts when it is shown; a focused field scrolls above the keyboard and bottom sheets rise with it;
  compact lists load the next page as their end comes into view (`onLoadMore`, `hasMore`,
  `loadingMore`), with a retry row on error; a long press that opens an action sheet plays a light
  haptic; pull to refresh on the inbox, the conversations page and the drawer's recents in the mobile
  app only. On the iPhone Duo the strip pill carries the page's primary (else 新会话), 对话 opens the
  conversations page, the avatar opens the account sheet (with 技能、连接器、设备…), sheets stay
  inside the strip's inset and the drawer drops the pill's entries. New checks keep overlays and sheet
  rows design primitives, `useNative` out of pages, Dialog footers flat and Load more rows out of
  pages.

## 0.1.0-rc.86

### Patch Changes

- 6d54a3a: The templates take their compact forms (responsive system phase 0, second part). Below 600 every
  `ObjectList` is one grouped list of rows: a row that opens something shows no buttons, ends in a
  chevron and opens its actions in an action sheet on a long press or right click, and a row that
  opens nothing keeps its one button and a labelled ⋯. The page head is the compact head (no path
  row, a large title with its count, the primary as a block or head button, the secondaries in the
  shell's "…", full-width search and a segmented first-level tab row). Every pushed template is one
  scroller with a title that scrolls away and a quick-return search bar, and the compact ListPage
  draws a scope chip row, a floating primary and restores its scroll position. The workspace
  agents page uses the typed list scope instead of a segmented control in its filters.

## 0.1.0-rc.85

### Patch Changes

- 1834986: An `oauth_code` auth preset may set `authorizationParams`, extra query parameters of the
  authorize request (Google's `access_type: "offline"` and `prompt: "consent"`, Slack's `team`):
  at most 10, lowercase names, plain printable values, never a secret. The kernel appends them after
  its own parameters on every connect and reconnect, never on a token request. Names the kernel owns
  or that would change the callback or the token exchange (`OAUTH_RESERVED_AUTHORIZATION_PARAMS`)
  are refused there and in the query of a manual `authorizationUrl`. A template update that changes
  only `authorizationParams` keeps members' connections. A member whose access token dies without a
  refresh token is now asked to reconnect instead of told the authorization server is unavailable.
  `startFakeOAuthServer` records the form parameter names of each token request (`paramNames`).
- 794cc3c: The image pins device-docker rc.22 as its cloud device provider.
- 6a0c32f: Responsive system, system pieces (#605): `ClassForms` / `useClassForm` render a structure per size
  class (both on the server, CSS shows one, only the matching one stays mounted after hydration);
  the `ActionSheet` uses the native `menu@1` sheet on compact when it holds no links; card grids are
  one grouped list of rows below 600 (no buttons, long press or right click opens the card's actions);
  DataTable columns may declare `compact` roles (title, subtitle, meta, trailing, hidden) and are
  then drawn as grouped rows below 600; `Tabs look="segmented-compact"`; `ShellPage.actions` and
  `titleAway` with the centred scrolled title, and `useCompactScroll` for one-scroller pages. New
  checks keep size-class reads out of pages, view choices out of `ListPage.filters`, template-only
  props in templates and dual renders in `ClassForms`.
- Updated dependencies [1834986]
  - @capybara-hq/kernel@0.1.0-rc.68

## 0.1.0-rc.84

### Patch Changes

- db8935e: The compact drawer follows the approved mockup: a search field and a 新会话 button at the top, the
  navigation as one grouped card (收件箱 with its count, 智能体, 定时任务, 更多), 最近会话 with 全部
  over the newest conversations by time (not grouped by agent, each with its agent, state and time;
  a long press or right click opens rename / archive / delete), and the account as one row at the
  foot. The conversations page lists conversations by time in day sections (今天 / 昨天 / 本周 /
  更早) with a search and a chip per agent, reads the next page as the end nears (no Load more rows)
  and offers each row's actions in an action sheet; on compact the page's primary is a floating
  action button (the head's primary restyled by CSS). New design pieces: `ConversationList`,
  `ActionSheet` with `useLongPress`, `ScopeChips`, `ListPage.scope`, `formatListTime` / `dayBucket`.
- 42e4ae0: `device-provider@1` providers now declare `networkAllowlist: true` and implement
  `report(device, signal)`, which answers a `DeviceReport` (revision, description, home, limits,
  reset; checked by `parseDeviceReport`). A provider can refuse a project directory with
  `ProjectPathRefusedError`. The kernel refuses to load a provider that lacks any required member.
  The kernel stores each device's report (`devices.report`, migration 0175), refreshed after its
  instance is created or resumed; request paths read the stored copy.
- 316af53: The web's brand cookie is named `__Host-cb-brand` over https (plain `cb-brand` only over http), so a
  sibling subdomain cannot plant the wordmark of error pages; the web keeps a trusted proxy's
  `X-Forwarded-Proto` (`CAPYBARA_WEB_TRUST_PROXY`).
- a0e48a2: Pages outside the theme (#451): the kernel-starting frame, the root error pages and the root 404
  draw the theme this browser last drew (the `cb-brand` cookie, else the platform default); app
  icons and the manifest colours follow the platform default theme; the browser's theme colour
  follows the scheme shown (design `useThemeColorMeta`).
- 599ed63: One bottom sheet look (spec §6.59, maintainer decision 2026-11-22): a 52 high head with no
  hairline, the title centred and a 30 px round close on a fixed ground at the body's 14 px inset,
  its 44 px hit area an invisible ring, so nothing paints on open; shared body parts (`SheetGroup`,
  `SheetRow`, `SheetFootnote`). The account sheet is regrouped: a profile row that opens Personal
  settings, 组织 with the current org (a menu with several), 语言 and 外观, sign out alone, the
  status line as a footnote. `AccountSheetData` takes `orgMenu`, `language: { value, label, items }`
  and the theme switch's data instead of slots.
- 2c28141: An org's default theme can now shape the agent avatar choices: it may hide built-in presets and add presets of its own. The kernel lists them in `GET /orgs/:orgId/themes` (`avatars`), accepts a theme preset key on create and update (stored pinned to the theme version, `agent.avatar_unavailable` when the org does not offer it), and draws the random default from the visible choices. `AvatarPicker` gains `hidden` and `extra`, and the web create form, template flow and basics section follow the org's choices.
- 7a8e816: Theme brand graphics (#451): the empty state, the greeting and the working line draw the theme's
  mark or illustration (the empty-state art as a mask in the faint colour), a theme can turn the
  sign-in decoration off, and a theme mark that fails to load falls back to the pixel capybara.
- Updated dependencies [718eb52]
- Updated dependencies [c49d70e]
- Updated dependencies [f4c2ae8]
- Updated dependencies [42e4ae0]
- Updated dependencies [78fe943]
- Updated dependencies [2c28141]
  - @capybara-hq/kernel@0.1.0-rc.67

## 0.1.0-rc.83

### Minor Changes

- 19d5e1a: The product name people see follows `platform.name` (unset: Capybara) everywhere, not only in the
  document title and the web app manifest (issue #452).
  
  - Kernel: the IM bot's bind and web-hint phrases, the OAuth dynamic client registration name, the
    session user agent of desktop and mobile sign-ins, the `<name>:` prefix on git gateway messages,
    the platform overview the model reads, and the attribution defaults
    (`Co-Authored-By: <name> <noreply@capybarahq.com>`; the pull-request line links the upstream
    project only under the default name). The official marketplace is now named "Official
    marketplace", and messages that named the software in passing say "the platform".
  - Web: every message that named the product takes the platform name from the public meta,
    including the sign-in, binding, invitation and app consent pages. Pages that cannot
    read the kernel (the root error page, a starting kernel) say the built-in name. `check:i18n`
    rejects the literal "Capybara" in web messages (`i18n-product-name`).
  - Design: `Brand` gains `productName`, the `alt` of a theme's logo mark (else the wordmark, else
    "Logo"). The built-in `CAPYBARA` wordmark stays beside the pixel capybara whatever the name.

### Patch Changes

- fabb3e7: Markdown is parsed with the CommonMark CJK-friendly emphasis amendment
  (`micromark-extension-cjk-friendly`): `按**「框架」**来`, `**（注意）**这里` and `~~「旧」~~` render as
  strong and strikethrough instead of literal asterisks, in conversations, file previews, skill docs and
  other rendered Markdown.
- 4bb6105: Compact: the floating back button no longer pauses about half a second before its transition. The
  back settles as soon as the shell commits the route it landed on (or on the task after its
  `popstate` when no route changed) instead of waiting for a frame the browser does not render while
  a view transition's update is pending.
- 071db76: Compact: the floating back button no longer slides the page in twice. A pop the back button
  animates with a view transition sets no CSS slide on the shell's main region, so the slide does not
  run again once the transition ends.
- 582c029: Controls take the mobile sizes at the compact size class whatever the pointer, and on a touch
  device at any width (`MOBILE_SIZE_QUERY`, exported beside `TOUCH_QUERY`): a narrowed desktop window
  gets 44 px buttons, tabs and text fields with 16 px field text, as a phone does, instead of the
  28 px desktop controls. A control with text pads wider than it is tall (buttons and chips 16 at the
  sides, tabs 16, segments 16 filling a 44 high group with the selected ground drawn inset, field
  text 12 from the border); icon buttons stay square. The touch component forms (large list rows,
  the bottom sheet's touch form, drawer rows, floating buttons) follow the width too. The settings sub-nav on a phone fades at the edge it scrolls past and keeps the current item
  in view. The system font stays touch only.
- a6348e1: The compact drawer and the bottom sheets no longer scroll sideways: the drawer's conversation
  section and the account sheet's rows kept the sidebar's and an older negative margin (8 px too wide
  each), and the drawer is now a vertical-only scroller with the thin scrollbar. The account sheet's
  rows share one text column, its labels never wrap and the status line wraps inside its column. A
  bottom sheet's close button sits on the rows' edge; the options sheet's notice is styled for every
  pointer on the rows' text column. The focus an overlay moves on open draws no ring unless it was
  opened from the keyboard.
- f74b0f9: Compact (below 600) inside the desktop shell with window controls: the floating row is a flat
  title bar like the rail's band (one row as high as the controls, a hairline under it, ghost
  desktop-size menu and "…" buttons); the conversation title is plain text that drags the window and
  the title menu's items move into "…". Everywhere on compact: the floating "…" is the same size as
  the menu button and the title pill, and the page head draws no path row.
- 581c6c7: Inside the desktop shell the page path in the top row follows what precedes it (the content column's
  start padding beside the full sidebar, right after the band's sidebar toggle past a rail) instead of
  the centred content frame, and a path of the org slug alone is not shown there. The medium rail gets
  a sidebar toggle (in the desktop band after the window controls, in the browser where the expand
  button sits) that opens the full sidebar as a drawer over the content; ⌘\\ / Ctrl+\\ opens and
  closes it on medium.
- 9c46c28: Stopping a conversation's run (and an offboarding run stop) no longer misses a run that suspends
  for an approval or input at the same moment: after the stop marker is set, a run found `waiting`
  is ended directly, so it never stays waiting with the stop lost.
- bfb0fc0: An identity source can refuse an account on purpose: the SDK adds `IdentitySourceRefused` and
  `isIdentitySourceRefused`, and a login refused that way returns to the sign-in page with
  `sso.account_not_allowed` ("This account is not allowed to sign in on this platform…") instead of a
  generic provider error. The plugin's message is only logged.
- f32b8a2: Themes: the public asset route serves a theme's illustration, app icons and avatar files (only the
  files the stored definition names), the catalog import stores them, and `ThemeRef` (theme listing,
  platform default) carries `logo.illustrationUrl`, `logo.appIconUrl`, `logo.appIconMaskableUrl`,
  `decoration` and `background` (the merged `bg` of each scheme the theme defines) (#451).
- Updated dependencies [9c46c28]
- Updated dependencies [8ef62d6]
- Updated dependencies [19d5e1a]
- Updated dependencies [4f3c400]
- Updated dependencies [bfb0fc0]
- Updated dependencies [f32b8a2]
  - @capybara-hq/kernel@0.1.0-rc.66

## 0.1.0-rc.82

### Patch Changes

- 8f70749: Every unsupported permission availability carries its cause (a runtime report and a missing preview had none, which crashed the new conversation's mode menu into a 503 page); the desktop band's hairline is drawn only while the rail is shown.
- Updated dependencies [8f70749]
- Updated dependencies [10923f5]
  - @capybara-hq/kernel@0.1.0-rc.65

## 0.1.0-rc.81

### Patch Changes

- 5481127: An image generation call measures its latency once: the `model.response` hook payload and the
  returned result report the same `latencyMs` (they could differ by a millisecond).
- Updated dependencies [5481127]
- Updated dependencies [4697ec6]
  - @capybara-hq/kernel@0.1.0-rc.64

## 0.1.0-rc.80

### Minor Changes

- 59e2551: Merge the extra bootstrap manifest into the built-in one at start and in `capybara bootstrap` (`--extra-manifest`, else `bootstrap.extraManifest`), and sync its marketplaces.
- 8416855: Apply the extra bootstrap manifest's `defaultTheme` as the platform default theme at every start while the `uiTheme` setting is still the seed (a super admin's choice is never reset); the dual-replica harness takes `bootstrap.extraManifest`.

### Patch Changes

- Updated dependencies [56af2e0]
- Updated dependencies [b491e2a]
- Updated dependencies [24fa482]
- Updated dependencies [59e2551]
- Updated dependencies [8416855]
- Updated dependencies [13369a0]
  - @capybara-hq/kernel@0.1.0-rc.63

## 0.1.0-rc.79

### Patch Changes

- c93db41: Bootstrap and the compose sandbox profile move to sandbox-docker 0.1.0-rc.21, whose image stages the
  current SDK runtime: with rc.20 a current kernel refused every cloud device with "The staged
  native-files.py does not match its digest".

## 0.1.0-rc.78

No changes in this release.

## 0.1.0-rc.77

### Patch Changes

- Updated dependencies [8453226]
  - @capybara-hq/kernel@0.1.0-rc.62

## 0.1.0-rc.76

### Minor Changes

- 946c9eb: `capybara secrets rewrap` also rewraps sealed push tokens and prints their count.

### Patch Changes

- Updated dependencies [33074e1]
- Updated dependencies [12a6582]
  - @capybara-hq/kernel@0.1.0-rc.61

## 0.1.0-rc.75

No changes in this release.

## 0.1.0-rc.74

No changes in this release.

## 0.1.0-rc.73

### Patch Changes

- 0b07aa6: The approval card holds a crossing's details while it is pending: the agent's reason leads the
  card, the working directory is one line above the command, a permission crossing's reach is a
  compact list above it, and the long explanation is a short hint under Allow once. Decided or
  superseded, only the card's one line remains.

## 0.1.0-rc.72

### Patch Changes

- 072362d: Desktop onboarding: `GET /api/v1/meta` lists `appRedirectUris` (`auth.appRedirectUris` while app
  sign-in is available, else empty), so the desktop app can say before opening the browser that the
  platform does not allow it; the app token exchange answers `auth.account_disabled` (403) for an
  account that is not active instead of `app_auth.code_invalid`. `chrome@1.setAppearance` also
  carries the page's seven main color tokens (only when all are plain colors) and `singleScheme`
  under a single-scheme UI theme; the SDK gains `ChromeCapabilityV1`, `ShellChromeTokens` and
  `SHELL_CAPABILITY_KEYS.chrome`.
- 8f684ad: A local device's hello names its program run (`programRunId`, random per process). When the machine
  reconnects as a new run before answering a request, the kernel ends that request's wait at once with
  a tool error saying capybara-device restarted and the result is lost, instead of waiting out the
  command's whole timeout plus the reconnect grace.
- 4ae3971: The Platform tool takes conversation files where the web takes an upload: an agent avatar from a
  generated image, skill and plugin packages, extension packages and skill versions, passed as
  `file: { fileId }` (a device file is delivered with Deliver first). The card shows the file's name,
  size, sha256 prefix and a thumbnail, and the bytes that run are the bytes the person confirmed.
  Imports, uploads and anything else a person reviews on a web page pop up a link card to that page.
  Two new platform-ops rules keep it that way: an exclusion may not cite an upload, and an operation
  that sends the person to a web page links it or says why not (`noHandoff`).
- 44a41de: A skill with files loads on a local device again: its preparation grants the marker directory
  instead of the marker file, which the device pins as a directory (ENOTDIR, or a marker created as
  an empty directory).
- Updated dependencies [a767452]
- Updated dependencies [072362d]
- Updated dependencies [10c0ee8]
- Updated dependencies [4ae3971]
  - @capybara-hq/kernel@0.1.0-rc.60

## 0.1.0-rc.71

### Patch Changes

- e0925f9: A conversation bound to a project works in the project's root even before a run start recorded a
  snapshot (the device was offline or the read timed out); only a recorded unavailable snapshot moves
  it to the device's workspace.
- 2c2841e: The Platform tool creates connectors, sets their credentials, installs catalog items with their
  connector and config secrets, and creates channels, with every secret typed by the person on the
  confirmation card. Org admins' agents invite, revoke and manage members (never self, never an owner,
  never above the actor); an invitation link is sealed for the approver and revealed once on the web.
  Platform results can pop up a handoff card (a link to a web page, or a Connect button for OAuth).
- Updated dependencies [2c2841e]
- Updated dependencies [ff64a43]
  - @capybara-hq/kernel@0.1.0-rc.59

## 0.1.0-rc.70

### Patch Changes

- e788a1a: Person fields: a Platform write that needs a secret takes its field name in `askPerson`, and the
  person types the value on the approval card on the web; it is sealed, read once by the resumed call
  and never reaches the conversation, the audit or a log. Agents can now read and set extension
  deployment config, org config and the org's config copy through the Platform tool.
- Updated dependencies [e788a1a]
  - @capybara-hq/kernel@0.1.0-rc.58

## 0.1.0-rc.69

### Patch Changes

- 6992d56: The permission menu no longer shows "Checked when this device starts" for a device not checked yet.
- Updated dependencies [dbbd95b]
  - @capybara-hq/kernel@0.1.0-rc.57

## 0.1.0-rc.68

No changes in this release.

## 0.1.0-rc.67

### Patch Changes

- 7548c26: Bootstrap pins sandbox-docker 0.1.0-rc.20 (the R3 instance boundary: support v2, no `limits.mode`,
  the egress proxy's closed address classes and fake-IP DNS-over-HTTPS, host addresses denied) and moves
  the marketplace and the compose sandbox image builds to plugins ae438ab. sandbox-docker rc.20 needs
  kernel 0.1.0-rc.55 or later.

## 0.1.0-rc.66

### Patch Changes

- Updated dependencies [e39c372]
  - @capybara-hq/kernel@0.1.0-rc.56

## 0.1.0-rc.65

### Patch Changes

- 1efb3e1: Device sandbox settings (approval-only profiles, R3 T2). The platform's `devices.fullAccess` becomes
  `devices.outsideSandbox` (`CAPYBARA_DEVICES__OUTSIDE_SANDBOX`, admin `devicesOutsideSandbox`), and new
  hot keys `devices.network.default` / `devices.network.ceiling` (`open` or `allowlist`, admin
  `devicesNetwork`) set the device sandbox network; both are covered by the permission configuration
  fingerprint (projection version 3). The org settings `fullAccess` and `cloudNetwork` become
  `outsideSandbox` and `deviceNetwork { default, ceiling, base, extraHosts, excludedHosts }`; a default or
  ceiling above the platform's ceiling is refused with `org.network_not_allowed`, and the refusal codes
  are renamed `org.outside_sandbox_not_allowed` / `deployment.outside_sandbox_not_allowed` (new:
  `deployment.network_not_allowed`, `device.network_not_allowed`, `device.outside_sandbox_not_allowed`).
  The old config keys and environment variables are refused with a conversion message, and
  `capybara config migrate-permissions` converts a config file (an old `off` also sets
  `devices.network.ceiling: allowlist`, so nothing widens). Stored old keys are read narrower and kept in
  step until the permission configuration publication converts them. Migration `0165` adds a cloud
  device's `network_mode` and `network_hosts`, copied from an allowlist outer network snapshot.
  
  The stored-key conversion runs at every permission configuration publication and stores exactly what
  readers saw. An old `off` (platform, org, file, Nacos, environment or an invalid value) converts to
  `outsideSandbox: off` plus the allowlist network ceiling: cloud devices of such a platform or org that
  ran on the open network now get the allowlist (the conversion logs a warning naming each, with how to
  reopen it). At the version conversion, cloud devices whose old effective network was the allowlist
  (for example sandbox-mode devices under `sandbox.limits.orgHosts: within`) keep it
  (`network_mode: allowlist`).
  
  Release note: once a new replica has converted the permission configuration publication to version 3,
  rolling back to an older image is blocked (its replicas fail the publication barrier), as with B1.
- Updated dependencies [bf8c74b]
- Updated dependencies [e31f31b]
- Updated dependencies [ebeedd7]
- Updated dependencies [47e2558]
- Updated dependencies [23bee16]
- Updated dependencies [5567108]
- Updated dependencies [0c0f51f]
- Updated dependencies [d6be3f7]
- Updated dependencies [89ae9e7]
- Updated dependencies [1efb3e1]
- Updated dependencies [da0323f]
- Updated dependencies [3e02f3d]
- Updated dependencies [3ec77c8]
- Updated dependencies [859d6fc]
- Updated dependencies [d855f2f]
- Updated dependencies [f5b114c]
- Updated dependencies [b9ab9eb]
- Updated dependencies [4253de0]
- Updated dependencies [df0b43c]
- Updated dependencies [89ef174]
- Updated dependencies [00742c4]
- Updated dependencies [7f7db5f]
- Updated dependencies [7f7db5f]
- Updated dependencies [1eceaf8]
- Updated dependencies [42f9a12]
  - @capybara-hq/kernel@0.1.0-rc.55

## 0.1.0-rc.64

No changes in this release.

## 0.1.0-rc.63

### Patch Changes

- 872d26b: Native apps sign in through the browser: `POST /api/v1/app-auth/authorize` (a signed-in person's
  consent) issues a one-time code bound to a PKCE S256 challenge and a redirect URI from the new
  `auth.appRedirectUris` (default `["capybara://auth/callback"]`), and `POST /api/v1/app-auth/token`
  exchanges it once, within 60 s, for an ordinary web session of the app's own.
- 0d10b80: `GET /api/v1/meta` returns the platform icon URL when one is uploaded, and reports
  `features.appSignIn` only when `http.publicUrl` is set.
- ddc2f3c: Add the `platform.name` config field and the public `GET /api/v1/meta` discovery route (platform
  name, icon, device protocol range, features) for native clients and the installed web app.
- 1835433: The web is an installable PWA: `/manifest.webmanifest` carries the deployment's name
  (`platform.name`, "Capybara" unset) and platform icon (the app and maskable icons, else the
  Capybara set the web ships), and the page title, the iOS web app title, the favicon and the
  apple-touch-icon follow them. A signed-out browser may read the manifest and the two default PNG
  icons (the sign-in proxy skips exactly those names). The super admin's deployment settings gain
  应用图标 / App icon: upload the app icon, its maskable variant and the SVG favicon, or restore the
  default; the `/api` proxy admits 2 MiB for the icon upload.
  
  The design system exports `PAGE_BACKGROUND` (the page background per theme) for what cannot read a
  CSS variable.
- Updated dependencies [872d26b]
- Updated dependencies [0d10b80]
- Updated dependencies [6b3e60e]
- Updated dependencies [ddc2f3c]
  - @capybara-hq/kernel@0.1.0-rc.54

## 0.1.0-rc.62

### Patch Changes

- Updated dependencies [5bfad28]
  - @capybara-hq/kernel@0.1.0-rc.53

## 0.1.0-rc.61

### Patch Changes

- d91ad92: Agent map: every node (root and sub-agents) is the same bordered compact card, siblings `space.2`
  apart; the status legend moves into a tooltip on the count line; line 2 shows the model's display
  name alone, so it no longer collapses into an ellipsis behind the provider prefix.
- 8b3450b: The purpose list no longer warns that extensions cannot call models yet under an extension's
  purpose: extensions call `ctx.models.embed` / `generateImage` with their declared purposes.

## 0.1.0-rc.60

### Patch Changes

- a01098a: Images: `Read` shows images, the new `vision` model purpose reads them for models without vision,
  and `GenerateImage` returns standard-size images by default.
- Updated dependencies [a01098a]
  - @capybara-hq/kernel@0.1.0-rc.52

## 0.1.0-rc.59

### Patch Changes

- d3d88bb: The agent map is compact: every agent is a 44 px row (was a 62 px bordered card) 336 wide, siblings
  4 px apart (was 8), no box per row (hover and the open agent get a ground), the root a quiet card
  level with its first child instead of centred on a long column, and the connectors meet each row's
  centre. On a row's meta line only the model name gives way; time and tokens always stay whole.
  The count line, legend and background task rows are tighter, and the agent's summary dialog has two
  meta lines (spawner, time and tokens on one) and tighter body and footer padding.
- 7e44853: Bootstrap pins skills-core 0.1.0-rc.2 (skill-guide states the package requirements instead of a `zip -r`
  recipe); the official marketplace commit and the compose sandbox build contexts move with it.
- Updated dependencies [7e44853]
  - @capybara-hq/kernel@0.1.0-rc.51

## 0.1.0-rc.58

### Patch Changes

- Updated dependencies [1c6ca44]
- Updated dependencies [c30ec7c]
- Updated dependencies [cbf2c8f]
- Updated dependencies [2fcd0c0]
- Updated dependencies [3cb0cf5]
- Updated dependencies [7f86c80]
- Updated dependencies [32851e9]
- Updated dependencies [a45db84]
  - @capybara-hq/kernel@0.1.0-rc.50

## 0.1.0-rc.57

### Patch Changes

- eea8ef6: Model-facing text states mechanisms, contracts and limits only. Bash keeps the proxy rule general
  (no browser flag) and says "keep results in files" once; Deliver states the one-file contract and
  that an HTML file is shown on its own (no tar or CDN recipe); the skill registration errors state
  the zip package format instead of a `zip -r` recipe; Read / Glob / Grep drop the write-approval
  sentence; the ToolSearch catalog header, WebSearch (cite once, in the description), the WebFetch
  extraction prompt, Agent / SendMessage results and the Platform tool and operations lose
  duplicated or one-slip warnings ("never guess", "there is no all", "agents never decide" in every
  hint, "never remembered", old field-name hints). Platform text names pages by their English
  labels. Agent docs: `concepts.md` describes devices instead of "a sandbox per conversation", and
  the docker socket rule leaves the model-facing sandbox doc (it stays in the contributor skills).
  The new-agent AGENTS.md starter no longer repeats the platform's behaviour rules.
- 4e9bc7e: The web shows prompt suggestions in the conversation composer (Tab fills, Esc or typing dismisses
  for that run), with a 输入建议 / Prompt suggestions switch on the admin and organization settings
  pages, and labels the `cap-kernel-suggestions` queue on the admin overview.
- df19d51: The timeline shows one image placeholder per requested image up to the configured maximum of 10
  (it stopped at 4).
- Updated dependencies [b8e2313]
- Updated dependencies [2577900]
- Updated dependencies [5de7182]
- Updated dependencies [95fed18]
- Updated dependencies [bb2b304]
  - @capybara-hq/kernel@0.1.0-rc.49

## 0.1.0-rc.56

### Patch Changes

- dba64f6: Bash, its run_in_background field, TaskOutput and the background launch result now tell the model
  when the background is the right place (servers, watchers, long jobs it does not need yet) and to run
  a command whose result it needs in the foreground instead; TaskOutput is for reading logs (block
  false for servers and watchers) and collecting output after the notification.

## 0.1.0-rc.55

### Patch Changes

- ff84575: A background Bash launch no longer shows as failed in the conversation: it has no exit code yet,
  and its task's end is reported on its own.
- d3fe7c3: TaskOutput and TaskList calls get their own tool kind: a group waiting on a background task says
  "Waiting on a background task" instead of "Reading file", and done ones count as background task
  checks, not file reads.
- adb0b31: While GenerateImage runs, the conversation shows one placeholder per requested image, shaped by
  the requested aspect ratio, and the images replace them in place.
- Updated dependencies [bc6def9]
  - @capybara-hq/kernel@0.1.0-rc.48

## 0.1.0-rc.54

No changes in this release.

## 0.1.0-rc.53

### Patch Changes

- 228db64: The file-preview bootstrap pin moves to rc.3 (capybara-hq/plugins#129): the plugin drops its `html` previewer, since the kernel's built-in previewer renders HTML. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins 84a5307; every other pin already matches that commit's marketplace.
- Updated dependencies [228db64]
  - @capybara-hq/kernel@0.1.0-rc.47

## 0.1.0-rc.52

### Patch Changes

- Updated dependencies [909442f]
- Updated dependencies [909442f]
- Updated dependencies [909442f]
- Updated dependencies [909442f]
- Updated dependencies [909442f]
- Updated dependencies [909442f]
  - @capybara-hq/kernel@0.1.0-rc.46

## 0.1.0-rc.51

### Patch Changes

- 106f7c5: The file-preview bootstrap pin moves to rc.2 (capybara-hq/plugins#127): scrollbars draw as the theme's thumb on a clear track. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins d83e667, which also lists releases core had not pinned yet, so those pins move with it: openai rc.11, bailian rc.10 and ark rc.10 (image generation, capybara-hq/plugins#125) and sandbox-docker rc.19 (on core R1, capybara-hq/plugins#123).
- Updated dependencies [106f7c5]
  - @capybara-hq/kernel@0.1.0-rc.45

## 0.1.0-rc.50

### Patch Changes

- 5f6f6b1: An extension shipped in a builtin platform plugin (a `builtin: true`, not required bootstrap entry
  such as file-preview) is now enabled in every org, existing and future, like a required one: the
  org enablement helpers count live builtin platform catalog items, so its tools, previewers and
  other org-scoped capabilities work everywhere. Before, its plugin showed on with a locked switch
  while the extension stayed off in every org with no way to turn it on.
- Updated dependencies [5f6f6b1]
  - @capybara-hq/kernel@0.1.0-rc.44

## 0.1.0-rc.49

### Patch Changes

- 2c333b9: The agent form lists GenerateImage while the org's image purpose has a target, and the model purposes pages offer image models for the image purpose and hint when none is mapped.
  
  A new member-readable route, GET /api/v1/orgs/:orgId/model-purposes/available, says whether each purpose has a usable model in the org (the image purpose also needs an object store, exactly as GenerateImage does), so the agent form gates GenerateImage for every member.
- Updated dependencies [ee9a4b5]
- Updated dependencies [ade6e20]
- Updated dependencies [2c333b9]
  - @capybara-hq/kernel@0.1.0-rc.43

## 0.1.0-rc.48

### Patch Changes

- c5d2996: The file-preview bootstrap pin moves to rc.1 (capybara-hq/plugins#121): its THIRD-PARTY-LICENSES.txt covers the whole production dependency closure of the prebuilt bundles. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins c9f2fc7, which only adds that release.
- c04a4d1: `capybara config migrate-permissions --in <file> --out <file>` converts a config file (or a saved
  Nacos data id) to the new permission keys (`devices.autoMode` -> `devices.fullAccess`) in place,
  keeping every other key and comment, refuses conflicting or invalid values, never overwrites the
  output and names the environment variables to rename.
- c9fde6f: Add explicit startup CAS activation of resolved permission configuration with bounded PostgreSQL
  cancellation, idempotent retries and atomic semantic revocation. Ordinary stale restarts cannot replace
  active deployment authority. Expose the start-only `--activate-permission-config` operator option.
- 012f74e: `capybara permissions cutover report | freeze | snapshot` drive the permission runtime cutover. The
  report shows the pre-checks (local devices without a boot identity, cloud devices with unknown
  incarnations), live replicas on another version, legacy rows only an old unfenced replica writes, the
  freeze, the retirement obligations and the cloud snapshot's progress. The freeze returns only once
  its enumeration settled and records it (migration 0158); the snapshot runs the new cloud snapshot
  driver behind that barrier, under each device's lifecycle lease, idempotently and resumably. The
  report and the freeze need PostgreSQL only; `--json` prints machine-readable output.
- Add owner-scoped conversation permission reads and selected-device permission previews to the web
  query cache, preserving account isolation and direct permission API response shapes. Profile controls
  and execution changes remain gated by the coordinated runtime cutover.
- Updated dependencies [8a84219]
- Updated dependencies [c5d2996]
- Updated dependencies [ce94b4d]
- Updated dependencies [ab911e3]
- Updated dependencies [dbac47e]
- Updated dependencies [47926ef]
- Updated dependencies [2ea4298]
- Updated dependencies [2256b24]
- Updated dependencies [124eb1f]
- Updated dependencies [a4974d5]
- Updated dependencies [09de26a]
- Updated dependencies [6429c80]
- Updated dependencies [3069b5d]
- Updated dependencies [c9fde6f]
- Updated dependencies [429e837]
- Updated dependencies [2655a98]
- Updated dependencies [cdf5abd]
- Updated dependencies [e366658]
- Updated dependencies [c94c7c4]
- Updated dependencies [22617f8]
- Updated dependencies [87886a2]
- Updated dependencies [243109f]
- Updated dependencies [587dbd0]
- Updated dependencies
- Updated dependencies [28ff1e5]
- Updated dependencies [b3b3173]
- Updated dependencies [8f5af77]
- Updated dependencies [37da07e]
- Updated dependencies [46c6a52]
- Updated dependencies [6454e51]
- Updated dependencies [e826cf6]
- Updated dependencies [012f74e]
- Updated dependencies [af94040]
- Updated dependencies [dd6d426]
- Updated dependencies [0f34c66]
- Updated dependencies [0cdecf3]
- Updated dependencies [d41a57f]
- Updated dependencies [fe24223]
- Updated dependencies [61ca73e]
- Updated dependencies [bcb5d96]
  - @capybara-hq/kernel@0.1.0-rc.42

## 0.1.0-rc.47

### Patch Changes

- 2e95df3: New deployments get the official file previewer: `@capybara-hq/plugin-file-preview` rc.0 is a builtin bootstrap plugin (code, zip, xlsx, docx, pdf, svg and html previews in the conversation's right panel). The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins 7b9ad17, which only adds that plugin.
- Updated dependencies [2e95df3]
  - @capybara-hq/kernel@0.1.0-rc.41

## 0.1.0-rc.46

### Patch Changes

- a9b728b: Bootstrap plugins move to the official marketplace at 662be35: connector-mcp rc.11, connector-openapi rc.12 and deepseek rc.10 request org-set hosts through `ctx.net.fetch`; the other preinstalls and the sandbox-docker build contexts follow the same commit.
- Updated dependencies [a9b728b]
  - @capybara-hq/kernel@0.1.0-rc.40

## 0.1.0-rc.45

### Patch Changes

- c14f7ff: Files a person sends with a message join the conversation's files: `GET …/conversations/:id/files`
  lists them with the delivered files, newest first, marked `origin: "uploaded"` (each delivered file
  is `origin: "delivered"`), and the content, previewer, preview and embed-token routes accept their
  ids. Only ready chat uploads bound to that conversation in that org count, read under the
  conversation's access as before. An attachment whose stored object no longer matches the size and
  etag finalize recorded is `removed` and refused by the content, previewer, preview and embed-token
  routes. Sending a message with files publishes `changed: files`. On the web, a sent file opens in
  the right panel once listed (it downloads until then; images still zoom in the thread), its chip
  has a download button, and uploaded files are marked 上传 / Uploaded in the file switchers.
- 517d638: Embeds may start Web Workers (`worker-src blob:`).
- d5d0e76: Image preview is a full-screen viewer instead of a dialog: the image starts fit to the window and
  zooms 10% to 800% by wheel, pinch and toolbar, pans by dragging, and a double click toggles fit and
  100%. The top bar offers open in new tab, download and close; the images of one message switch with
  the arrow keys. A sent image and the right panel's image preview both open it.
- Updated dependencies [c14f7ff]
  - @capybara-hq/kernel@0.1.0-rc.39

## 0.1.0-rc.44

### Patch Changes

- c7534e0: The core connector fixtures (`fake-connector`, `fake-openapi`) request through `ctx.net.fetch`
  with the call's `orgId` and no longer take an `allowInsecureLoopback` deployment config: test
  kernels set the kernel's `net.allowInsecureLoopback` instead (`testKernelConfig` and the replica
  runner do). The `net.*` config descriptions state that the switch lifts every loopback refusal and
  that an org's allowed internal https hosts must be listed in `net.noProxy` when `net.httpsProxy` is
  set.
  Their endpoint schemas accept http and https; `ctx.net` decides reachability at request time.
- 9f3303d: Upgrade Next.js to 16.4.6 (security)
- 9d7f620: The runs of one org append in parallel: the run loop's own writes (event appends, model output and
  usage, checkpoints, the suspend) are admitted under a shared transaction-scoped advisory lock per
  org instead of the org row lock. Every other fenced write, and every write inside a tool step,
  still takes the org row first, so tool steps stay serialized per org. Org deletion and offboarding
  take the advisory lock exclusively first, so they wait for the admitted writes and are not starved
  by them.
- Updated dependencies [c7534e0]
- Updated dependencies [23f7d29]
- Updated dependencies [b55e386]
- Updated dependencies [ac345b2]
- Updated dependencies [9d7f620]
  - @capybara-hq/kernel@0.1.0-rc.38

## 0.1.0-rc.43

No changes in this release.

## 0.1.0-rc.42

### Patch Changes

- c0a1184: Design review fixes: release-candidate tool keys in frozen sub-agent definitions are rewritten
  (migration 0144); readiness counts only the model services an organization can see and turn on; the
  notice of an unreadable template skill is shown with the sub-agent's task; a process that swallowed
  a fatal event stops gracefully and exits 1; a switch-on whose install vanished answers a retryable
  conflict; the web labels the git push policy audit action, enables a disabled model service from
  `/admin/models`, repairs an unreadable forbidden list from its notice and shares one Load more.
- 8f1950d: Drop the `legacy_format` extension status and the `catalog.legacy_format` / `extension.legacy_format`
  error codes: a package without `.capybara-plugin/plugin.json` is refused as an ordinary invalid
  package whose message names the expected manifest path.
- 4e871ad: More release-candidate compatibility removed before 0.1.0: the deprecated
  `POST /api/v1/orgs/:orgId/conversations/:id/queue` alias is gone (send with `…/messages`).
  Migration 0140 removes the history-only forms of agent definitions (an enabled `tools` list,
  `skills.orgSkills` / `skills.pinned`) from agent versions, logged sub-agent definitions and eval
  snapshots, fills both lists of every logged follow-up narrowing and drops `selectedSkills` from
  agent template versions; the kernel no longer reads those forms. Saving an agent with a policy for
  a builtin that no longer exists (`SkillWrite`) is now refused like any unknown key instead of being
  dropped silently.
  Migration 0141 deletes the plugin install ledger rows of org skills and agent templates without
  plugin provenance (shared by the org as its own items, or its own rows an old install added a
  version to; recorded before ruling P3-46); the uninstall no longer checks for promoted rows.
  Log events no longer accept the shapes of older logs: `compaction_summary` requires `savedTokens`
  and `step`, `compaction_failed` requires `step`, and `approval_requested` requires `requestedFor`
  and `approverRole` (each nullable); the web reads `savedTokens` as always present.
  Migration 0142 fills those fields on rows logged before they existed (`savedTokens` 0, `step` from
  the run's compaction usage, the approver fields from the approval row).
- e30fef0: No compatibility with release-candidate data before 0.1.0: migration 0139 rewrites the old tool
  keys left in agent versions and templates, deletes the tool grants migration 0063 could not map and
  renames the pre-rename connector audit actions (`app.created` and so on), and the kernel drops the
  readers that mapped them on every load (in-flight old tool keys, the eval replay mapping and
  `legacyKeyMatch`, the `tools.legacy_key_unmapped` startup notice, the audit action aliases). Also
  removed: the removal of retired BullMQ job schedulers at worker start, the reading of a second
  `cap_rt` cookie (the one on the old `/api/v1/auth` path is only cleared), the warning about the retired `CAPYBARA_SUBAGENTS__MAX_CONCURRENT_PER_RUN`
  variable, `aliasOf` in `GET …/conversations/:id/tools`, and the run context's fallback for messages
  that recorded no zone or language.
- c122975: `model-provider@1` is removed before 0.1.0 (no plugin provides it): the SDK drops
  `ModelProviderV1`, `ModelInfoV1`, `ModelRequestV1`, the `@1` constant
  `MODEL_PROVIDER_EXTENSION_POINT`, the deprecated `ModelInfo.capabilities.effort` and
  `ModelRequest.effort`; `EXTENSION_POINTS["model-provider"].majors` is `[2]`, so the kernel refuses
  to load a plugin providing `@1`, and its `@1` adapter is gone. `MODEL_PROVIDER_EXTENSION_POINT_V2`
  stays the constant to provide. The conformance suite in `@capybara-hq/testing` runs only `@2`
  targets: `ConformanceTarget` no longer has `contract` (drop `contract: 2`; `plugin` is required).
  The kernel's model list cache keys no longer carry the contract major.
- dbfed21: Org admins set a connector's default git push policy (allow / ask / deny) on its settings page, the
  new `PUT …/connectors/:connectorId/git-push-policy` route or the Platform operation
  `connectors.set-git-push-policy` (which may only tighten it). Members see their standing push
  decisions per repository on the connector's permissions sheet and can clear them.
- 4992759: Plugin installs drop the unused `upgrading` status: migration 0138 turns any such row into
  `installed` and tightens the status check; the kernel reads one set of live install statuses.
- 9077604: Add `capybara secrets rewrap`: after a master key rotation it rewraps every org data key and pending
  initial password sealed with a key in `masterKeyPrevious` with the current `masterKey`, in batches,
  idempotently, printing counts and never a key. The kernel's `rewrapDataKeys` becomes
  `rewrapToCurrentMasterKey` (batched, both tables, checks every key in use first) plus
  `rewrapMasterKeys` for the CLI. The deployment guide has a zero-downtime rotation runbook.
- 3ee2265: `model_call.request.toolsOmitted` records that the kernel left a step's tools out because the model
  has no tool support; the tool-change notice reads it instead of matching the reminder text.
  Pinned skills are gone from request building: `skills_catalog` has no `pinned`, the pinned blocks
  and notices are no longer rendered, and the `pinned_changed` drift reason is removed.
  `model_call.request` requires `tools`, `params`, `absorbedUpToSeq` and `maxOutputTokens`, and
  records `media` with `mediaBudgetBytes`; request building, compaction and the web no longer treat
  a call without `absorbedUpToSeq` as having taken in everything before it, and step replay no longer
  refuses such recordings (`eval.recording_unsupported` is gone).
  Migration 0143 fills those fields on `model_call` rows (and eval snapshots) logged before they
  existed, with the values the old readers assumed: `absorbedUpToSeq` the call's own seq, no tools
  marked `toolsOmitted`, empty `params`, and the default media budget where `media` was recorded.
- 0543a28: A model provider is now on in an organization only when the organization enabled it (its extension
  switch on, or a required bootstrap plugin), like every other extension. A provider an organization
  never enabled is absent from its model lists and catalog and resolves to `agent.model_unavailable`
  ("not enabled in this organization").
  Org readiness (`GET /orgs/:orgId/readiness`, `agents.readiness`, computed once in
  `ReadinessService`) answers `modelProvider: "org_fixable"` with `orgFixableProviders` (each provider
  with its reason: `not_enabled`, or `needs_config` when it is on but waits for the org's own config)
  when an org admin can make a provider the platform offers usable, and `none` when only the super
  admin can help.
- 6d39796: One place to set up a model: the setup checklist, the run row's fix entry and the models pages lead
  to `/admin/models` (super admins: the platform's model services with their deployment config in a
  Sheet, and the marketplace's model services not installed yet with 安装) or `/settings/models` (org
  admins: the model services offered to the org with 启用 and 配置 inline). While the platform has a
  provider the org can turn on or configure (readiness `org_fixable`), the setup step and the page
  guide the org admins (a super admin too, when one of them) to Settings → Models instead of the admin
  console; members wait for an org admin.
- 09965db: Org admins can read their organization's audit log: `GET /api/v1/orgs/:orgId/audit` (keyset paged,
  optional action prefix, never an event's detail), the `orgs.audit` Platform operation and the
  organization settings page 审计日志 / Audit log. The super admin's `GET /api/v1/admin/audit` takes
  an optional `orgId` and both routes an optional `action` prefix.
- a7ce103: Org security settings fail narrow: an unreadable stored `sandboxToolPolicy` reads as `ask` and an
  unreadable scheduled-task `forbiddenTools` list fails unattended runs and refuses new task grants
  (both logged with the org id) until an org admin saves it again; the settings page shows a notice
  and its Save repairs the list, and unrelated settings writes no longer reset it to empty.
- 001648a: Share one run-liveness helper across run queueing, the execution fence, the orphan check and
  deletion, and stop only the live conversations of a deleted organization, recording the
  `org_deleted` stop reason.
- 4c9cc0c: Remove the deprecated UI `place` key, `PLACE_SLOTS`, `UiPlace`, `slotRefOf` and `aliasOf` from the
  plugin SDK: a UI contribution names its `slot`, which is now required. `resolveUiSlots` no longer
  returns `deprecatedPlace`, and `capybara-plugin check` drops the `ui-place-deprecated` rule.
- 8f02aba: Replay guarantees zero drift only for logs written by the current format: the frozen
  release-candidate texts and the drift reasons `legacy_event` and `text_inline_threshold` (a log
  recorded before the 8 000-character text inline threshold) are gone. The line
  restored after a compaction now reads "Skills invoked earlier in this conversation", since it also
  names the template skills the kernel writes at a sub-agent's start.
- e6ac5dc: Honour a provider's retry-after on the same model for up to 5 minutes (and within the run's
  remaining deadline) instead of failing or falling back after 10 seconds.
- 5f9a8a8: Owe a plugin's scope sync from its extension's deploy (enable, upgrade, approval) and the import
  commit instead of a post-deploy add, a delayed backstop and an in-process reconcile wait; fan an
  item's sync out to one job per chunk of orgs, all scope jobs sharing one BullMQ retry policy.
- 3324504: A process that swallowed an unhandled rejection or uncaught exception now answers `/readyz` with 503
  at once, stops gracefully (the SIGTERM drain) and exits with 1, so any restart policy replaces it
  (`/healthz` stays 200).
- 154bfef: Start a template sub-agent with its skills written as skill invocation messages instead of a
  preamble line asking it to load them; the web shows them with the sub-agent's task.
- ee468de: Label the plugin review's npm provenance as an unverified attestation.
- c452bfe: An org's new plugin version applied at once, and the platform's import-and-update, no longer owe
  a scope sync from the import's commit: the update that follows owes it with its own commit. The
  early sync ran while the update moved the extension, installed the old version in the owner org
  mid-update and made the update refuse its own preview (`plugin.upgrade_stale`).
- Updated dependencies [d522c01]
- Updated dependencies [c0a1184]
- Updated dependencies [8f1950d]
- Updated dependencies [4e871ad]
- Updated dependencies [e30fef0]
- Updated dependencies [c122975]
- Updated dependencies [dbfed21]
- Updated dependencies [4992759]
- Updated dependencies [9077604]
- Updated dependencies [3ee2265]
- Updated dependencies [0543a28]
- Updated dependencies [09965db]
- Updated dependencies [a7ce103]
- Updated dependencies [001648a]
- Updated dependencies [2882379]
- Updated dependencies [8f02aba]
- Updated dependencies [e6ac5dc]
- Updated dependencies [5f9a8a8]
- Updated dependencies [0a76603]
- Updated dependencies [3324504]
- Updated dependencies [154bfef]
- Updated dependencies [243734a]
- Updated dependencies [c452bfe]
  - @capybara-hq/kernel@0.1.0-rc.37

## 0.1.0-rc.41

### Patch Changes

- 3385a6d: Chat attachments accept mainstream office documents, archives and source files by extension
  (`attachments.allowedExtensions`, about ninety defaults), because their content types disagree between
  browsers and systems — an `html`, `py`, `ts` or legacy `doc` file could not be attached before. The
  composer's picker offers the extensions and the refusal names them beside the media types.

## 0.1.0-rc.40

No changes in this release.

## 0.1.0-rc.39

### Patch Changes

- 28e692b: Bootstrap pins follow the plugins repository at `05d00a9`: `object-store-s3` 0.1.0-rc.9 → 0.1.0-rc.10
  (it now reports its objects' unsigned URI, so the attachments-on-demand reference reads
  `s3://<bucket>/…`) and `todo` 0.1.0-rc.10 → 0.1.0-rc.11. The compose files' sandbox build contexts
  move to the same commit.

## 0.1.0-rc.38

No changes in this release.

## 0.1.0-rc.37

### Patch Changes

- d9636b0: Setup checklist: when the platform offers a model provider the org can switch on or configure
  (the preinstalled providers are opt-in per org), org admins and super admins go to the org's
  extensions page (model tab) instead of being told to wait for a super admin; readiness gains
  `orgCanAddModel`.
- Updated dependencies [d9636b0]
  - @capybara-hq/kernel@0.1.0-rc.36

## 0.1.0-rc.36

### Patch Changes

- ae01833: Keep IM binding confirmation and cancel disabled until their browser handlers are ready after sign-in.
- fb9afe0: Carry current mode ceilings on local stat and readFile requests so project context loads before
  any command and reads cannot inherit a stale wider command decision. Device protocol v2 requires
  a matching kernel and device upgrade; existing credentials and device files remain valid.
- 50eaf97: Use Webpack in the development web server to avoid repeated Turbopack HMR reloads.
  Preserve design cascade layers when expanding stylesheet imports for Webpack development.
  Make the HTTP login notice conditional on sign-in problems because the browser origin does not
  reveal the server's cookie settings.
- Updated dependencies [c412cf3]
- Updated dependencies [fb9afe0]
  - @capybara-hq/kernel@0.1.0-rc.35

## 0.1.0-rc.35

### Patch Changes

- abf2e18: The sandbox-docker bootstrap pin moves to rc.16 (capybara-hq/plugins 85aaf65): a cloud Docker device
  answers the `list` and `scan` calls, so its projects can be added and scanned from the device page.
  The compose sandbox build contexts point at the same commit.
- a6b1441: An organization's sandbox network follows the platform: it stores the hosts it adds and drops
  (`cloudNetwork: { mode?, base?, extraHosts?, excludedHosts? }`) instead of a copy of
  `sandbox.limits.allowHosts`, and approving a network request adds only the requested hosts, so
  platform changes keep reaching it. The new `sandbox.limits.orgHosts: within` makes the platform
  allowlist a ceiling organizations cannot go beyond (default `extend`). The settings responses carry
  the computed `effectiveNetwork`; `deployment.cloudNetwork` is now `{ allowHosts, orgHosts, off }`.
  Migration 0134 keeps each organization's current list exactly; see docs/deploy/upgrade.md.
- Updated dependencies [abf2e18]
- Updated dependencies [a6b1441]
- Updated dependencies [a5a4c79]
  - @capybara-hq/kernel@0.1.0-rc.34

## 0.1.0-rc.34

### Minor Changes

- 19506a3: Projects: a device's owner adds project directories on the device's 设置 view (suggestions from the
  device, the path relative to the workspace or the home by mode), a new conversation binds one from
  the composer's device menu (自由模式 by default), the conversation header shows the project and
  whether its `AGENTS.md` was loaded or why it is unavailable, and the `/` palette lists the
  project's skills in their own group. The kernel side ships in the same images.

### Patch Changes

- Updated dependencies [19506a3]
- Updated dependencies [4ea1d3f]
  - @capybara-hq/kernel@0.1.0-rc.33

## 0.1.0-rc.33

### Patch Changes

- 220a782: Breaking for route authors: every `permissions.http` entry declares `access` (`public`, `embed`,
  `member` or `admin`) instead of `public?: boolean`. A route handler is called with the caller the
  kernel resolved (`ctx.http.route(method, path, (req, caller) => ...)`, `RouteCaller`); `member` and
  `admin` routes mount under `/plugins/<name>/orgs/:orgId<path>`, `embed` routes live under `/ui/`,
  and an embed contribution's `path` must be declared as a `public` GET. An `embed` caller carries the
  token's `exp` (Unix seconds), so a long-lived handler can end when the token does. The
  `@capybara-hq/testing` fixtures declare access. `capybara-plugin check` fails a manifest whose route
  has no valid `access`, and plugin import refuses it. Existing deployments must re-approve every
  extension that declares routes, because the approved permissions change.
- Updated dependencies [220a782]
  - @capybara-hq/kernel@0.1.0-rc.32

## 0.1.0-rc.32

### Patch Changes

- 5e3cee2: Auto mode correctness (auto mode hardening spec §3, §5). Approving a network request adds its
  hosts without turning an open cloud network into an allowlist. `platform.me` reports a new
  device's mode and network from `effectiveDevicePolicy`. `sandbox.tiers`,
  `sandbox.limits.devHosts` and `sandbox.limits.egress: "open"` in the loaded config now fail
  startup with an error naming `devices.autoMode` and `cloudNetwork`; the startup warning fires when
  the sandbox provider sets `refuseOpenNetwork` while an org can be on the open network. A cloud
  device's owner may send it back to auto (`PATCH /devices/:id { mode: null }`, web session only;
  an API token gets `device.mode_requires_session`), and the device view names the network sandbox
  mode gives it (`mode.sandboxNetwork`). The device page confirms a cloud device's mode switch in
  a dialog naming the network it will reach, and a card that cannot be chosen says why. The
  open-network refusal text is provider-neutral.
- 54d9c50: The sandbox-docker bootstrap pin moves to rc.15 (capybara-hq/plugins 08074e9): the egress proxy
  refuses the Azure WireServer address and the deployment's `deniedCidrs`, and an open-public
  instance made before `refuseOpenNetwork` is recreated. The compose sandbox build contexts point at
  the same commit.
- d8bddcf: OAuth discovery, client registration and token requests, npm registry downloads (packument,
  tarball, a marketplace's `tarball` URL, the bootstrap download) and npm provenance now go through
  the kernel's network rules (`packages/kernel/src/net`): a host must resolve to public addresses
  unless `marketplaces.allowPrivateHosts` lists it, the connection is pinned to the checked address,
  redirects are never followed, and https requests tunnel through `net.httpsProxy`. An OAuth URL
  whose host is private fails with reason `address_refused` and says how to allow it. The configured
  `packages.npmRegistry` origin stays trusted (an internal or `http://` registry keeps working); a
  deployment with `net.httpsProxy` and an internal https registry lists it in `net.noProxy`.
  
  Migration: `NODE_USE_ENV_PROXY=1` / `HTTPS_PROXY` no longer route these requests (the kernel sets
  its own connection). A deployment that relied on them sets `net.httpsProxy` instead, and lists an
  internal https npm registry in `net.noProxy`.
- 7e71aed: A call to a tool that the step's request did not load (ToolSearch mode) now carries a display-only
  `not_loaded` view. It is expected behaviour — the kernel tells the model to load the tool with
  `ToolSearch` and the model retries — so the conversation shows it as a neutral "需先加载工具" /
  "Load the tool first" notice instead of a failure, and the tool group's header no longer counts it
  as failed. The model-facing result is unchanged (`isError: true`, the same message).
- Updated dependencies [5e3cee2]
- Updated dependencies [54d9c50]
- Updated dependencies [96d1df3]
- Updated dependencies [1dce2fe]
- Updated dependencies [aef5036]
- Updated dependencies [d8bddcf]
- Updated dependencies [7e71aed]
- Updated dependencies [d3ba1d8]
  - @capybara-hq/kernel@0.1.0-rc.31

## 0.1.0-rc.31

### Patch Changes

- 42ed68e: Bootstrap pins move to the plugin versions the official marketplace lists at capybara-hq/plugins
  ce9c71ed, the release that ships the auto-mode sandbox network policy (openai-compatible rc.10,
  object-store-s3 rc.9, sandbox-docker rc.14, skills-core rc.1, the rest likewise). The compose
  sandbox build contexts point at the same commit.
- 73afa8f: The device page is one head and two views: its name band is the page's head (a new `DetailPage`
  form, `header.titleHidden`) with the 概览 / 设置 tab row under it, 概览 shows values only (network
  hosts, resources, the machine's system, files, recent changes) and 设置 holds every control as
  settings sections — the run mode as card radios with one consequence each, the network allowlist
  with an add dialog, disconnect, and a danger zone for delete. The page's one-off mode scale is gone,
  and the sandbox mode reason reads as a statement instead of repeating the mode it already shows.
- Updated dependencies [42ed68e]
- Updated dependencies [5e232e6]
  - @capybara-hq/kernel@0.1.0-rc.30

## 0.1.0-rc.30

### Minor Changes

- 059fa71: Agent-created git commits and pull requests now carry a configurable attribution line. The
  deployment defaults live in the startup config `attribution` (commit, pr, sessionUrl) and in the
  admin console's settings; an agent's definition may follow them, use its own values or turn
  attribution off. The effective values are recorded at run start in the conversation's run context,
  so replay reproduces the instruction exactly; the kernel instructs the model and never rewrites git
  history.
- caa4575: Auto mode: a device runs in `auto` (commands with the environment's own capability, guarded by
  command review) or `sandbox`. The platform's `devices.autoMode` switch and the org's `autoMode` and
  `cloudNetwork` settings replace the sandbox tiers and the org egress setting; `/admin/settings`
  shows the platform's switch with where it comes from, `/settings/sandbox` holds the org's auto mode
  and the cloud devices' sandbox-mode network, and a device page shows its mode, the 自动 / 沙箱
  switch and its network (sandbox mode only). A command the review holds appears as its own approval
  card in the conversation and in the inbox.
  
  Migration 0130 drops `devices.tier` and the `sandboxTiers` setting, so this is not a rolling update:
  on a deployment with more than one replica, drain or stop the old `api`, `worker`, `gateway` and
  `web` replicas before running `capybara migrate`.

### Patch Changes

- Updated dependencies [059fa71]
- Updated dependencies [caa4575]
  - @capybara-hq/kernel@0.1.0-rc.29

## 0.1.0-rc.29

### Patch Changes

- 87f0426: Turning a plugin back on no longer asks for the input of a connector template whose connector an
  earlier switch-off kept: the org item detail marks such a template `connected` and the enable wizard
  skips its step, saying the existing connector is kept (the install reuses it unchanged); an install
  whose kept connector is deleted between planning and running now fails with
  `catalog.connector_removed` (retry it) instead of finishing without a connector.
- 3414c94: Switching a plugin off now switches off the connectors recorded on its install (migration 0129 adds
  `connectors.disabled_by_plugin_id`): their endpoint and credentials stay, their tools stop being
  offered, and the switch-off preview lists them as disabled with the plugin instead of kept on.
  Switching the plugin back on reuses those connectors and switches them back on, except one an org
  admin disabled by hand; deleting a connector stays possible and permanent, and a failed install's
  rollback still deletes the connectors it created.
- 59f82a3: The api role serves the git gateway `GET` / `POST /git/v1/<host>/<owner>/<repo>/…`: git smart-HTTP
  for sandboxes, authenticated by a run ticket (`Authorization: Bearer`), relayed to the host with the
  actor's connector credential (re-resolved per request), streamed both ways with no redirects, only
  the spec's headers, a byte cap per run, a per-org concurrency cap and an idle timeout. Pushes follow
  the `git_push` policy before any byte reaches the host; a held or refused push is answered in git's
  own protocol (`remote: Capybara: …`) and recorded for the exec.
- 233af93: Git pushes through the gateway follow a per-connector policy `git_push` (default ask, migration
  0127 `connectors.git_push_policy`). An ask is an approval of kind `git` (`approval_requested.git`,
  display only): 「这次允许」 is a run grant, 「这个仓库一直允许」 the member's
  `git_push:<host>/<owner>/<repo>` allow. Scheduled tasks accept `git:push` and
  `git:push:<owner>/<repo>` grants; an unattended run without one is refused and records the missing
  grant.
- 907f908: Connectors carry a git source: the create body accepts `git` (the SDK's `GitSourceSchema`), a
  template's `git` is stored at install and on template updates (`connectors.git_hosts`), and an org
  admin can turn on `useForGit` for an org-credential connector. `GitSources.sourcesFor` picks one
  connector per git host for an actor (own personal credential, org connectors only with
  `useForGit`, the org's `gitGateway.hostSources` pick, else OAuth, else the oldest; nothing for
  anonymous guests). `Credentials.gitAuthorization` builds the Basic value inside `Credentials`;
  `GitIdentities` reads the GitHub name and noreply address once (cached 24 h). An invalid stored
  `gitGateway` org setting now reads as off.
- f453e56: Scheduled-task tools can deliver to an IM chat: `ScheduleCreate` / `ScheduleUpdate` take
  `mode: "chat"` with `chat { connectionId, chatId, chatType?, agentId? }` (the chat's agent is
  nested, defaulting to the run's agent), and the new `ScheduleTargets` tool lists the chats the
  caller can deliver to (the same data as `schedules.chat-targets`). A chat whose channel extension
  is disabled in the org is no longer offered or accepted at create or update, and a run skipped for
  it records `plugin_disabled` instead of `target_gone`.
- Updated dependencies [87f0426]
- Updated dependencies [3414c94]
- Updated dependencies [59f82a3]
- Updated dependencies [233af93]
- Updated dependencies [907f908]
- Updated dependencies [f453e56]
  - @capybara-hq/kernel@0.1.0-rc.28

## 0.1.0-rc.28

### Patch Changes

- 188af9d: A confirmed plugin import stops reading the staging it consumed (the error card that flashed before
  the navigation landed); an extension component asks for its view after mount, not from its render;
  extension pages draw no single-tab bar; the client API forwards the design system's `Select`, so a
  client component offers a plugin's choices in the product's own dropdown rather than the browser's;
  switching a plugin back on takes back the connector an earlier switch-off kept for agents instead
  of creating a second one (which failed on the slug); a connector slug may equal an installed
  extension's name (their tool keys stay apart, `mcp__` against `plugin__`), so a template whose
  default slug is its plugin's name (slack, github) configures as it is; a default-off connector
  template an admin switched on in the org asks for its input at install, as the install is what
  creates its connector (before, the wizard hid the fields and the install refused).
- Updated dependencies [188af9d]
  - @capybara-hq/kernel@0.1.0-rc.27

## 0.1.0-rc.27

### Patch Changes

- 8770eeb: The scheduled tasks page opens on the calendar: 日历 is the first tab and the default (`/schedules`), the list moves to `?view=list`; a remembered choice still wins.
- 47ef322: A person's stop of a conversation now stops every running sub-agent below it too, and the
  conversation stays stopped: no sub-agent finish or report starts it again until the next message,
  whose run sees what they delivered. The conversation's own background Bash tasks keep running.
- b6b8d13: TaskOutput given a sub-agent's agentId answers where its report arrives instead of failing the call; TaskStop still refuses it.
- 3c7c8bf: Device policy changes record their intent before the call. Before a `policy` op is sent, one
  transaction writes the op on the machine's row (who asked, for which network ask), audits
  `device.policy_requested` and owes a `device-op-resolve` job for when the op can no longer reach the
  machine; the outcome is recorded after the call: `device.policy_changed` when applied,
  `device.policy_failed` when refused or never received, `device.policy_unknown` when no answer came.
  A crash between the call and the record no longer leaves a changed device without an audit: the
  job asks the machine what became of the op (`policyStatus`, never sending the change again), and
  a machine that is offline reports it in its next hello (`recentOps`), recorded late. Policy changes
  now need a `capybara-device` that announces `policyOpId`; an older one is told to update.
  `device.policy_changed` no longer carries `confirmed`.
  
  Network asks decide on that intent. 「这台设备一直允许」 records the intent (naming the ask) before
  the device is called, and the ask's decision and the op's outcome are written in one transaction;
  a change applied after the ask closed is audited `device.network_allowed` with `late: true` in that
  same transaction. When the process stops between the call and the record, the resolve job approves
  the still-pending ask (`always`, by the person who chose it) and resumes its run if the device
  applied the change; otherwise the ask stays pending with the reason (`detail.attempt`, an
  `approval_updated` event) and the card says why. A device is asked only when its program announces
  `policyOpId`. The device page lists changes the machine did not confirm or that did not take
  effect (the view's `confirmed` is replaced by `outcome`).
- bb931fd: Transactional outbox follow-ups. Retrying a dead outbox row that is owed again twice while it is
  retried answers 409 `conflict` instead of an internal error, and its audit detail always names the
  row's own queue and job. A run job that read a run as queued before a stop ended it records no
  skills catalog or run context for it. Allowing hosts always on a device no longer reports success
  when the request was approved meanwhile with other hosts and the device did not confirm this
  change. On the admin overview, a dead outbox list that cannot be read shows the group's
  unavailable state with retry instead of a bare count.
  A stop that lands while the context providers are asked appends no plugin context after the run
  ended; a deleted org's runs are no "queue lost jobs" report and its usage is still reported; a
  worker fails a maintenance job it does not know so a newer replica retries it.
- Updated dependencies [76828c0]
- Updated dependencies [47ef322]
- Updated dependencies [b6b8d13]
- Updated dependencies [a9f726b]
- Updated dependencies [3c7c8bf]
- Updated dependencies [bb931fd]
  - @capybara-hq/kernel@0.1.0-rc.26

## 0.1.0-rc.26

### Patch Changes

- b177905: The compose files and test containers run PostgreSQL 17 with pgvector (`pgvector/pgvector:pg17`),
  and migration 0123 creates the `vector` extension in `public` when the server offers it and the
  migrating role may create it; otherwise it only raises a notice, and plugins fall back to `real[]`.
  `@capybara-hq/testing` exports `startPostgresContainer` (with an `image` option) and `TEST_PG_IMAGE`.
- Updated dependencies [fc46148]
- Updated dependencies [23c16d8]
- Updated dependencies [b7e70f7]
- Updated dependencies [b177905]
- Updated dependencies [fcfabb4]
- Updated dependencies [b4d2b44]
- Updated dependencies [240801c]
  - @capybara-hq/kernel@0.1.0-rc.25

## 0.1.0-rc.25

### Patch Changes

- 4807c1f: The `Bash` description tells the model that tools ignoring HTTP(S)_PROXY, such as browsers, need
  the proxy passed explicitly (Chromium: `--proxy-server=$HTTPS_PROXY`).
- ba36733: A device's recent sandbox changes now list the policy changes its owner makes on the machine
  (`capybara-device policy ...`: tier from and to, localhost, allowed domains added and removed,
  isolation, remote grants) as 本机 beside the web's, each change once.
- 67e6ad5: A local OS-sandboxed device now kills what a foreground command leaves running (`server &`,
  `nohup …`) when the command ends, by its process group and by a per-command marker for processes
  that left the group. Inside the sandbox no later command could signal them, so they leaked. A
  background task launch, whose command starts with the new `BACKGROUND_LAUNCH_LINE`
  (`@capybara-hq/plugin-sdk`), keeps what it starts. The `Bash` description tells the model to use
  `run_in_background` for servers and watchers.
- 916b1d0: An extension's properties section whose schema view has nothing to show (no blocks, or only empty
  lists) is no longer drawn: no header, badge or empty state until it has content (the todo
  section before the agent's first to-do), and no skeleton during its first load.
  
  The bootstrap `todo` plugin moves to 0.1.0-rc.8 (the plugins marketplace at 4bfd588): the list is
  titled 「待办」 / "Todos" and its properties section stays hidden until the first to-do.
- 9370947: Updating an installed platform plugin to a newer version is one wizard: 更新到 vX on the admin
  plugin list, the plugin's page and the marketplace tab stages the version and shows the import
  review, then the platform update preview; one confirm applies both (`GET
  /api/v1/admin/catalog/imports/:stagingId/update-preview`, `POST …/imports/:stagingId/update`).
  Cancelling writes nothing; an update failing after the import says so (409
  `plugin.imported_not_updated`) and leaves the platform on its version. An installed plugin is no
  longer imported on its own; the 版本 tab moves the platform to another imported version (更新到 /
  回退到). A plugin not installed yet shows 安装 instead of 导入 / 引入.
- 73c1232: Org-side plugin wording follows install/update: 申请安装, 已安装, 不能安装; the audit reads 安装了插件.
- 3a884eb: A cloud sandbox provider that refuses a device's tier (for example sandbox-docker or sandbox-e2b with
  `openEgress: "off"` at the open tier) now gives the model an actionable tool error
  (`sandbox.tier_refused`) instead of a generic failure; any other failed create is
  `sandbox.create_failed`. TaskOutput and TaskStop called with a sub-agent's agentId say that its
  report arrives as a notification, so the model stops polling for it.
  
  The bootstrap plugins move to the plugins marketplace at 3750cf7: sandbox-docker 0.1.0-rc.12 (sandbox
  tiers, `openEgress` defaulting to `proxy`; rc.10 refused the open tier by default), and the other
  pins to the versions built on plugin-sdk rc.17. The compose sandbox image contexts follow the commit.
- 46fda48: A scheduled task calendar read: `GET /api/v1/orgs/:orgId/schedules/calendar` (and the Platform
  operation `schedules.calendar`) returns a range's recorded runs and the planned occurrences the
  scheduler will fire, from its own ticker, with dense task-days summarized per day.
- 42b1637: The scheduled tasks calendar on `/schedules`: 列表 / 日历 tabs in the page head (remembered per
  browser), a week and a month of recorded and planned runs, dense tasks collapsed per day, the run
  panel (from the address hash) with the run, its conversation and the task, the admin 全组织 scope
  and the phone's agenda.
- e2731bd: New builtin tool `TaskList`, offered with `Bash` like `TaskOutput` and `TaskStop`: it lists the
  conversation's own background tasks (running first, then the 20 most recently finished, with id,
  description, status, elapsed time, exit code and output file) and the sub-agents it dispatched.
  Read-only and allowed by default; `status: "running"` lists only what still runs. `TaskOutput`'s
  not-found error and the `Bash` description point to it.
- c619811: A transactional outbox: work that must follow a commit is a row in `capybara.outbox` written in the
  same transaction (`OutboxService.add`), delivered right after the commit by a fast path and, when
  that fails, by a relay on the worker role every 2 s; failures back off and after 20 attempts the
  row is a dead letter the super admin sees in the overview (无法排入队列的后台任务) and can retry or
  discard (`/api/v1/admin/outbox/dead`, Platform operations). New checks `kc-enqueue-via-outbox`,
  `kc-after-commit-hint` and `check:outbox-registry` (migration 0119).
- 86c258c: Agent runs have no step limit and no duration limit by default: `runtime.maxSteps` and
  `runtime.maxRunSeconds` default to 0 (no limit), so a run goes on until the model stops calling
  tools or someone stops it. Without a run duration limit, sandbox commands are limited only by
  `sandbox.limits.maxCommandSeconds` and the tool timeouts; explicit positive limits work as before.
- Updated dependencies [ba36733]
- Updated dependencies [9370947]
- Updated dependencies [e2731bd]
- Updated dependencies [c619811]
- Updated dependencies [b8a3c5b]
- Updated dependencies [36d904d]
- Updated dependencies [86c258c]
  - @capybara-hq/kernel@0.1.0-rc.24

## 0.1.0-rc.24

### Patch Changes

- 8471657: A local policy change made on the machine (`capybara-device policy ...` while the service runs, a
  flipped localhost proxy guard, a new tier ceiling) reaches the deployment at once: the device
  pushes its new summary in a `policy` frame (new in the device protocol), and the kernel stores it
  as it stores the hello's, so the device page and the next `device_paths` line show it.
- 8ef7ec6: The plugin enable wizard no longer asks for connector templates that start switched off
  (`defaultEnabled: false`); the org catalog detail marks them with `defaultOff`.
- f156a46: Background Bash tasks (`run_in_background`) work on macOS devices: where `pgrep` has no `-s`, the
  launch runs the command in a process group of its own, watched by a small perl launcher that
  enforces the time limit and signals the group on a stop (macOS has no `setsid` or GNU `timeout`,
  and its OS sandbox lets no command list or signal another command's processes).
- a3ca5ef: The super admin sets the platform's sandbox levels (`sandbox.tiers.max`, `default`,
  `allowUnsandboxed`) on the admin settings page (`PUT /api/v1/admin/settings` `sandboxTiers`). A field
  set in the startup config (env, file or Nacos) wins and is read-only there; an API token or the
  Platform tool may only lower them. The dev hosts preset (`DEV_HOSTS`) adds `storage.googleapis.com`,
  where Playwright's Chromium download (Chrome for Testing) is served from.
- Updated dependencies [8471657]
- Updated dependencies [8ef7ec6]
- Updated dependencies [f156a46]
- Updated dependencies [a3ca5ef]
  - @capybara-hq/kernel@0.1.0-rc.23

## 0.1.0-rc.23

### Minor Changes

- 67b39b3: The device owner edits a connected device's network policy from the web:
  `POST /api/v1/orgs/:orgId/devices/:id/policy` (`add`, wildcards allowed; `remove`; `network`
  `allowlist` or `open`), web session only, delivered with the `policy` device operation. Widening
  needs the device's local `remoteGrants: "owner"` (else 409 `device.policy_refused` with the command
  to run on the machine). The device view lists the last ten policy changes (`network.recent`).
- e964b57: Network asks: when a command on a connected device is refused a domain by the device's local
  policy, the device owner is asked in the conversation or on the IM card (「这次允许 / 这台设备一直允许 /
  拒绝」). "This time" allows the domain for the rest of the run tree; "always" adds it to the device's
  local policy through the new `policy` device operation. Org-layer and address-layer refusals are
  explained to the model and shown under the command. Migration 0114 adds approval kinds and device
  policy summaries.
- 9725087: A character budget for the skills catalog: `skills.catalogBudgetChars` (hot, default 16000). At run
  start the catalog's entries are ranked (the agent's own and the ones it shared, builtin, the organization's own, then
  plugin skills) and those past the budget are recorded in the snapshot as name-only and listed
  after the others under "More skills (names only; …)". Old snapshots render as before.
- e808481: Skills are on by default in the web app: the agent page's 技能 section lists every skill on in the
  org checked, and unticking one turns it off (`disabledSkills`); a plugin's group head turns the
  whole plugin off, its later skills too. Pinning is gone (the 置顶 section, the pinned suggestions
  of plugin import, the token estimates). The agent template editor edits `disallowedSkills` with the
  same list and the skills a sub-agent loads first. The org 技能 page filters by plugin and its
  detail says how many agents turned a skill off (`agentsOff` on the skill detail); switching off a
  plugin with skills says every agent loses them; the admin agent pages show the off count.
- 95fc4b0: Skills are on by default and pinning is gone. Every skill on in an org is on for every agent unless
  the agent's new `disabledSkills` turns it off (a plugin's skills by name, a whole plugin as `"all"`
  including skills it gains later, or a skill without a plugin by id); builtin skills, the agent's
  own and its shared skills cannot be turned off. `skills.orgSkills` and `skills.pinned` are removed
  from the agent definition (refused on save; migration 0116 rewrites every agent version), run start
  no longer injects pinned skill bodies (an old conversation gets a "Pinned skills removed" notice),
  and `agent.pinned_invalid` is gone. A sub-agent template's `skills` become one logged line telling
  the child to load them with `Skill` first. `plugin.json` `skills[].pinned` and the import confirm's
  `pinnedSuggestions` are removed; the skill APIs drop `suggestPinned`, `entryBytes` and
  `tokenEstimate` and the library list gains `builtin`; the Claude Code import reports a
  `session_start_hook` warning instead of a pin hint. The Platform tool's `agents.create` /
  `agents.update` take `disabledSkills`, and `platform.me` lists the agent's skills.

### Patch Changes

- 0f8f5bb: The agent page's 组织技能 and the agent template's 技能 group the skills by where they come from
  (each plugin, the org's own, the built-in ones), each group with a select-all box (checked/total,
  mixed) and a filter for long lists; each row is the name and its badges on one line and the
  description cut to one muted line with the full text on hover (new design `CheckList`). A badge
  never shrinks or wraps, and a checked disabled checkbox keeps its check visible.
- 89a0a5c: The `Bash` tool description tells the model that network access goes through a proxy and that a
  blocked domain is reported after the command output.
- 105a59e: The skills of builtin plugins on in the org (`skills-core`'s `skill-guide`) are in every agent's
  skills catalog without being selected (listed, not pinned; an agent's own skill of the same name
  wins); the skill library marks them `builtin`, and the agent page shows them ticked and disabled
  with a "Built-in" tag
- f6d6f16: The `capybara:oauth-token-endpoint` setup check reads GitHub's token endpoint answers
  (`bad_verification_code` accepted, `incorrect_client_credentials` refused), and its fix text no
  longer names Slack's "Basic Information" page.
- bb3d177: Sandbox tiers in the kernel: cloud devices get their effective tier (applied on use through the provider's `update`, or by recreating the instance on the kept files), local devices get the org's ceiling with every command, scheduled runs need the `tier:open` task grant for the open tier, and a device running without a sandbox is refused where the org does not allow it
- c36ce32: Scheduled tasks: cron-triggered agent runs into a new conversation, a chosen one or an IM chat, with task grants, trial runs and pause on lasting failures
- bfb35e3: Tool rows no longer read a Bash command's non-zero exit as a failure (only a timeout or a stopped
  command fails; the summary names the exit code), and an `Edit` / `Write` refused by the
  read-before-write check carries the display-only `tool_result.view.kind: "guard"`, shown as
  "Blocked: read the file (again) first" and counted apart from failures; the model still gets the
  same error result
- f274ba6: Sandbox levels in the web app: the device page has a 沙箱级别 section (strict / development / open
  cards, follow the org default, capped cards, the effective level, the machine's development facts,
  the local commands for running without a sandbox and 恢复沙箱), device cards and the composer's
  device picker mark 开放 and 不使用沙箱 devices, and the org sandbox settings choose the highest
  level, the default for new devices and whether members' devices may run without a sandbox, with
  the development hosts listed under the allowlist.
- Updated dependencies [2682d5f]
- Updated dependencies [89a0a5c]
- Updated dependencies [105a59e]
- Updated dependencies [67b39b3]
- Updated dependencies [f6d6f16]
- Updated dependencies [bb3d177]
- Updated dependencies [e964b57]
- Updated dependencies [c36ce32]
- Updated dependencies [9725087]
- Updated dependencies [e808481]
- Updated dependencies [95fc4b0]
- Updated dependencies [f1331fe]
- Updated dependencies [bfb35e3]
  - @capybara-hq/kernel@0.1.0-rc.22

## 0.1.0-rc.22

### Minor Changes

- ac35f95: Bootstrap manifest entries may be `builtin: true`: builtin in the catalog, imported after the
  extensions load (so they may ship skills), and a failure does not stop the start

### Patch Changes

- c371130: Bootstrap pins the builtin `skills-core` plugin (skill-guide); compose's init waits for the
  object store, where the bootstrap's second pass stores its skills
- 6d9e768: Bootstrap pins move to the plugin versions the official marketplace lists at capybara-hq/plugins
  14c73d5 (openai-compatible rc.7, object-store-s3 rc.6, sandbox-docker rc.10, the rest likewise)
- Updated dependencies [ac35f95]
- Updated dependencies [c371130]
- Updated dependencies [6d9e768]
  - @capybara-hq/kernel@0.1.0-rc.21

## 0.1.0-rc.21

### Minor Changes

- fc9cbe6: Agents author skills with files and the Platform tool; SkillWrite removed

### Patch Changes

- cabf521: Acceptance fixes in the web app: one button per connector card and personal connections as cards;
  the member 权限 sheet and the connector tools tab list one row per tool by title, grouped read-only
  / may write; one connect card per connector in a conversation; the admin item opens 凭据 with the
  OAuth redirect URL; extension UI placement moved to 组织设置 › 外观; invitation links without a
  language prefix; the path's `account` leads to preferences; the platform update preview labels
  theme components; a DangerZone after settings sections spans their width; the admin health block
  shows the product and the kernel version.
- 0d0e6fa: Super admin pages for every org's agents and connectors
- 8f3f685: Admin overview health for super admins: every kernel process now reports its presence (roles,
  version, start time) in Redis every 15 s, and the new `GET /admin/overview/health` (with the
  read-only Platform operation `admin.health`) answers the live replicas by role, the kernel queue
  counts with failures in the last 24 hours, and channel, device and sandbox counts
- 3c16bf9: Admin overview reads for super admins: `GET /admin/overview` now answers
  `{ orgs, accounts, attentionTotal }`, `GET /admin/inbox` adds `byType`, and the new
  `GET /admin/overview/attention` and `GET /admin/audit` (platform-level audit log, migration 0109)
  come with the read-only Platform operations `admin.attention` and `admin.audit`
- 38e6432: Admin overview usage for super admins: the new `GET /admin/overview/usage?tz=` (with the read-only
  Platform operation `admin.usage`) answers runs, tokens and estimated cost per calendar day in the
  reader's zone over the last 7 days, and the 10 orgs that used the most tokens; cached 300 s for
  every replica, 503 `admin.usage_unavailable` when the database takes over 10 s. Migration 0110
  builds two plain indexes (`runs (created_at)`, `model_usage (occurred_at)`): on a large `runs`
  table, writes to it wait while the index builds
- 2b8bdfe: Background task output says why it cannot be read live (`unavailable` / 409 `details`: starting,
  not started, device offline, suspended, rebuilt, output missing, no access), naming the device or
  the sandbox; the panel never draws an empty output box; "N completed" opens the list of finished
  tasks; the right panel's full screen maximises it inside the page instead of the browser.
- 86d9528: The org extension tools list answers an empty list for an extension that runs but registers no
  tools (a channel, a model provider) instead of 404, so its settings no longer show 「无法读取工具」.
- Updated dependencies [0d0e6fa]
- Updated dependencies [8f3f685]
- Updated dependencies [3c16bf9]
- Updated dependencies [38e6432]
- Updated dependencies [2b8bdfe]
- Updated dependencies [86d9528]
- Updated dependencies [3756b00]
- Updated dependencies [fc9cbe6]
  - @capybara-hq/kernel@0.1.0-rc.20

## 0.1.0-rc.20

### Patch Changes

- b4816fc: Component lists and details carry `descriptionZh` (a theme's or skill's `description.zh`), and the
  web shows a theme's, skill's or agent template's description in the UI language (the org 外观
  page, the admin component cards and details).
- Updated dependencies [b4816fc]
  - @capybara-hq/kernel@0.1.0-rc.19

## 0.1.0-rc.19

### Patch Changes

- Updated dependencies [a49c72e]
  - @capybara-hq/kernel@0.1.0-rc.18

## 0.1.0-rc.18

### Patch Changes

- fa555e9: A message from the run's starter skips the run's pending questions: the question becomes `skipped`
  (migration 0108), `question_answered` carries `outcome: "skipped"` and `skippedBySeq`, the run
  resumes at once and the kernel writes a fixed result (the tool is not called again; MCP elicitation
  and extension input requests too); the message follows as an ordinary user message. Every question
  write locks the conversation row first. IM question cards carry `textReply` (`plain` in a DM,
  `mention` in a group thread) and the `skipped` state; trajectories show the skip.
- Updated dependencies [fa555e9]
  - @capybara-hq/kernel@0.1.0-rc.17

## 0.1.0-rc.17

### Patch Changes

- bae65fe: Channel connections choose their inbound mode when they are created. The config UI hint
  `inboundModes` (connection level, top-level fields) ties a field to inbound modes: forms draw it
  only in those modes and require it there, and the kernel refuses a create, config change or mode
  switch that leaves a required field empty (`extension.config_invalid`). `inboundModeFields` and
  `missingInboundModeFields` read the hint. `POST /channels` takes `inboundMode`;
  `GET /channels/schema/:plugin` says whether webhook inbound is usable (`inbound`). A connection name
  nobody typed yet is reported unresolved as `no_name`. The fake-im fixture's `webhookToken` is
  webhook-only. 新建渠道 sends the guide's mode, follows it with the credential fields, and shows
  less noise before save.
- Updated dependencies [bae65fe]
- Updated dependencies [0be1551]
  - @capybara-hq/kernel@0.1.0-rc.16

## 0.1.0-rc.16

### Patch Changes

- 99a970a: `IconButton` carries the `button` UI part (`button button.primary` for the primary variant) like
  `Button`, so plugin CSS on `[data-cap-part~="button"]` reaches every button, the composer's send and
  stop among them.
- 90e6e18: `AppShell` (and `SetupPage`) take a `banner`: a shell-wide row (safe mode's `SafeModeBanner`) drawn
  as the shell's first grid row across the sidebar and the content column, which share the rest of
  the window. In safe mode the web draws its banner there instead of above the 100dvh shell, so the
  status bar and the bottom of the page are no longer clipped.
- 56fc173: A plugin whose client code was built for a newer client API than the kernel's `CLIENT_API_VERSION`
  is refused at import with `client.api_unsupported` (400), and the client shell reads never list a
  build of a client API version the web host does not run.
- b270b7e: Client component pages (`org.page`, `platform.page`) and agent sections (`agent.detail.section`)
  always draw their body with designed states: loading while the module loads, the failure line
  (retry reloads the page) after a failed load, and "not available" when the code is off (safe mode,
  the kill switch, a spent crash budget, a withdrawn plugin). Their nav entries (the sidebar's
  extension pages, the agent page's sections, the admin console's platform pages) are not offered
  while the code is off.
- fc0213c: Client components render in the web. In list slots a `component` contribution renders in the same
  place as a view (its slot's frame, anchors unchanged) once its module is registered, inside the
  block's error boundary (a crash shows the failure line and is reported once and counted against the
  plugin's crash budget), with the host context the plugin-client hooks read (`useView` reads the
  component's server view with the slot's args only when asked). A component's right panel always
  has its frame (title, close) with a loading or failure state; component panels are not offered in
  safe mode or under the kill switch. The replaceable slots `shell.brand`, `conversation.empty` and
  `conversation.composer.frame` render the kernel's winner or the built-in: the built-in in safe
  mode, under the kill switch, and when the winner fails to load, throws or (composer frame) leaves
  the composer's textarea out of its slot, also on its own re-render; while the winner loads the
  built-in stays hidden for at most 1.5 s. A composer frame gets the framed composer as `builtin` and
  its bare inputs as `children`. When the org's client set has a component for one of these slots,
  the layout's shell read also prefetches the contributions, so the server renders the slot pending
  (the frame's CSS reveals the built-in after 1.5 s) and a winner renders without a read.
  `shell.overlay` renders in the decoration layer once one of its components is ready. The admin
  console renders neither the overlay nor replacements.
- 1bac942: Client host fixes: a layout refresh no longer remounts the page after a client navigation from a
  workspace page without client code into the admin console. A contribution's crash counts
  once per document toward the crash budget, however many places draw it. A router push or Back
  across the client-code boundary turns the old scope's plugin code off before the document load. A composer frame must render
  the composer exactly once (two copies fall back to the built-in). The safe-mode cookie is
  HttpOnly; the banner's exit loads the page with `?safe-ui=0`, which clears it. The admin extension detail's
  client reports name the org (a deleted org says so) instead of its id. A focus request the composer
  cannot take while a composer frame is pending waits for the reveal or the winner's composer. A client event whose seq
  arrives after a higher one is still delivered once.
- 4c75f06: The web loads client extensions through a client host: the workspace layout renders an import map
  (with the request's CSP nonce and each entry's integrity), a preload per entry and the plugin
  stylesheets; `ClientHost` imports the entries after hydration (10 s each), checks name, API version
  and component slots, keeps the registry, feeds the plugins' client event listeners, applies the
  crash budget (three errors switch a build off for the browser session), reports failures once per
  document and turns client navigations between the workspace and the admin console into document
  loads. `?safe-ui=1` loads no client code and shows the safe-mode banner; it holds for the browser
  session (a session cookie, cleared by the banner's exit or `?safe-ui=0`), and any plugin
  stylesheet a later render adds is disabled. The error pages offer a reload in safe mode. The host
  shims are generated at dev and build (`gen:client-host`) under `/_capybara/client-host/<webBuild>/`
  with their sha384 in the import map, which the document CSP allows.
- 8968c78: After 应用此插件的外观 succeeds for a plugin with client code, the page reloads so its replacements,
  stylesheets and overlay show at once (the confirm dialog says so). When the live client set adds
  code the open document lacks (a plugin turned on, a new build, the kill switch lifted), a
  non-blocking notice offers 重新加载. In an org's apply preview,
  a current value the org follows from the platform reads 跟随平台：<name>.
- 8627584: Every page document carries a content security policy with a fresh nonce per request:
  `script-src <host>/_next/ <host>/api/v1/client/ 'nonce-<n>'; object-src 'none'; base-uri 'none';
  frame-ancestors 'self'; form-action 'self'` (development adds `'unsafe-eval'`). Scripts never load
  from the rest of the origin, which also serves user content. Next puts the nonce on its own
  scripts; `/api/…`, `/plugin-ui/…`, `/_next/…`, the design catalog `/dev/ui`, `/icon.svg` and the
  object-store proxy keep their own headers, and every other path (dotted ones too) gets the policy.
  The script sources name the host the browser used: a reverse proxy must forward the original `Host`.
- 8a6da5f: The admin console and the workspace manage client code. 平台设置 has 插件界面代码: one switch for all
  plugin interface code and one per plugin with client code (its server side keeps running); a save
  marks every cached client set stale. The admin extension detail shows 界面代码 (build, client API,
  files and sizes, the current build's error reports) with 停用界面代码 / 恢复界面代码. 界面位置 lists
  the replaceable slots with a select 内置 / candidates (an org shows whether it follows the platform
  and can follow it again; members read the picks). 应用此插件的外观 (the admin plugin detail for the
  platform, the extension's Sheet on /extensions for org admins) shows the dry run's changes in a
  confirm dialog, then applies them. Permission reviews show 客户端代码 with the build's files and
  sizes, and interface components as their own sensitive group. A refused apply says what to do at its level
  (the orgs where the theme is off, or how to offer it), and the org-upload confirmation and the org
  Sheet list the client build's files with sizes.
- 8c49d09: The shell element publishes `run=`, `theme=<plugin>/<file id>`, `motion=` and `sidebar=rail|full` in
  `data-cap-state`; the open conversation's log is turned into client events on the client (history
  loaded on open emits nothing). `ThemeRef` gains `key`.
- Updated dependencies [c4b4f6f]
- Updated dependencies [571318f]
- Updated dependencies [f2786a6]
- Updated dependencies [b03397f]
- Updated dependencies [56fc173]
- Updated dependencies [ad030b1]
- Updated dependencies [232191e]
- Updated dependencies [bb622c4]
- Updated dependencies [38e9f9b]
- Updated dependencies [44fe453]
- Updated dependencies [8a3472b]
- Updated dependencies [afeb135]
- Updated dependencies [363a2d3]
- Updated dependencies [914e022]
- Updated dependencies [89278e7]
- Updated dependencies [5d464ce]
- Updated dependencies [8c49d09]
  - @capybara-hq/kernel@0.1.0-rc.15

## 0.1.0-rc.15

### Patch Changes

- Updated dependencies [848fb39]
- Updated dependencies [2f01b01]
- Updated dependencies [155c1cf]
- Updated dependencies [70a50f5]
- Updated dependencies [6622107]
  - @capybara-hq/kernel@0.1.0-rc.14

## 0.1.0-rc.14

### Patch Changes

- Updated dependencies [0a5b15d]
- Updated dependencies [c12e7a7]
- Updated dependencies [17fdfb1]
- Updated dependencies [0e765e2]
- Updated dependencies [18defa0]
- Updated dependencies [cf93278]
- Updated dependencies [199f895]
  - @capybara-hq/kernel@0.1.0-rc.13

## 0.1.0-rc.13

### Patch Changes

- 8469cb8: The workspace 连接器 page is cards: every connector, and every connector template of a plugin on in
  the org that has no connector yet, switched off or not. Org admins 启用 a template and go straight
  to its input (补充配置); members 连接 a personal connector and, once connected, set 权限: their own
  允许 / 询问 / 禁止 per tool for their connection (`GET` / `PUT …/connectors/:id/tool-policies/me`,
  migration 0104). A connector tool call resolves the org's lock, the member's 禁止, the agent's
  setting (which may now be `allow` for a connector tool), the member's 允许 / 询问, then the org
  default. Connector templates and connectors show their plugin's icon, and the admin connector
  templates list and detail show the template's display name with the id as meta.
- 3568c55: Importing a plugin whose connector template has an auth or endpoint object no longer fails with
  `plugin.review_stale`: the review hash is computed over canonical JSON, so the jsonb round trip of
  the stored review no longer changes it.
- Updated dependencies [8469cb8]
- Updated dependencies [3568c55]
- Updated dependencies [f60b796]
  - @capybara-hq/kernel@0.1.0-rc.12

## 0.1.0-rc.12

### Patch Changes

- Updated dependencies [bbd508e]
- Updated dependencies [00e742e]
- Updated dependencies [b2b3faa]
- Updated dependencies [f120273]
- Updated dependencies [2191e44]
- Updated dependencies [c489ee6]
  - @capybara-hq/kernel@0.1.0-rc.11

## 0.1.0-rc.11

### Patch Changes

- dbea14d: Deleting a platform plugin whose extension is still enabled is refused with 409
  `catalog.extension_enabled` (disable the extension first, as an uninstall requires); the admin
  plugin page says so in the delete confirm and links to the extension.
- fa23383: Plugin icons, connector template icons and setup guide files are kept in PG (`catalog_files`,
  migration 0100) instead of object storage, so a bootstrap plugin that ships an icon imports before
  any object store runs and a deployment without an object store still shows icons and guides. The
  staging cleanup removes the ones nothing lists any more.
- eb83fb5: Catalog and marketplace icon fixes. A display file inside a skill directory or at a template's
  path (a plugin icon under `skills/<name>/`) is also stored in object storage, so the platform sync
  of that skill no longer fails. Marketplace icons: a failed icon write is recovered by the next
  refresh at the same commit; failed icon URLs are retried after 6 hours, after the URLs never
  tried; stored icons are checked again (sha256 and content) when served.
- 09dea3e: A connector template file may say `"defaultEnabled": false`: the template then starts switched
  off in every org, even where its plugin is on, until an org admin switches it on, and while off it
  creates no connector and needs no org input (no 需要配置). Ignored for a builtin plugin and for a
  template the super admin gave its own scope.
- c85f0b6: Connector templates shipped `"defaultEnabled": false` show up correctly in previews. Moving one
  from its own scope back to following its plugin lists the orgs it turns off in. A platform update
  no longer asks for input on an added template that is shipped off. An update that changes
  `defaultEnabled` on a template lists, for each org without a switch of its own, the template
  under `needsConfig` (now on) or under the new `turnedOff` (now off, with the agents using it and
  the connectors it keeps). OAuth hardening: an auth preset's `tokenTypes` refuses `DPoP`, and a
  token endpoint's HTTP 200 with RFC 6749's `temporarily_unavailable` or `server_error` counts as
  unavailable instead of a refusal.
- cafa6e4: A person's default environment left behind by a sandbox provider switch is now shown as
  「个人环境（Docker 沙箱）」 / "Personal (Docker sandbox)" (the provider's display name, not its
  plugin id), and switching back to that provider makes it the default again, with its files,
  instead of creating another empty default. Renaming such an environment makes it an ordinary one.
  
  Rolling deploys: replicas older than migration 0096 still rename a demoted default
  `Personal (<plugin id>)` instead of marking it; that is accepted before 0.1.0, so don't run old
  replicas alongside new ones across this upgrade.
- c3e12b3: A second enabled provider of a single-provider extension point now shows as a conflict (replica
  reason and status `conflict`, naming the provider in the way) instead of a missing dependency, and
  loads by itself once the other provider is disabled.
- 60ce217: IM approval cards show what the web shows, never the raw call input: the approval card's
  `inputPreview` now carries one line, the tool's confirmation summary in the card language (a
  Platform operation's `summary`), else the tool's title and key argument (`Title: arg`), redacted
  and at most 300 characters; the full input stays behind the card's web link. `renderCardAsText`
  labels the line Summary / 摘要 and leaves it out when it is empty.
- 3cbf6e8: Kernel-generated IM text speaks the person's language, not the org's: `/new`, `/env`, bind prompts
  and card-click replies use the sender's platform language, else the bound person's latest web
  message language, else the org's; delivered cards and notices use the language recorded on the
  conversation's latest user message (in a group thread, the person who triggered the run).
  `ChannelSendArgs.locale` carries that language to the extension.
- 5ec789c: IM time zone and language per person: channel@1 `InboundSender` gains optional `timeZone` (IANA)
  and `locale` (`zh` / `en` or a BCP 47 tag). The kernel records on an IM `user_message` the
  platform's zone (when valid), else the account setting, else the org default, and the platform's
  language (`zh` / `zh-*` Chinese, any other tag English), else the UI language of the person's most
  recent web message in the org, else the org's `locale`. Any message without a language uses the
  latest web language the same way, and run start falls back to the author's settings for a message
  from an older log. The fake channel's sender profile takes `timeZone` and `locale`.
- ff9cd78: The workspace 插件 → 市场 tab shows plugin icons too: the org marketplace entries carry `icon`, the
  item's org icon when the org sees the imported plugin, else the marketplace icon on
  `GET /api/v1/orgs/:orgId/marketplaces/:id/icons/:sha256` (org admins, gated like the org browse).
- 2435645: Marketplace rows show icons: an imported plugin its catalog icon, otherwise the icon its
  marketplace entry names. The kernel downloads entry icons on refresh through the marketplace
  network rules (or reads them from a git marketplace's commit), keeps real svg / png files of at
  most 64 KiB in PG (migration 0101) and serves them to super admins on
  `GET /api/v1/admin/marketplaces/:id/icons/:sha256`; the admin entries carry `icon`. A bad icon never
  fails the refresh.
- ebe127f: OAuth connectors work with Slack-like token endpoints. A token response with `token_type: "user"`
  (Slack's `oauth.v2.user.access`) is accepted and sent as `Authorization: Bearer`, like `Bearer`;
  an `oauth_code` / `oauth_client` auth preset may list more accepted types in `tokenTypes`, and
  any other type is still refused (`unsupported_token_type`). A token endpoint error reported as
  HTTP 200 with `{ "ok": false, "error": … }` (or an `error` and no token) is a refusal with that
  code, like a 400: `invalid_refresh_token`, `token_revoked` and `token_expired` join `invalid_grant`
  in deleting the person's connection so they are asked to reconnect, transient codes such as
  `ratelimited` count as unavailable, and other codes keep the credential.
- 48b244e: Plugin icons wherever the kernel shows something a plugin brings: channel connections
  (`pluginIcon`, `pluginDisplayName`), org and admin extensions, model providers and the catalog
  lists carry the URL of their plugin's icon for the reader's scope (org or admin icon route; null
  without one, or when the org may not see the plugin). The web draws it as the mark, falling back to
  the initial, and the org channels page is a card list.
- f74afee: Plugin setup guides: an import validates and stores a plugin's `setupGuides` template files with
  the version; `GET /api/v1/orgs/:orgId/catalog/:itemId/guides/:guideId?mode=&connectionId=&name=`
  renders a guide for the org (the catalog icon's visibility, `channels.manage` for a channel guide)
  with a fixed set of safe variables (`publicUrl`, `webhookUrl`, `signInCallbackUrl`,
  `connectionName`, `orgName`, `pluginName`, `pluginVersion`, `mode`; never a secret). Channel
  connections record the guide they were set up with (`guideAck`, migration 0099), carry
  `setupGuide` and `guideDrift` when an upgrade changed the templates of their mode, and
  `POST /api/v1/orgs/:orgId/channels/:connectionId/guide-ack { hash }` confirms the platform app was
  updated. `GET channels/schema/:plugin` gains `guide`.
- 733a954: After an environment's files are reset (on the environments page, by the Platform operation, or
  after they were lost), each conversation of the environment now learns on its next sandbox command
  that the files were reset, instead of being told the instance restarted with its files kept. The
  kernel counts resets itself, since a provider may give the new file system the old id. A connected
  machine's lost directory recreated by a new `capybara-device login` counts as a reset too. So does a
  new login from another machine, or from another directory or mode on the same machine.
- a4ab6e3: A sandbox provider that can't be reached (connection refused, unknown host, a dropped connection)
  now gives the sandbox tools an actionable error instead of a generic failure: a connection that
  never opened says nothing ran and an admin must check the sandbox extension; one that broke
  mid-call says to check the sandbox before retrying. The raw error stays in the kernel log.
- f035baa: Switching a channel connection's inbound mode no longer clears the setup guide update notice: the
  mode switch moves the recorded guide on only when it shows no drift, so the notice stays until a
  person confirms 「我已更新应用」. The 接入指南 says why a variable has no value (saving the
  channel on 新建渠道, or the public address and webhook address a super admin sets in the
  deployment settings), and the guide read is keyed by the plugin version so an upgrade shows the
  new manifest.
- 0e8592b: A single-provider extension point (sandbox, object store, secret store, config source) takes one
  enabled provider: enabling a second one is refused with 409 `extension.single_provider_enabled`
  (disable the current one first), an import or bootstrap preinstall of a second one is installed
  disabled and says why, and two left enabled from before load the earliest enabled on every replica
  and after every restart (`extension_installs.enabled_at`, migration 0097). The admin console turns
  启用 off with a line naming the provider to disable and a link to it.
- cb6f42d: Single-provider extension points, follow-ups. An upgrade of an enabled extension whose new version
  newly provides a single-provider point another extension holds installs the new version disabled
  and says why (`leftDisabled`, the import / update / bootstrap results) instead of silently taking
  the point over. A required bootstrap entry whose point is held fails the bootstrap ("disable
  <other> and run the bootstrap again"). A point a required plugin holds cannot be replaced: 409
  `extension.single_provider_required`, and the admin console says so. Refusals name the provider
  actually loaded. When the elected provider fails to load, the admin console warns that the point
  has no running provider.
  
  Upgrading: a deployment that already had two enabled providers of one point (from before the
  one-provider rule) could switch providers on the rolling deploy, because migration 0097 picks the
  one enabled first by the audit. Migration 0098 prefers the provider replicas are running (a
  `loaded` replica status row, most recent heartbeat); with no such row the 0097 order stays, and the
  provider may change: check the admin console after the upgrade and disable the one you don't want.
- Updated dependencies [6599de8]
- Updated dependencies [2de4f26]
- Updated dependencies [dbea14d]
- Updated dependencies [fa23383]
- Updated dependencies [eb83fb5]
- Updated dependencies [09dea3e]
- Updated dependencies [c85f0b6]
- Updated dependencies [cafa6e4]
- Updated dependencies [c3e12b3]
- Updated dependencies [60ce217]
- Updated dependencies [3cbf6e8]
- Updated dependencies [5ec789c]
- Updated dependencies [ff9cd78]
- Updated dependencies [2435645]
- Updated dependencies [ebe127f]
- Updated dependencies [48b244e]
- Updated dependencies [f74afee]
- Updated dependencies [733a954]
- Updated dependencies [a4ab6e3]
- Updated dependencies [f035baa]
- Updated dependencies [0e8592b]
- Updated dependencies [cb6f42d]
  - @capybara-hq/kernel@0.1.0-rc.10

## 0.1.0-rc.10

### Patch Changes

- ae79508: Documents connected environments: the gateway's `/device/connect` route must be reachable over
  `wss://` on the public origin (WebSocket upgrade allowed, idle connections kept open), the
  `environments.device.*` keys, and the `@device` provider.
- 60fe3b6: The gateway role holds connected machines' WebSocket connections at `GET /device/connect`: the
  machine credential and protocol are checked before the upgrade, one connection per environment
  across replicas under a Redis lease (the newest connection wins), relayed requests are forwarded
  and results written back; revocation, takeover, lease loss and shutdown close the socket.
- Updated dependencies [fe7c389]
- Updated dependencies [cfc888b]
- Updated dependencies [60fe3b6]
- Updated dependencies [af3c477]
- Updated dependencies [ebbfeb5]
  - @capybara-hq/kernel@0.1.0-rc.9

## 0.1.0-rc.9

### Patch Changes

- Updated dependencies [b98e6d1]
  - @capybara-hq/kernel@0.1.0-rc.8

## 0.1.0-rc.8

### Minor Changes

- 40c8ee0: Tools are on by default: an agent has every builtin, every tool of the extensions enabled in the
  org and every tool of the org's connectors, and its definition stores only what it turns off
  (`disabledTools`, replacing the enabled `tools` list; migration 0092 rewrites stored agents and
  org-made templates to "nothing turned off"). A newly added builtin reaches existing agents; a
  connector the org sets up is on for every agent; tools that cannot run now are left out quietly.
  The Platform tool's agent operations and `platform.me` use the new shape. `createAgent` in
  `@capybara-hq/testing` takes `disabledTools`; model-fake calls a tool on its own only when a
  request offers exactly one.

### Patch Changes

- 5f27097: A super admin can clear an extension's deployment config (`DELETE
  /api/v1/admin/extensions/:name/config`): the values and secrets saved in the admin console are
  removed, every replica re-reads, and the extension loads from the startup config or becomes
  pending configuration without a restart.
- fac6134: The agent page's Tools section lists the `CurrentTime` builtin as 获取当前时间 / Current time.
- fac6134: A builtin `CurrentTime` tool: the current local date-time with its UTC offset, the weekday, the time
  zone and the UTC instant. Without `timeZone` it uses the conversation's run context zone (else the
  org default, else UTC); an unknown zone is an actionable tool error. Read-only, allowed by default,
  and on for new agents with the other default builtins.
- b189ebb: The login page's http notice is one sentence for people; the operator details (the cookie and public
  URL settings) moved to a warning on the deployment settings page, a kernel startup warning and the
  deployment docs.
- 58dc1ae: Bootstrap preinstalls the native model platform providers `deepseek`, `bailian` (Alibaba Cloud Model
  Studio) and `ark` (Volcengine Ark) at 0.1.0-rc.0, off in every org until switched on; the official
  marketplace pin moves to capybara-hq/plugins d0cd2d17.
- 7565c72: After an upgrade that added model kinds, a model list cached by the previous kernel made every model
  "not available" for up to ten minutes. The cache key now carries the format of the cached list.
- b0f3c1c: The Platform tool's `browse` and `search` list each operation's input keys, so agents stop guessing
  parameter names before a call.
- 89b1439: Platform tool phase 2, foundations:
  
  - **Shared schemas.** Operations build their input from their route's exported schema. A parity
    test fails when they drift apart: a type, bound, pattern or required field, a nested or renamed
    field, or an undeclared omission or extra. Deliberate differences are declared with `omits`,
    `extras`, `renames` and `loosens`.
  - **Checks before the card.** Writes run a read-only `precheck` before the confirmation card. When
    the write is known to fail, the tool returns the reason and no card appears. The precheck runs
    again on resume after approval.
  - **Errors with a next step.** Errors name the next step for the actor's role (super admin, org
    admin or member). `check:platform-ops` gains `platform-op-errors`.
  - **Why an extension is unavailable.** An installed extension that is not loaded now says why. The
    org extensions API gives its deployment `status` and a `reason`, such as
    `needs_deployment_config`, `pending_approval` or `failed`. A plugin not on in the org whose
    extension cannot run is `unavailable` with the same reason.
    - The 扩展 and 插件 pages show it (不可用 · 缺少部署配置) with the next step for the viewer's
      role. The super admin also gets the admin console link.
    - `plugins.set-enabled` refuses such a plugin before the card.
    - `plugins.list` and `extensions.list` return compact rows with `state`, `reason` and `next`.
- 71858cf: An extension unloaded because a required extension point lost its provider re-reads its deployment
  config when the provider returns: it comes back on the config saved meanwhile, and stays pending
  configuration when its config was cleared, instead of returning on the old values and secrets.
- ca3c570: Agents know who they are and who they talk to (run context): run start writes a `run_context`
  event (the agent version's name and description, the org, today's date, the time zone and language
  of the person whose message started the run; a sub-agent's own name and who dispatched it), first
  in full, then only what changed; the model sees it as a system message at its position and in full
  again after a compaction summary. Every message records its sender (display name and org role; an
  anonymous IM guest by IM name) and a sender line names it when the sender changes. Messages take
  the browser's `timeZone` and `locale`; `GET` / `PUT /api/v1/me/preferences` sets a person's time
  zone, the org settings an org default (`timeZone`). The agent definition gains `description`
  (saved as a version; the profile PATCH no longer takes it). model-fake reads a message's script
  without the sender line.
- 1a2bcf6: Every message send carries the browser's time zone and UI language; a new personal 偏好设置 page
  sets a time zone (default: follow the browser) and the org settings page an org default time zone.
  The agent page saves its description into the agent's version, so the agent knows it.
- 306bb00: The bundled sandbox-docker plugin moves to the sandbox@2 release (0.1.0-rc.4) and the sandbox profile of the compose files now pulls the published images; building them locally moved to the `sandbox-build` profile.
- 19f7c97: The bundled sandbox-docker plugin moves to 0.1.0-rc.5 (sandbox images `0.1.0-rc.5`), and the marketplace pin
  to the plugins commit that released it. The e2b plugin of the same release kills a command's children that left
  its session.
- Updated dependencies [fac6134]
- Updated dependencies [58dc1ae]
- Updated dependencies [e0f22ae]
- Updated dependencies [489ef01]
- Updated dependencies [8a016b4]
- Updated dependencies [89b1439]
- Updated dependencies [71858cf]
- Updated dependencies [ca3c570]
- Updated dependencies [40c8ee0]
  - @capybara-hq/kernel@0.1.0-rc.7

## 0.1.0-rc.7

### Patch Changes

- Updated dependencies [4a92acb]
  - @capybara-hq/kernel@0.1.0-rc.6

## 0.1.0-rc.6

### Minor Changes

- d423777: Agent templates: the 智能体 page has the tabs 智能体 and 模板 and shows both as cards
  (`/agent-templates` redirects to `/agents?tab=templates`), the admin 智能体模板 list uses cards too.
  A template card and the new template page (`/agents/templates/<id>`: the read view for members, the
  editor for org admins) open 用它创建, a dialog with the 带入 / 待配置 / 不可用 preview; the new agent
  shows its template and a 待配置 notice in Tools where an admin configures each connector (an existing
  one, one more from the template, or the prefilled custom form) and a member sends or repeats a
  request. Org admins save an agent as a template from its card or page, and the inbox shows
  connector setup requests with the same configure dialog.
- 90c6125: Bootstrap plugins: `openai-compatible` and `object-store-s3` move to 0.1.0-rc.1, and the manifest preinstalls `anthropic`, `openai`, `connector-mcp`, `connector-openapi`, `jina`, `sandbox-docker` and `todo` as optional entries (installed and enabled on the deployment, off in each organization until an org admin switches them on). `marketplace.commit` and the compose sandbox build contexts move to the plugins commit that lists them.
- 9f554a3: Org members can read the org's 扩展 page: `GET /api/v1/orgs/:orgId/extensions` is the new action
  `org.extensions.read` (member and up); a member gets each extension's state without its config, the
  secrets' state, the config schema or the permission list, admins keep the full view. The page
  hides every switch and config control for members.
- 2321382: A platform inbox for the super admin: `GET /api/v1/admin/inbox` (with `total`, and `GET /api/v1/admin/inbox/count` for the sidebar) lists the orgs' requests to the platform (`access` / `import`), plugins whose extension permissions wait for a confirmation, open plugin scope sync failures, including dependencies a platform update added that could not be installed (recorded per item and org in the new table `plugin_scope_sync_failures`, migration 0083, until a later sync of the pair does not fail) and the latest platform components migration run when it failed plugins or is stuck. The admin console gets a 收件箱 page (`/admin/inbox`) and a sidebar item with its count; each item links to the page where it is acted on.
- a965a1a: Plugin scope: enterprise plugins have a scope (all, optional, named orgs), built-in and disabled states, and the org switch, requests (access, import, enable) and a scope sync worker replace the catalog policy, grants and the install-deployment step. Importing a plugin installs its extension; the admin plugin and extension pages and the workspace plugin and extension pages move accordingly.
- 7278dec: Plugin scope phase 2: a plugin's skills, agent templates and connector templates are platform
  components, stored once for the deployment (migration 0081: `platform_skills`,
  `platform_agent_templates`, `platform_connector_templates` and their versions, files under
  `deployment/platform/`) and resolved at read time in each org where they are on; an org install no
  longer copies skills or agent templates. A component follows its plugin's scope or has its own
  (`/api/v1/admin/components/*`, preview then confirm), org admins switch single components off or on
  (`PUT /api/v1/orgs/:orgId/components/:kind/:id/switch`), and a super admin uploads a new component
  version on its own. The worker job `platform-components-migrate` (migration 0082) links org copies
  made by earlier installs to their platform components under their own ids (agent definitions and
  conversation logs are not rewritten; a copy changed in the org is pinned to its version) and renames,
  in its first run only, an org's own skill whose name a platform skill on in the org has, with an inbox
  notice. The per-org plugin upgrade routes are removed: the super admin updates a platform plugin once
  (`POST /api/v1/admin/catalog/items/:id/update/preview`, `PUT …/update` with `diffHash`), which moves
  its extension, components and every org install; connectors follow their template through
  `platform_template_id`, and an org creates connectors for added templates with
  `POST /api/v1/orgs/:orgId/catalog/:itemId/connectors`. The admin console gets 技能, 连接器模板 and
  智能体模板 pages with scope dialogs and version history, and the plugin detail's platform update
  preview.
  An org install or switch takes no `version` any more (400): an org installs the platform version, and
  dependencies resolve to their platform version (refused when it does not satisfy the range). A
  version-pinned org copy follows its platform component's availability (disable, switch-off, scope
  removal, uninstall) and counts in the previews' affected agents. The marketplace import default and
  the market row's version use one order.
- 26e8757: Workspace platform components: the 技能 page lists the org's own skills and the platform skills offered to the org with their state and the org admin's switch (已启用 · 平台统一 for `all`), a new 智能体模板 page lists agent templates the same way, the plugin detail lists its components with per-component switches, and an installed plugin missing a connector offers 补充配置. The kernel adds `GET /orgs/:orgId/components`, serves a linked skill copy's detail as its platform skill, and names the missing connector templates in the org catalog detail. The agent editor treats linked copy ids as their platform skill or template; the inbox shows decided requests.

### Patch Changes

- e555e04: The agent map opens one sub-agent's summary (latest text, task, background tasks, tool calls newest
  first, Stop while it runs) and its read-only transcript; an `Agent` call block names the child's
  current tool and opens it in the map. A sub-agent's reports and its end show in the parent as notice
  lines, and a parent's messages in a sub-agent's transcript as bubbles labelled with the sender.
- 1556a45: The conversation page opens an agent map of the conversation's sub-agents (from the sub-agent
  group's header and a title-bar icon), kept in the URL hash; the org sub-agent limits dialog sets the
  nesting depth and counts dispatches and tokens over the whole tree since the person's latest message.
- 3a4b54b: The agent page's Tools section puts each tool's policy on its row (a new `ToolPolicyList`): the
  built-in tools stay in the card, and each extension or connector is one row with a summary that
  opens a Sheet with its tools, select-all and a filter. A connector can now be taken tool by tool.
  The connector detail's tools carry their display `title`.
- 3c0ad62: A conversation's history loads from the end: the page paints the log's last page and reads earlier
  pages as the reader scrolls up, without moving what is on screen. `GET …/conversations/:id/events`
  takes `before=<seq>` or `before=end` for a turn-aligned page (it starts after a run's end) with
  `turnsBefore`, the runs started before it. Sub-agents, usage and background tasks are read from
  the server when the loaded part may hide them.
- abc772e: Switching on an extension whose org config has a required field that was never saved is refused
  with the plain 400 `extension.config_invalid` and its field issues before the plugin installs
  (no 502 `plugin.install_failed`); a `config` sent in the same PUT goes into the install. On the
  扩展 page the switch of such an extension waits for the config (先填写组织级配置再启用), the
  config form offers 保存并启用 (config and switch in one PUT), and a refused config marks the
  form's fields.
- 357c521: A sub-agent that handed back its report and then completed no longer sends its parent a separate
  "completed; its report was already delivered" notice: the finish is only logged, so it neither
  wakes an idle parent for an empty run nor pushes the report away from the end of the request. The
  conversation still shows the agent's "completed" entry.
- 9e90494: Bootstrap plugin `openai-compatible` moves to 0.1.0-rc.2: the DeepSeek dialect sends
  mid-conversation system notices (sub-agent reports, background notices, tool-change reminders) as
  in-place `[system]` user turns, so DeepSeek no longer moves them ahead of the conversation.
- 237c176: The model purpose APIs return `declaredByName`, the declaring extension's display name.
- bdd3fa3: A sub-agent stopped by its tree's token budget hands back what it found in one final tool-less
  call instead of ending with nothing. `subagents.maxTokensPerRun` and `subagents.maxDispatchesPerRun`
  accept 0 for no limit (deployment config and org override), and `GET /api/v1/admin/orgs` returns the
  deployment's defaults of the per-org limits (`limitDefaults`).
- 0e38b13: The deployment-level role "enterprise admin" is now "super admin" (breaking, no compatibility
  aliases). Migration `0080_rename_enterprise_admin.sql` renames `accounts.is_enterprise_admin` to
  `is_super_admin` and the stored deployment setting `orgCreation: "enterprise_admin"` to
  `"super_admin"`; historical audit rows are not rewritten. API: the account field
  `isEnterpriseAdmin` is `isSuperAdmin` (`GET /api/v1/me`, the admin account list and
  `PATCH /api/v1/admin/accounts/:id`), account creation takes `superAdmin`, `orgCreation` accepts
  `"anyone" | "super_admin"`, and the error code `account.last_enterprise_admin` is
  `account.last_super_admin`. Kernel exports: the `SuperAdmin` route decorator, `SuperAdminLock` /
  `SuperAdminLockModule`, `AccountsService.countSuperAdmins` / `createSuperAdmin` /
  `createSuperAdminIfNone` / `setSuperAdminByLogin`, `authorizeSuperAdmin`.
  
  Deploying: migration 0080 renames a column, so replace all replicas at once; a rolling upgrade
  across this version breaks the replicas still running the old code.
- cfee6f0: The model is told when its tool set changes mid-conversation: a step whose resolved tools differ
  from the previous request's logs a `tools_changed` event (added and removed tool names) before its
  request, rendered as a system message ("Your tools changed. Now available: … No longer available:
  …"). Step replay rebuilds it from the log with zero drift; the web timeline ignores it.
- e18ee24: UI terms: the web app reads and sends the kernel's renamed `isSuperAdmin` / `superAdmin` /
  `orgCreation: "super_admin"`. Chinese copy says 超级管理员 (was 企业管理员), 平台 for the deployment
  layer (平台目录, 已启用 · 平台统一, 平台提供的插件), 自定义市场源 for a non-official marketplace,
  智能体 for agent (nav 智能体, 新建智能体, 子智能体, 智能体模板), and the role names 组织所有者 /
  组织管理员 / 组织成员 / 访客; English says Super admin, Platform, Custom marketplaces and Org owner /
  Org admin / Org member / Guest. The CLI says "super admin" in `capybara admin create | grant |
  revoke` output and help (`super admin already exists; skipped`, `super admin created`).
- 47c4241: The workspace has no home page any more: the new conversation is the home. `/` redirects to `/chat`,
  新会话 is the current nav item there, and sign-in, setup, an org switch, the not-found page and the
  path's org scope all go to `/chat`. The sidebar reads 新会话 · 智能体 · 技能 · 连接器 · 更多; 技能 and
  连接器 left the 更多 flyout, which keeps 插件, 扩展, 智能体模板, 渠道, 评测与运行 and 组织设置.
- Updated dependencies [49ae0b5]
- Updated dependencies [f222ff8]
- Updated dependencies [d423777]
- Updated dependencies [3a4b54b]
- Updated dependencies [0f383d7]
- Updated dependencies [8f7a0a5]
- Updated dependencies [da49ebd]
- Updated dependencies [90c6125]
- Updated dependencies [16225b1]
- Updated dependencies [3c0ad62]
- Updated dependencies [789068d]
- Updated dependencies [7c8d05e]
- Updated dependencies [abc772e]
- Updated dependencies [8ee4c6c]
- Updated dependencies [2a12327]
- Updated dependencies [12fd552]
- Updated dependencies [3adad42]
- Updated dependencies [9f554a3]
- Updated dependencies [8fd18a1]
- Updated dependencies [9e90494]
- Updated dependencies [e40774d]
- Updated dependencies [99a00cd]
- Updated dependencies [e0a0d60]
- Updated dependencies [ffc33a2]
- Updated dependencies [45d7275]
- Updated dependencies [5ac4bba]
- Updated dependencies [2fb7d41]
- Updated dependencies [2321382]
- Updated dependencies [3c45446]
- Updated dependencies [cc21d5c]
- Updated dependencies [a965a1a]
- Updated dependencies [7278dec]
- Updated dependencies [bdf5eba]
- Updated dependencies [703c779]
- Updated dependencies [77de995]
- Updated dependencies [11f56fa]
- Updated dependencies [927fad3]
- Updated dependencies [7a1e1ae]
- Updated dependencies [0e38b13]
- Updated dependencies [cfee6f0]
- Updated dependencies [26e8757]
  - @capybara-hq/kernel@0.1.0-rc.5

## 0.1.0-rc.5

No changes in this release.

## 0.1.0-rc.4

### Patch Changes

- 49fa38b: A kernel whose stdout reader is gone no longer spins and ignores signals. When the reader of
  the console exits (the `tee` of `pnpm dev:kernel` stopped by Ctrl-C, a closed pipe), every log
  write failed with EPIPE as an uncaught exception, the process guard logged it (another write,
  another EPIPE), and the endless chain of errors held the CPU at 100% and starved the exit, the
  stop budget and a second signal. The logger now stops writing to a console stream after its first
  error, and the guard logs nothing more once it decided to exit. `pnpm dev:kernel`'s log file
  writer ignores Ctrl-C, so the shutdown's records reach `/tmp/capybara-dev-kernel.log` too.
- 4ef89b8: Readable logs in the octok layout.
  
  - **Pretty console:** `[2026-10-30 12:00:00.000 +0800] INFO: [pid=…] - [traceId=…] [reqId=…]
    [queue=…] [jobId=…] [runId=…] [context=…] [plugin=…] msg`, each bracket only when present, with the
    other fields as indented `key: value` lines below instead of trailing JSON, and an error's stack
    below its message. The access line reads `GET /api/v1/me 401 2ms`. The process roles are no longer
    on every line (the start line names them; JSON records keep `role`).
  - **Context per class:** every kernel class's records carry `context` = its class name (JSON too).
    `KernelLogger` gains `child(fields)`.
  - **Nest's own lines** (`Mapped {/api/v1/…, GET} route` and module loading at startup) are logged at
    `info` with Nest's context, as octok does; they were at `debug`.
  - **Colors:** `FORCE_COLOR=1` forces colors in pretty output, `NO_COLOR=1` turns them off.
    `pnpm dev:kernel` forces them in the terminal and strips them from `/tmp/capybara-dev-kernel.log`.
- Updated dependencies [ce0e90c]
- Updated dependencies [9d134ee]
- Updated dependencies [0344386]
- Updated dependencies [1e092a6]
- Updated dependencies [9e9ce5b]
- Updated dependencies [0ec51d1]
- Updated dependencies [8e43ed7]
- Updated dependencies [9b89920]
- Updated dependencies [258d286]
- Updated dependencies [69b3bbe]
- Updated dependencies [489d640]
- Updated dependencies [58d08b1]
- Updated dependencies [70688ca]
- Updated dependencies [49fa38b]
- Updated dependencies [0f1507e]
- Updated dependencies [80f4844]
- Updated dependencies [76da814]
- Updated dependencies [8e928cb]
- Updated dependencies [3455513]
- Updated dependencies [81adaff]
- Updated dependencies [4ef89b8]
- Updated dependencies [c01c117]
- Updated dependencies [f28ed05]
- Updated dependencies [2bd8351]
- Updated dependencies [c9c8625]
- Updated dependencies [8f7ba64]
  - @capybara-hq/kernel@0.1.0-rc.4

## 0.1.0-rc.3

### Patch Changes

- Updated dependencies [8bf0b04]
- Updated dependencies [e1127f5]
- Updated dependencies [307c611]
- Updated dependencies [1beea7e]
- Updated dependencies [56e83dd]
- Updated dependencies [48d3983]
- Updated dependencies [a1bfe76]
- Updated dependencies [0f4b28a]
- Updated dependencies [8881b9a]
- Updated dependencies [32580d3]
- Updated dependencies [75b1aaf]
  - @capybara-hq/kernel@0.1.0-rc.3

## 0.1.0-rc.2

### Patch Changes

- de0d460: The kernel is now one standard NestJS application (`createKernelApp` / `startKernelApp`): global
  infra modules (config, logging, the database with transactions, Redis, locks, cache, queues,
  schedules, throttling, health, validation), one module per domain whose services are injectable
  providers with one instance each, and the role modules `roles` selects (api, worker, gateway).
  One lifecycle provider owns the start order and the stop phases. Every concern is done one way,
  enforced by the new check `check:kernel-conventions`. Extensions are unchanged: they see only the
  SDK `ctx`, which the extension host builds from the injected services. HTTP routes, status codes,
  error codes and bodies, queue names, job ids, the event log, config keys and the SDK are unchanged
  except where noted below. The decisions made during the work are recorded in the appendix of the
  design spec (`docs/superpowers/specs/2026-10-28-nest-kernel-design.md`).
  
  **Operations**
  
  - **`capybara bootstrap` needs Redis.** The bootstrap step runs under the Redis lock
    `lock:bootstrap` (120 s TTL, renewed while it runs), in a starting kernel and in
    `capybara bootstrap` alike, instead of a PostgreSQL advisory lock, so compose `init` and a
    Kubernetes init Job need `CAPYBARA_REDIS__URL` as well as the database; the compose `init` service
    waits for valkey. During the rolling deploy that brings this change an old and a new process do
    not exclude each other; the step is recorded once per manifest and its writes are idempotent. The
    CLI's Redis connection keeps reconnecting, so a `capybara bootstrap` holding the lock survives a
    Redis blip.
  - **Periodic jobs** were BullMQ repeatable schedulers on the maintenance queue; they are now
    schedules inside the worker processes, each run once per period across all worker replicas
    (another replica's attempt logs at info). Names and periods are unchanged: `wait-sweep`,
    `usage-report-sweep`, `attachment-cleanup`, `storage-org-purge`, `sandbox-suspend-idle`,
    `sandbox-destroy-inactive`, `drift-scan`, `catalogs-refresh`, `output-cleanup`,
    `app-staging-cleanup`, `directory-scan`, `offboard-sweep`, `plugins-reconcile`,
    `channel-gateway-check`. A starting worker removes the old schedulers from Redis. They still run
    only on processes with the `worker` role, as do all queue consumers; an `api`- or `gateway`-only
    process builds no BullMQ worker and no scheduler.
    - A worker runs no periodic job before its start sequence (migrations, the bootstrap step, the
      extension load) has started its queue consumers; a tick that fires earlier is skipped with the
      info line `cron skipped: the scheduler is not started`. `catalogs-refresh` and `drift-scan` run
      once at that point, as their schedulers' first run did. At shutdown the schedules stop first and
      runs in progress are awaited within the stop budget, so a stop leaves no run lock behind.
    - Every hourly job now fires at the top of the hour (`attachment-cleanup`, `output-cleanup`,
      `app-staging-cleanup`, `directory-scan`, `storage-org-purge`, `sandbox-destroy-inactive`): the
      first run after an upgrade is at the next full hour. The 10-minute and 1-minute jobs fire on
      clock boundaries; their periods are unchanged.
    - A job whose run lock is lost (Redis outage, another holder) has its abort signal fired and a
      failure after the loss is logged at warn; only a job that reads the signal stops early (today
      `catalogs-refresh`). The others are idempotent sweeps and finish their pass.
    - A periodic job's name enqueued on `cap-kernel-maintenance` (by an operator or a test) runs that
      job once, as before; it is not a second schedule.
    - `sandbox-destroy-for`, `wait-timeout`, `drift-connector` and `directory-sync` stay one-off jobs
      on the maintenance queue (names, data, ids and retries unchanged: `drift-connector` still runs
      once), consumed by one maintenance processor on the worker role.
  - **Shutdown.** `capybara start` handles SIGTERM / SIGINT from before the start: a signal turns
    `/readyz` to 503 at once and aborts a start in progress at its next step; the stop phases, the
    queue and worker closes, and finally Redis, the bus and the pool (closed together) share the 30 s
    stop budget; a second signal exits 1 at once. Event streams close when the shutdown begins and
    later ones end at once. In-process events raised while the stop drains runs (a run finishing,
    an approval decided) are still handled, so IM final deliveries and resumes are not lost during a
    rolling deploy. With Redis unreachable the stop now uses the whole budget: queues and workers
    that cannot close are abandoned instead of holding the exit, and the pool still gets its share.
    The main Redis connection closes with QUIT.
  - **Unhandled errors.** `capybara start` logs an unhandled rejection or uncaught exception and exits
    1 only after more than 5 within 60 s (it exited on the first); other commands still exit on the
    first. A PostgreSQL restart while a pooled client is checked out is logged (`pg client error`,
    warn) instead of crashing the process.
  - **Leases give up on a deadline.** Every Redis lock and lease (the conversation run lease
    `capk:conv-run:<id>`, channel long-connection leases, sandbox and path leases, org run and eval
    quota slots) is renewed every third of its TTL and is lost at the send time of its last successful
    renewal + TTL − TTL/3, even with a renewal in flight, so a holder lets go one renewal period
    before the key can be taken elsewhere. Before, a conversation lease whose renewals failed until
    expiry kept running, so a second replica could start a second run on the conversation. After a
    Redis outage longer than about two thirds of a TTL a run is now re-queued (and resumes), a long
    connection reconnects, and a sandbox path lease is lost too; a lapsed quota slot lets the run or
    eval go on, so an org may briefly run more than its concurrency (for evals after an outage of
    about 40–60 s). A lost lease logs one `lock lost: <key>` warning (it replaces `channel lease lost;
    disconnecting`, `sandbox lease lost`, `sandbox path lease lost`, `org quota lease lost` and `eval
    quota renew failed`); a failed release logs `lock release failed` at warn (the key expires within
    its TTL). Keys and values are unchanged. A channel lease lost while its connection's config is
    read is no longer connected on. A shared sandbox lease renewed while it is being downgraded is
    no longer lost.
  - **Rate limits.** The credential limits (login, change password, setup token, invitation accept)
    keep their limits, codes, bodies and `retry-after`, and still fail closed when Redis is down;
    their counters move to `throttler:{cred:<group>}:…` (from `capk:login-fail:*` / `capk:rl:*`),
    so the counts reset once at deploy.
  - **Directory sync** takes its per-(org, extension) lock as `lock:directory-sync:<org>:<plugin>`
    (was `capk:directory-sync:<org>:<plugin>`): during a rolling deploy an old and a new replica may
    each run one sync of the same pair (harmless: the dirty flag and idempotent writes cover it).
  - **Model list cache** keys are `cache:capk:models:…` (old keys expire by TTL), and the cache fails
    open: a Redis error lists the provider's models again instead of failing the request.
  - **After-commit work.** Notifications after an org extension config write, an extension install,
    state change or uninstall, and an org plugin uninstall run after the commit; a failing one is
    logged and no longer turns the committed request into a 500. After-commit work always runs
    outside any transaction, and kernel bus handlers run outside any transaction and without the
    log context of the code that subscribed.
  - **New error code** `lock.acquire_failed` (409, with the lock key in `details[0].lockKey`; en and
    zh copy in the web app): raised when a kernel lock cannot be taken in time. No route raises it
    today.
  - **Validation.** The UI `:plugin/:id` and file preview `:plugin/:previewerId` routes validate their
    parameters with DTOs: `validation_failed` names the parameter in `details[].path` (was `""`);
    code and status are unchanged.
  - **Swagger.** New config `http.swagger` (default `false`, `CAPYBARA_HTTP__SWAGGER`) serves the
    OpenAPI document and UI at `/docs` (unauthenticated: development and trials only).
  - **CLI.** A kernel that cannot even be built now logs `kernel start failed` (was `cannot load
    configuration`); the exit code is still 1. `capybara admin create` / `admin grant` still need
    only PostgreSQL.
  
  **`@capybara-hq/kernel` API (breaking)**
  
  - Removed: `createKernel`, the `Kernel` facade type, `KernelOptions` and `KernelRuns`. Build the
    kernel with `createKernelApp(config, options)` (started, not listening, no signal handlers) or
    `startKernelApp(config, options)` (started, listening, SIGTERM / SIGINT handled), stop it with
    `closeKernelApp(app)`, reach its HTTP side with `kernelAppHttp(app)` / `kernelAppPort(app)` and a
    service with `app.get(Class)`. The options are `KernelAppOptions` (the old `KernelOptions` fields
    `loop`, `runHooks` and `evalHooks` are gone).
  - Removed: `createHttpApp`, `CreateHttpAppOptions` and `HealthOptions`; there is no standalone HTTP
    app any more, only the kernel application's (`KernelHttp` and `KernelHttpApp` stay).
  - `KernelAppOptions.overrides` is for the kernel's own tests only: it takes values for the named
    seam tokens of `KernelOverride` and refuses any other token when the application is built, so no
    kernel service can be replaced. The seam tokens are not exported.
  - The type `KernelDb` (the `capybara` schema view, a `Kysely<KernelDatabase>`) is renamed
    `KernelSchemaDb`; `KernelDb` is no longer exported.
  - Every exported service class (`ExtensionHost`, `ExtensionInstalls`, `ExtensionLifecycle`,
    `ExtensionAdminOps`, `BootstrapService`, `SandboxService`, `StorageService`, `AccountsService`,
    `SetupService`, `SessionService`, `SettingsService`, `OrgsService`, …) is a Nest provider whose
    constructor takes the kernel's providers: take instances with `app.get(Class)` from an
    application or a CLI context instead of constructing them. Removed with that:
    `BootstrapServiceDeps`, `ExtensionAdminOpsDeps`, `ExtensionLifecycleDeps`, `LifecycleHost`,
    `SandboxServiceDeps` and `StorageServiceDeps`. The prefixing storage is the plain class
    `PrefixedStorage` over a `StorageSource` (an extension's `ctx.storage` and the CLI use it), which
    `StorageService` extends.
  - Moved or changed: `SetupService.createEnterpriseAdmin` / `createEnterpriseAdminIfNone` are on
    `AccountsService`; `BootstrapService.run` takes the plugin import it uses (`imports`);
    `rewrapDataKeys(handles, keyring)` takes the database handles of an application context
    (`{ db, txHost }`) instead of a Kysely and opens its own transaction; `ExtensionCli` exposes the
    command's application context (`app`) and `bootstrap` instead of `db`; `ExtensionLifecycle` no
    longer publishes the periodic reconcile itself (the worker's `plugins-reconcile` job does).
  - New: the type `KernelOverride`; `openKernelCli(config, opts)` (a CLI command's application
    context; `redis: false` leaves Redis and the lock service out), `openKernelCliOverPool(pool,
    opts)` (a context over a pool the caller owns and keeps open), `KernelCliOptions` and
    `AccountsModule`; `handleShutdownSignals` with `ShutdownSignalOptions` / `ShutdownSignalHandle`,
    and `installProcessGuards` with `ProcessGuardDeps`, `GUARD_CIRCUIT_LIMIT` and
    `GUARD_CIRCUIT_WINDOW_MS`.
  
  **`@capybara-hq/testing` API (breaking)**
  
  - `startTestKernel(config, opts)` (options unchanged, no `overrides`) starts the kernel with
    `startKernelApp` on a signal source of its own (no process-wide handlers) and returns a
    `TestKernel` `{ app, http, port, close() }` instead of the `Kernel` facade; `port` is
    `number | undefined` (undefined after `close()`). `app` is the kernel's Nest application, for
    tests that can import kernel classes; a plugin test drives the kernel through `http` and the
    helpers of this package.
  - The `Kernel` and `KernelDb` re-exports are removed; `TestKernel`, `KernelApp` (the Nest
    application type) and `KernelSchemaDb` are exported. `login(k, …)` / `joinOrg(k, …)` take any
    `{ http }`.
  - `createDualReplicaHarness` keeps its API; each replica starts with `startKernelApp`, and the
    harness's stop sends SIGTERM to the replica's own signal source, so a replica stops through the
    same shutdown path as `capybara start`. `createLocalAccount` keeps its signature.
  - Migration for extension tests: type the kernel as `TestKernel` instead of `Kernel`, call
    `k.close()` instead of `k.stop()`, treat `k.port` as `number | undefined`, and import the type
    `KernelSchemaDb` instead of `KernelDb`; `k.http` is unchanged. The official plugins'
    (capybara-hq/plugins) tests need the same migration.
- Updated dependencies [e23c2b6]
- Updated dependencies [a0bc577]
- Updated dependencies [de0d460]
  - @capybara-hq/kernel@0.1.0-rc.2

## 0.1.0-rc.1

### Patch Changes

- 4a7726f: `capybara` loads `.env` from the working directory before every command (variables already set in
  the environment win); `--env-file <path>` loads another file and `--no-env-file` none.
- 75d7a0c: `capybara start` logs with the configured format and outputs (`log.format`, `log.loki.*`) and
  flushes the Loki buffer before exiting. Optional OpenTelemetry tracing: with
  `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) set, `capybara start`
  exports OTLP traces of HTTP, Nest, fetch, PostgreSQL, Redis and queue jobs, and log records carry
  `traceId` / `spanId`; without it no OpenTelemetry module is loaded.
- 6aaf28b: `capybara start` always runs the bootstrap step (when it is not done for the manifest), from the
  offline directory of config `bootstrap.dir` (default `./bootstrap`, `/app/bootstrap` in the image)
  or else downloading the pins from `packages.npmRegistry`; `--bootstrap-dir` is removed.
  `capybara bootstrap --dir` defaults to the same directory and downloads what it does not hold.
- 6ad094b: The kernel images no longer carry the bootstrap plugin packages: compose `init` (or the first
  `capybara start`) downloads them from npm (`CAPYBARA_PACKAGES__NPM_REGISTRY` for a mirror), and an
  offline deployment mounts a directory holding the pinned tgz files at `/app/bootstrap`
  (`CAPYBARA_BOOTSTRAP__DIR`). The `NPM_REGISTRY` and `NODE_USE_ENV_PROXY` build arguments are gone.
- Updated dependencies [75d7a0c]
- Updated dependencies [e69c9d6]
  - @capybara-hq/kernel@0.1.0-rc.1
