# PRD: Session Compaction UX Improvement

## Introduction

Improve the user experience of session automatic compaction. Currently compaction runs silently after the assistant reply, invisible to the user, and compaction points can only be viewed, not deleted. This improvement moves the compaction trigger to when the user sends a message, makes the compaction process visible in the conversation interface, and supports deleting the latest summary message.

**Phase 2 supplement**: resolve the following issues found during the Phase 1 implementation:
- Draft clearing timing is incorrect (should be cleared after compaction completes, before the user message is sent)
- Delete menu placement is unreasonable (should appear on hover below the summary content, not on the compaction divider line)
- Compaction status display style needs improvement (unify auto/manual compaction, display at the bottom of the message list)

**Phase 3 Bugfix**: fix the bug where automatic compaction never triggers (root cause to be confirmed)

## Goals

- Move the compaction trigger from "after the assistant reply" to "when the user sends a message"
- Make the compaction process visible in the conversation interface, reusing the existing manual compaction scrolling text effect
- Support deleting the latest summary message (cascade-delete the corresponding compaction point)
- Compaction uses a blocking flow: the user message is sent only after compaction completes
- Draft clearing is moved to after compaction succeeds and before the user message is sent
- **[Phase 2]** Unify the display component for auto/manual compaction
- **[Phase 2]** Display compaction status at the bottom of the message list (scrolls with messages)
- **[Phase 2]** The delete menu uses the same hover display as regular messages

## User Stories

### Phase 1 (completed)

### US-001: Relocate compaction trigger point ✅
**Description:** As a developer, I need to move the compaction check from after AI response to before message sending, so that compaction happens at the right time.

**Acceptance Criteria:**
- [x] Remove `scheduleCompactionCheck` call from `generate` function end (sessionActions.ts:892)
- [x] Add compaction check before message sending in the send flow
- [x] Compaction runs synchronously (await) before proceeding with message send
- [x] Typecheck passes
- [x] Existing tests pass

### US-002: Add compaction UI state management ✅
**Description:** As a developer, I need to track compaction status in UI state, so that components can react to compaction progress.

**Acceptance Criteria:**
- [x] Create `compactionUIState` atom per session: `{ status: 'idle' | 'running' | 'failed', error: string | null }`
- [x] State is not persisted (memory only, resets to 'idle' on refresh)
- [x] State transitions: idle → running → idle/failed
- [x] Typecheck passes

### US-003: Display compaction progress indicator ✅
**Description:** As a user, I want to see when compaction is happening in the chat, so that I understand why sending is delayed.

**Acceptance Criteria:**
- [x] New `CompactionProgressIndicator` component renders at message list bottom when `status === 'running'`
- [x] Reuse scrolling text effect from existing `CompressionModal`
- [x] Component is pure UI (not stored in messages array)
- [x] Indicator disappears when compaction completes
- [x] Typecheck passes
- [x] Verify in browser using dev-browser skill

### US-004: Display compaction error state ✅
**Description:** As a user, I want to see error information when compaction fails, so that I can retry.

**Acceptance Criteria:**
- [x] When `status === 'failed'`, show error message and "Retry" button in indicator
- [x] Error state is pure UI (disappears on page refresh)
- [x] Clicking "Retry" sets status to 'running' and re-executes compaction
- [x] No "Skip" option - compaction must succeed to send
- [x] Typecheck passes
- [x] Verify in browser using dev-browser skill

### US-005: Disable input during compaction ✅
**Description:** As a user, I need the input to be disabled during compaction, so that I don't accidentally modify my message.

**Acceptance Criteria:**
- [x] Input textarea is disabled (readonly) when `compactionStatus === 'running'`
- [x] Send button is disabled when `compactionStatus === 'running'`
- [x] Draft content remains in input (not cleared until compaction succeeds)
- [x] Typecheck passes
- [x] Verify in browser using dev-browser skill

### US-006: Adjust draft clearing logic ✅
**Description:** As a developer, I need to change when the draft is cleared, so that failed compaction doesn't lose user's message.

**Acceptance Criteria:**
- [x] Draft is NOT cleared when user clicks send
- [x] Draft is cleared only AFTER compaction succeeds (or if no compaction needed)
- [x] On compaction failure, draft remains intact in input box
- [x] Typecheck passes

### US-007: Handle session switch during compaction ✅
**Description:** As a user, I can switch sessions while compaction is running without losing the compaction progress.

**Acceptance Criteria:**
- [x] Compaction continues in background when user switches session
- [x] When returning to the session, UI reflects current compaction status
- [x] Typecheck passes

### US-008: Add delete option for summary messages ✅
**Description:** As a user, I want to delete summary messages, so that I can undo unwanted compaction.

**Acceptance Criteria:**
- [x] Summary messages (`isSummary: true`) show "Delete" option in context menu
- [x] Only the LATEST summary message shows delete option (others hide it or disable)
- [x] Menu label is "Delete" (not "Delete compaction point" - user-friendly)
- [x] Typecheck passes
- [x] Verify in browser using dev-browser skill

### US-009: Implement summary message deletion logic ✅
**Description:** As a developer, I need to handle summary message deletion with cascade delete of compaction point.

**Acceptance Criteria:**
- [x] Deleting summary message also removes corresponding entry from `session.compactionPoints`
- [x] Original messages covered by deleted compaction point are restored to context calculation
- [x] Typecheck passes
- [x] Existing tests pass

### US-010: Add delete confirmation dialog ✅
**Description:** As a user, I want to confirm before deleting a summary, so that I understand the consequences.

**Acceptance Criteria:**
- [x] Confirmation dialog appears before deletion
- [x] Dialog explains: "Deleting this summary will restore original messages to context calculation"
- [x] Dialog has "Cancel" and "Delete" buttons
- [x] No mention of "compaction point" terminology
- [x] Typecheck passes
- [x] Verify in browser using dev-browser skill

---

### Phase 2 (to be implemented)

### US-011: Fix draft clearing timing
**Description:** As a user, I want my draft to be cleared at the right time (after compaction, before user message is sent), so that my input doesn't remain in the box after sending.

**Acceptance Criteria:**
- [ ] Modify `submitNewUserMessage` to accept `onUserMessageReady` callback parameter
- [ ] Callback is invoked after compaction completes, before user message is inserted
- [ ] `InputBox.handleSubmit` passes callback that clears draft and resets state
- [ ] Compaction failure still keeps draft intact (callback not called)
- [ ] When no compaction needed, callback is called immediately before message insert
- [ ] Typecheck passes

### US-012: Relocate delete menu to summary content area
**Description:** As a user, I want the delete menu to appear below the summary content on hover, consistent with regular message behavior.

**Acceptance Criteria:**
- [ ] Remove ActionMenu from summaryBadge (the compaction divider line)
- [ ] Add action buttons area below expanded summary content
- [ ] Use `group/summary` + `group-hover/summary:opacity-100 opacity-0` for hover visibility
- [ ] Include "Delete" button (same as before, only for latest summary)
- [ ] Menu style consistent with Message component's action buttons
- [ ] Typecheck passes
- [ ] Verify in browser using dev-browser skill

### US-013: Create unified CompactionStatus component
**Description:** As a developer, I need a unified component to display compaction status that works for both auto and manual compaction.

**Acceptance Criteria:**
- [ ] Create new `CompactionStatus.tsx` component
- [ ] Component displays: running state (with streaming text), failed state (with retry), success state
- [ ] Fixed height (60px) with scrolling text showing last 3 lines (reuse `CompressionModal` approach)
- [ ] Component subscribes to `compactionUIState` atom for status and streaming text
- [ ] Typecheck passes

### US-014: Add streaming text support to compaction state
**Description:** As a developer, I need to track streaming output text during compaction for display in the UI.

**Acceptance Criteria:**
- [ ] Add `streamingText: string` field to `compactionUIState` atom
- [ ] Modify `runCompactionWithUIState` to use `streamText` instead of `generateText`
- [ ] Update `streamingText` in atom on each chunk received
- [ ] Clear `streamingText` when compaction completes or fails
- [ ] Typecheck passes

### US-015: Integrate CompactionStatus into MessageList
**Description:** As a user, I want to see compaction status at the bottom of the message list, so it scrolls with messages.

**Acceptance Criteria:**
- [ ] Render `CompactionStatus` after the last message in Virtuoso list
- [ ] Component appears only when `status !== 'idle'`
- [ ] Position is below last message (scrolls with content, not fixed)
- [ ] Remove `CompactionProgressIndicator` from `session/$sessionId.tsx`
- [ ] Delete old `CompactionProgressIndicator.tsx` file
- [ ] Typecheck passes
- [ ] Verify in browser using dev-browser skill

### US-016: Update manual compression to use unified flow
**Description:** As a user, I want manual compression to use the same display as auto compression after I confirm.

**Acceptance Criteria:**
- [ ] `CompressionModal` keeps confirmation step (show warning, Cancel/Confirm buttons)
- [ ] After user clicks "Confirm", modal closes immediately
- [ ] Call `runCompactionWithUIState` with `force: true` to trigger compaction
- [ ] `CompactionStatus` in MessageList takes over the display
- [ ] Remove streaming text display from `CompressionModal` (only keep confirmation UI)
- [ ] Typecheck passes
- [ ] Verify in browser using dev-browser skill

---

### Phase 3 Bugfix (Critical) ✅

### US-017: Fix auto-compaction never triggers ✅
**Description:** As a user, I expect auto-compaction to trigger correctly when my conversation exceeds the token threshold. Currently it never triggers.

**Root Cause Analysis:**
`compaction-detector.ts` uses `getModelContextWindowSync(modelId)` to get the contextWindow from builtin-data, while the UI displays `modelInfo.contextWindow` obtained from provider settings (returned by the ChatboxAI API).

For example, DeepSeek V3.2:
- builtin-data returns 128K (via the `deepseek-v3` prefix match)
- provider settings return 64K (the actual ChatboxAI API value)

Result:
- The UI threshold is based on 64K: 25K tokens > 19.2K threshold → compaction should trigger
- Compaction detection is based on 128K: 25K tokens < 57.6K threshold → compaction does not trigger

**Solution:**
Modify `checkOverflow()` to accept an optional `contextWindow` parameter, preferring the value from provider settings and falling back to builtin-data.

**Acceptance Criteria:**
- [x] Add an optional `contextWindow` field to `OverflowCheckOptions`
- [x] `checkOverflow()` prefers the passed-in `contextWindow`, falling back to `getModelContextWindowSync()` when not provided
- [x] `getCompactionThresholdTokens()` likewise supports an optional `contextWindow` parameter
- [x] Add a `getModelContextWindowFromSettings()` helper that obtains the contextWindow from provider settings
- [x] `needsCompaction()` uses `getModelContextWindowFromSettings()` to obtain and pass the contextWindow
- [x] `runCompaction()` likewise passes the correct contextWindow
- [x] Unit tests cover the new contextWindow override behavior
- [x] Playwright verification: a DeepSeek V3.2 session with 25K tokens correctly triggers compaction

## Functional Requirements

### Phase 1 (completed)
- FR-1: ✅ Move compaction check from `generate` function end to before message sending
- FR-2: ✅ Compaction runs synchronously (blocking) - message sends only after compaction completes
- FR-3: ✅ Add `compactionUIState` atom with `status` and `error` fields (per session, not persisted)
- FR-4: ✅ Display `CompactionProgressIndicator` at message list bottom during compaction
- FR-5: ✅ Reuse scrolling text effect from `CompressionModal` for progress display
- FR-6: ✅ Show error state with "Retry" button on compaction failure (no skip option)
- FR-7: ✅ Disable input textarea and send button during compaction
- FR-8: ✅ Clear draft only after compaction succeeds (not on send click)
- FR-9: ✅ Allow session switching during compaction without interrupting background compaction
- FR-10: ✅ Add "Delete" menu option to summary messages (latest only)
- FR-11: ✅ Cascade delete: removing summary message also removes corresponding compaction point
- FR-12: ✅ Show confirmation dialog before deleting summary message

### Phase 2 (to be implemented)
- FR-13: `submitNewUserMessage` accepts `onUserMessageReady` callback, invoked after compaction before message insert
- FR-14: Draft clearing happens via callback (after compaction, before message send)
- FR-15: Delete menu moves from summary badge to expanded content area with hover visibility
- FR-16: Create unified `CompactionStatus` component replacing `CompactionProgressIndicator`
- FR-17: Add `streamingText` field to `compactionUIState` for real-time output display
- FR-18: Change auto-compaction from `generateText` to `streamText` for streaming output
- FR-19: `CompactionStatus` renders inside MessageList (scrolls with messages), not above InputBox
- FR-20: Manual compression (`CompressionModal`) triggers unified compaction flow after confirmation
- FR-21: `CompressionModal` only shows confirmation UI, streaming display delegated to `CompactionStatus`

### Phase 3 Bugfix (Critical) ✅
- FR-22: ✅ `checkOverflow()` supports an optional `contextWindow` parameter, preferring the passed-in value
- FR-23: ✅ `needsCompaction()` and `runCompaction()` obtain the contextWindow from provider settings and pass it to `checkOverflow()`
- FR-24: ✅ Add a `getModelContextWindowFromSettings()` helper that obtains the contextWindow from `settings.providers[providerId].models`

## Non-Goals

- No compression progress percentage display
- No compression history view
- No compression algorithm optimization
- No "Skip compression" option on failure
- No cancel option during compression (must wait for completion or failure)
- No changes to compression prompt (`summarizeConversation` remains unchanged)

## Technical Considerations

### Phase 1 Affected Files (completed)
- `src/renderer/stores/sessionActions.ts` - Move compaction trigger, adjust send flow
- `src/renderer/packages/context-management/compaction.ts` - Ensure `runCompaction` returns Promise for await
- `src/renderer/stores/atoms/compactionAtoms.ts` - Add `compactionUIState` atom
- `src/renderer/components/CompactionProgressIndicator.tsx` - New progress indicator component
- `src/renderer/components/InputBox/InputBox.tsx` - Disable state based on compaction status
- `src/renderer/components/SummaryMessage.tsx` - Add delete menu to summary messages
- `src/renderer/components/MessageList.tsx` - Handle summary message rendering

### Phase 2 Affected Files (to be implemented)
- `src/renderer/stores/sessionActions.ts` - Add `onUserMessageReady` callback to `submitNewUserMessage`
- `src/renderer/stores/atoms/compactionAtoms.ts` - Add `streamingText` field
- `src/renderer/packages/context-management/compaction.ts` - Change to `streamText`, add streaming callback
- `src/renderer/components/InputBox/InputBox.tsx` - Update `onSubmit` type, pass callback for draft clearing
- `src/renderer/components/SummaryMessage.tsx` - Relocate delete menu to content area with hover
- `src/renderer/components/CompactionStatus.tsx` - **New**: Unified compaction status component
- `src/renderer/components/MessageList.tsx` - Integrate `CompactionStatus` at list bottom
- `src/renderer/components/CompressionModal.tsx` - Simplify to confirmation-only, delegate display
- `src/renderer/routes/session/$sessionId.tsx` - Remove `CompactionProgressIndicator`, update `onSubmit`
- `src/renderer/components/CompactionProgressIndicator.tsx` - **Delete**: Replaced by `CompactionStatus`

### Phase 3 Bugfix Affected Files ✅
- `src/renderer/packages/context-management/compaction-detector.ts` - add `contextWindow` parameter support
- `src/renderer/packages/context-management/compaction.ts` - add the `getModelContextWindowFromSettings()` helper; modify `needsCompaction()` and `runCompaction()`
- `src/renderer/packages/context-management/compaction-detector.test.ts` - add contextWindow override test cases

### Reusable Components
- Scrolling text effect from `CompressionModal` (last 3 lines, fixed height 60px)
- Existing message context menu infrastructure
- Existing confirmation dialog component
- `MessageActionIcon` component for hover action buttons

### State Management
- `compactionUIState` should be a Jotai atom keyed by sessionId
- State is memory-only, not persisted to storage
- State shape: `{ status: 'idle' | 'running' | 'failed', error: string | null, streamingText: string }`

### Data Flow (Phase 2 + Phase 3 Bugfix)
```
User clicks Send
    ↓
InputBox.handleSubmit
    ↓
onSubmit({ constructedMessage, needGenerating, onUserMessageReady })
    ↓
submitNewUserMessage(sessionId, { newUserMsg, ... })
    ↓
Get model's contextWindow from settings (modelInfo.contextWindow)  ← Phase 3 fix
    ↓
runCompactionWithUIState(sessionId, { contextWindow })  ← Phase 3 fix: pass the correct contextWindow
    ├── needsCompaction(sessionId, { contextWindow })
    │   └── checkOverflow({ tokens, modelId, contextWindow })  ← Phase 3 fix: use the passed-in contextWindow
    ├── If (tokens > threshold): execute compaction
    │   ├── Updates compactionUIState.status = 'running'
    │   ├── streamText with onChunk callback
    │   │   └── Updates compactionUIState.streamingText
    │   ├── On success: status = 'idle', streamingText = ''
    │   └── On failure: status = 'failed', error = message
    └── If (tokens <= threshold): skip compaction
    ↓
onUserMessageReady callback → InputBox clears draft
    ↓
insertMessage (user message)
    ↓
generate (if needGenerating)
```

## Success Metrics

### Phase 1 (completed)
- ✅ User can see compaction progress in chat interface
- ✅ Compaction failure does not lose user's draft message
- ✅ User can delete unwanted summary messages
- ✅ No regression in normal message sending flow (when compaction not needed)

### Phase 2
- Draft is cleared at correct timing (after compaction, before message appears)
- Delete menu appears in expected location (below summary content, on hover)
- Auto and manual compression have consistent visual experience
- Compaction status scrolls with message list (not fixed position)
- Streaming text visible during compression (both auto and manual)

## Open Questions

- None - all questions resolved during design discussion

## Changelog

- **2026-01-22 (3)**: Phase 3 Bugfix completed:
  - Root cause confirmed: `compaction-detector` used the builtin-data contextWindow (e.g. DeepSeek V3.2 matching 128K) while the UI used the provider settings contextWindow (64K), causing inconsistent threshold calculation
  - Fix: `checkOverflow()` adds an optional `contextWindow` parameter; `needsCompaction()` and `runCompaction()` obtain and pass it from provider settings
  - Verified: Playwright tests confirm a DeepSeek V3.2 session with 25K tokens correctly triggers compaction
- **2026-01-22 (2)**: Added Phase 3 Bugfix for critical issue where auto-compaction never triggers:
  - Root cause: `compaction-detector` only used `getModelContextWindowSync(modelId)` to get the contextWindow, not the user-configured `modelInfo.contextWindow`
  - When the model is not in builtin-data, `getModelContextWindowSync` returns null, causing `checkOverflow` to return `isOverflow: false` directly
  - US-017: Fix compaction check to use correct contextWindow source
  - FR-22~FR-24: New functional requirements for the fix
- **2026-01-22**: Phase 1 completed. Added Phase 2 to address UX issues found during review:
  - US-011: Fix draft clearing timing (callback-based approach)
  - US-012: Relocate delete menu to summary content area
  - US-013~US-016: Unify compaction status display (auto + manual)
