# Slice 7a scoping

**Lumina Chat — Phase 1 reliability: Run-owned basic chat**

**Status:** Verified against checkout `4d3c0455` on 2026-12-14. Targeted baseline: 35 files, 542 tests passed. Planning and verification only; no production changes or commits. Design coupling table and row 7 checked below.

## 1. Objective

Establish the main-host run service as the authoritative owner of the basic chat send lifecycle, independent of any connected renderer. Move four responsibilities:

- Command admission.
- Session serialization.
- Message placeholder creation.
- Run-related message persistence and write ownership.

Preserve existing chat behavior, inference scheduling, provider integrations and conversation identity.

## 2. Current ownership

Current source verified at checkout `4d3c0455` (paths relative to repository; line references at this revision).

| Responsibility | Verified current ownership | Target owner |
|---|---|---|
| Command admission | Renderer: `src/renderer/stores/session/messages.ts:303-319` (`submitNewUserMessage`) gates under session lock; `:321-353` (`submitNewUserMessageUnlocked`) starts/deduplicates the optional durable run; `:355-405` (`submitNewUserMessageInternal`) checks session type, settings, mobile preflight, model selection and compaction. | Run service |
| Session serialization | Renderer invokes shared `packages/chatbox-core/src/generation/generation-lock.ts:1-26` (`withSessionGenerationLock`, per-session promise tail released in finally). `src/renderer/stores/session/messages.ts:310-318,360-362,528-531` holds it through send; `src/renderer/stores/session/generation.ts:77-87` (`generate`) takes same lock; `:24-54` (`_generateWithoutSessionLock`) separately gates through Slice 6 provider/session scheduler and releases its slot in finally. | Run service |
| Placeholder creation | Renderer: `src/renderer/stores/session/messages.ts:355-359,425-459` (`submitNewUserMessageInternal`) creates assistant via `src/shared/types.ts:41-48` (`createMessage`: UUID, role, timestamp), marks generating and inserts via `messages.ts:119-128` (`insertMessage`), or mobile batch at `:448-453`. User message is supplied by client, not main service. | Run service |
| Message write ownership | Renderer: `src/renderer/stores/session/messages.ts:412-459` initial inserts; `:53-93` (`attachLargeFileRagMetadata`); `:159-180` (`modifyMessage`); `:205-250` (`persistStreamingMessage`); `:494-530` preparation error writes and generation dispatch. Shared generation core makes stream decisions via renderer-bound ports; desktop persistence is renderer IndexedDB (details below). | Run service |
| Stream processing | `packages/chatbox-core/src/generation/stream-chunk-processor.ts:115` (`processStreamChunk`), called by `packages/chatbox-core/src/generation/GenerationService.ts:1026`. | Reuse existing implementation |
| Tool construction | `src/renderer/stores/session/tools-builder.ts:344` (`buildToolsForSession`). | Unchanged for 7a where possible |

**Callers and admission.** Desktop input constructs the user via `src/renderer/components/InputBox/InputBox.tsx:1000-1094` and `src/renderer/stores/sessionHelpers.ts:884-900` (`constructUserMessage`); routes `src/renderer/routes/session/$sessionId.tsx:195-208` and `src/renderer/routes/index.tsx:423-428` invoke submit. `src/renderer/packages/local-chat-api.ts:560-591` creates HTTP user message and submits in renderer. `src/renderer/stores/session/action-guard.ts:22-34,37-49,62-99` (`getSessionLockStateNow`, `guardSessionAction`) derives admission from persisted generation controls, active renderer runtime IDs, compaction UI state and mode, applying `packages/chatbox-core/src/session/action-gates.ts:114-164` (`getSessionActionGate`). Missing/read-failed sessions fall through to action-level handling. Queue delivery already holds the same lock and invokes unlocked submit (`src/renderer/stores/session/message-queue.ts:221,318-319,335`); avoid recursive locks.

**Serialization vs scheduler.** Lock covers preparation, writes and generation, not just inference. Renderer singleton `src/renderer/packages/inference-scheduling.ts:30,96-118` (`inferenceScheduler`, `startInferenceRequest`) enqueues provider/session request; `src/shared/inference/local-scheduler.ts:132,223-239,301-316` (`InferenceScheduler`) enforces session holders, supplies admission/termination. `generation.ts:44-54` selects header provider (default fallback), awaits slot, orchestrates and releases in finally. Reply Again Below intentionally skips the promise lock (`generation.ts:94-143`, `generateMore` and `generateReplyBelowWithoutSessionLock`), uses preparation lease and scheduler; do not assume all entry points follow basic-send policy.

**Placeholder and draft timing.** Desktop user row persists before draft-ready callback (`messages.ts:412-418`); assistant inserted later. Mobile generating send persists both together before draft release (`:448-453`); user-only send does not insert a generating assistant. Preparation failure updates placeholder or inserts non-generating error reply (`:494-526`). Run association at `:343,459` precedes generation. Draft clearing remains client callback (`InputBox.tsx:1027-1031,1094`); preserve durable acceptance semantics, not merely receipt.

**Write decision vs execution.** `src/renderer/adapters/CurrentGenerationService.ts:103-142,251,444-451` wires shared generation ports to renderer sessions, observes run status after non-checkpoint writes, links continuation splits. `packages/chatbox-core/src/generation/GenerationService.ts:437-446,1025-1026,1084-1106,1145-1197` (`orchestrate`, `orchestrateExistingSession`) orchestrates chunk projection, checkpoints, completion/cancellation/errors and cleanup; `:1366,1442,1501-1512` stop/continuation writes. `messages.ts:186-199` (`updateStreamingCache`) is cache-only; `:205-250` snapshots and uses renderer `StreamingWriteCoordinator` (`:46`) for checkpoint/terminal ordering and conditional generating guard; split writer wired at `:48-51`. `src/renderer/stores/run-history.ts:15-42,183-204` (`getRunLedger`, `initializeRunLedger`, `observeRunReply`) owns IndexedDB run ledger and maps reply to run status; `src/renderer/storage/RunLedger.ts:99,152` (`createRunLedger`, `start`) admits/deduplicates runs. Message writes and ledger association are separate operations.

**Persistence path.** `src/renderer/app/renderer-application.ts:21-29,55-68` constructs repository/settings; `src/renderer/app/createRendererApplication.ts:38-39` delegates to `packages/chatbox-react/src/createChatApplication.ts:65-66` (constructs `SessionWriteCoordinator` and `SessionService`). `packages/chatbox-core/src/application/session/SessionService.ts:708-743` (`insertMessage`, `insertMessages`, `updateMessage`) uses `persistCommand` (`:602-618`), then publishes changes. `packages/chatbox-core/src/application/session/SessionWriteCoordinator.ts:80-90,221` (`executeCommand`, `enqueue`) serializes individual writes and calls repository. `src/renderer/adapters/CurrentSessionRepository.ts:268-294,473-476` (`getData`, `executeSessionCommand`) delegates to `RowBackedSessionRepository` with row queue and browser navigator lock. `packages/chatbox-core/src/application/session/RowBackedSessionRepository.ts:705-835,881-891` (`executeSessionCommand`, `commitPlan`) plans and commits revision-checked diffs. Desktop `src/renderer/platform/desktop_platform.ts:392-394` (`getSessionRowStore`) selects `IndexedDBSessionRowStore`; `src/renderer/storage/SessionRowStorage.ts:544-589` (`applyDiff`) executes revision-checked IndexedDB transaction. Mobile `src/renderer/platform/mobile_platform.ts:336-338` selects SQLiteSessionRowStore. Thus shared core or durable storage do not imply main ownership; desktop send decisions, repository, ledger and writer are renderer-composed. Storage serialization does not serialize entire send lifecycles.

## 3. Target runtime boundary

```mermaid
flowchart TD
    C[Desktop and mobile clients] -->|Send command| S[Main-host run service]
    S -->|Admission and run events| C
    S --> I[Existing inference scheduler]
    S --> P[Existing persistent storage]
```

### Main-host responsibilities

- Validate and admit basic send commands.
- Enforce existing session concurrency and admission rules.
- Assign authoritative run and message identities.
- Create user messages and assistant placeholders.
- Own persistence of generated content and terminal run status.
- Prevent duplicate submissions and competing writes.
- Publish authoritative run state to connected clients.
- Release session ownership correctly after completion, cancellation or failure.

### Client responsibilities

- Collect user input and attachments.
- Submit send commands and handle admission responses.
- Clear drafts after successful admission; retain drafts on rejection.
- Display messages and streaming updates.
- Invalidate or refresh local queries.
- Provide notifications and speech playback.
- Maintain presentation-specific state.

Clients must not independently create or persist competing copies of run-owned messages.

**Boundary principle:** Disconnecting a client must not invalidate the authoritative state of an admitted run. Full migration of every execution dependency is not necessarily required in 7a.

## 4. Risk and coupling points

| Coupling | Risk | Required treatment |
|---|---|---|
| Slice 6 inference scheduler | Duplicate acquisition, deadlock or leaked permits | Preserve scheduler behavior and establish one acquisition path |
| Renderer session stores | Stale state overwrites service-owned messages | Separate authoritative state from client projections |
| Placeholder identity | Duplicate assistant messages | Create and assign IDs once |
| Message persistence | Concurrent renderer and service writes | Establish exclusive run write ownership |
| Cancellation | UI disconnect accidentally cancels execution | Separate explicit cancellation from client lifecycle |
| Message queue and steering | Existing logic assumes locally owned active generation | Identify integration requirements without migrating unrelated behavior |
| Compaction | Competing modifications to conversation history | Ensure compatibility with authoritative session ownership |
| Executor–Judge | Completion hooks depend on renderer generation lifecycle | Preserve existing invocation semantics |
| Conversation caching | Changed session identity causes cache misses or new conversations | Preserve existing conversation identifiers |
| Restart recovery | Admitted work becomes detached from durable run state | Preserve Slice 5 recovery guarantees |

### Slice 6 scheduler integration

Session serialization and inference scheduling are separate responsibilities.

- **Session serialization:** Determines which command may execute against a particular conversation.
- **Inference scheduling:** Determines when execution may consume model or inference resources.

Slice 7a should move session serialization into the run service without replacing or duplicating the Slice 6 scheduler. Investigate the acquisition and release logic currently in `generation.ts` before deciding whether its call site needs to move.

The resulting execution path must guarantee:

- Only one authoritative session owner.
- Exactly one scheduler acquisition per applicable inference operation.
- Correct release on cancellation, exceptions and normal completion.
- Continued concurrency between independent sessions, subject to scheduler limits.
- No regression in existing Slice 6 scheduling behavior.
**Design reconciliation (verified):** `docs/phase1-reliability-design.md:41-59`, especially row 49, agrees with sections 3/4 on all four service responsibilities and client-only effects. Rows 50-51 require durable session/blob ports, settings and host-safe provider/prompt dependencies; 7a alone cannot activate a true main-host route while storage/generation are still renderer-dependent. The handoff's 7b/7c are prerequisites alongside 7a. Rows 56-59 place compaction, durable queue/steering, Judge and the desktop/HTTP/phone boundary in subsequent increments; preserving their behavior now is consistent, not permission to leave them permanently client-owned. Row 49 also explicitly names title/config coupling: `messages.ts:421-423,461-466` obtains settings/remote config and triggers auto-title; preserve behavior and account for this dependency, not simply classify it as presentation.

**Row 7 discrepancy / activation gate:** `docs/phase1-reliability-design.md:155,165` requires capability-flagged routing behind existing API, service-owned writes, and matching authoritative status for all three clients (desktop, HTTP, phone) before enabling each migrated capability. Section 3 omits explicit HTTP parity and route flag; sections 3/5 permit internal ownership verification before all dependencies move, but that does not satisfy route activation. Row 7 also requires an integration flow destroying/reopening desktop window mid-run, HTTP/phone access while absent, event replay and single ownership. Keep this as a later integration gate if 7a cannot run independently; do not claim row-7 acceptance until it passes. The planned order itself is consistent.

## 5. Test plan

### Before cutover

**PASS — 35 files, 542/542 tests, exit 0**. Checkout `4d3c0455`, 2026-12-14, Vitest 4.1.10, 13.66 s. Ran the exact files below using `pnpm exec vitest run --cache=false --reporter=default --maxWorkers=4 <files>` with live provider flags disabled. No full suite, build or production inference. Counts per file; overlapping coverage listed under primary category.

| Coverage | Existing test file | Baseline |
|---|---|---|
| Submission / placeholder | `src/renderer/stores/session/mobile-send-batch.test.ts` | PASS 7/7 |
| Submission / placeholder | `src/renderer/stores/session/local-api-pipeline.test.ts` | PASS 2/2 |
| Admission | `src/renderer/packages/local-chat-api.test.ts` | PASS 29/29 |
| Admission | `src/renderer/stores/session/action-guard.test.ts` | PASS 8/8 |
| Admission | `packages/chatbox-core/src/session/action-gates.test.ts` | PASS 20/20 |
| Session serialization / queue | `src/renderer/stores/session/message-queue.test.ts` | PASS 49/49 |
| Session serialization | `packages/chatbox-core/src/generation/generation-lock.test.ts` | PASS 6/6 |
| Serialization / alternate placeholders / scheduler | `src/renderer/stores/session/generation-locking.test.ts` | PASS 18/18 |
| Serialization / continuation cancellation | `src/renderer/stores/session/orchestration-locking.test.ts` | PASS 6/6 |
| Persistence / competing terminal writes | `src/renderer/stores/session/messages.test.ts` | PASS 5/5 |
| Streaming/persistence | `src/renderer/stores/session/__tests__/streaming-message.test.ts` | PASS 12/12 |
| Streaming/persistence | `packages/chatbox-core/src/application/session/streaming-message-snapshot.test.ts` | PASS 1/1 |
| Streaming/persistence | `packages/chatbox-core/src/application/session/streaming-write-coordinator.test.ts` | PASS 7/7 |
| Streaming/persistence | `packages/chatbox-core/src/generation/stream-chunk-processor.test.ts` | PASS 73/73 |
| Streaming/persistence / cancellation/failure | `packages/chatbox-core/src/generation/GenerationService.test.ts` | PASS 81/81 |
| Streaming/failure | `packages/chatbox-core/src/generation/generation-flow.test.ts` | PASS 12/12 |
| Streaming/persistence integration | `test/integration/session-streaming-alignment.test.ts` | PASS 14/14 |
| Cancellation/failure | `src/renderer/stores/session/generation-cancellation.test.ts` | PASS 18/18 |
| Cancellation/failure | `packages/chatbox-core/src/application/session/generation-stop-recovery.test.ts` | PASS 13/13 |
| Cancellation/failure | `src/renderer/stores/generationStopOperations.test.ts` | PASS 2/2 |
| Slice 6 scheduling | `src/shared/inference/local-scheduler.test.ts` | PASS 16/16 |
| Slice 6 scheduling | `src/renderer/packages/inference-scheduling.test.ts` | PASS 6/6 |
| Slice 6 Judge dispatch | `src/renderer/packages/executor-judge/judge-session.test.ts` | PASS 33/33 |
| Slice 6 image dispatch | `src/renderer/stores/imageGenerationActions.test.ts` | PASS 6/6 |
| Slice 5 recovery / deduplication | `src/renderer/storage/RunLedger.test.ts` | PASS 21/21 |
| Slice 5 recovery | `src/shared/run-recovery.test.ts` | PASS 5/5 |
| Slice 5 recovery | `src/renderer/packages/session-startup-recovery.test.ts` | PASS 15/15 |
| Slice 5 recovery | `packages/chatbox-core/src/application/session/session-generation-recovery.test.ts` | PASS 3/3 |
| Slice 5 recovery | `src/renderer/stores/resume-interrupted-run.test.ts` | PASS 4/4 |
| Slice 5 recovery / budget continuation | `src/renderer/stores/continue-budgeted-run.test.ts` | PASS 4/4 |
| Slice 5 recovery / quit | `src/renderer/stores/run-history.stop.test.ts` | PASS 3/3 |
| Slice 5 tray delivery | `src/renderer/stores/run-tray-sync.test.ts` | PASS 3/3 |
| Slice 5 recovery presentation | `src/renderer/components/session/RunRecovery.test.tsx` | PASS 12/12 |
| Slice 5 quit guard | `src/renderer/components/session/RunQuitGuard.test.tsx` | PASS 7/7 |
| Slice 5 durable tool effects | `src/renderer/packages/model-calls/tool-admission.test.ts` | PASS 21/21 |

Coverage notes: `mobile-send-batch.test.ts:64-153` pins duplicate run admission, preparation failure, atomic mobile user/reply creation before draft release, draft retention and sequential desktop insertion. `local-api-pipeline.test.ts:59-102` exercises real desktop send/storage with test provider and rejects invalid selection before writes. `generation-locking.test.ts:104-306` pins serialization, slot admission and alternate-reply preparation. `tool-admission.test.ts:144-174` exercises fake non-idempotent tool intent/effect/result cuts and blocks unknown outcomes. These tests establish existing renderer/core behavior, not main-host independence, real window destruction/reconnect, HTTP/phone replay or cross-host single ownership. Prior Electron quit/tray/notification smoke results are historical, not rerun; the handoff identifies main branching and notification clicks as lacking automated coverage.

### New service-owned tests

| Test | Expected result |
|---|---|
| Basic send | One user message and one assistant placeholder |
| Invalid command | Rejected without unintended message writes; draft retained |
| Duplicate command | No duplicate run or messages |
| Concurrent sends to the same session | Existing serialization policy preserved |
| Concurrent sends to different sessions | Permitted within scheduler limits |
| Streaming completion | Correct message and terminal state persisted |
| Generation failure | Consistent failure state; ownership released |
| Cancellation | Run terminates and scheduler resources are released |
| Client disconnect/reconnect | No duplicate creation or competing writes |
| Stale client update | Cannot overwrite authoritative run-owned state |
| Scheduler regression | No duplicate permits or concurrency violations |
| Conversation identity | Existing model cache identity preserved |

### Proposed acceptance check

Using a deterministic fake provider:

1. Submit a basic chat command through the run service.
2. Verify that the service admits the command and creates the authoritative messages.
3. Disconnect the submitting client while generation is active.
4. Verify that the admitted run retains its ownership and state.
5. Reconnect and reconstruct the conversation from authoritative state.
6. Verify that no duplicate messages, lost writes or scheduler permit leaks occurred.

Full renderer-independent completion should be tested in 7a if the required execution dependencies have already moved; otherwise retain it as a Slice 7 integration acceptance criterion. Reconcile this check with the design document's implementation-order row 7 before implementation.

## 6. Recommended implementation order

| Step | Scope |
|---|---|
| 7a.1 | Establish source mapping and baseline tests |
| 7a.2 | Move command admission and session serialization |
| 7a.3 | Move placeholder creation and authoritative write ownership |
| 7a.4 | Adapt clients to consume service-owned state |
| 7a.5 | Verify parity, recovery and scheduler regressions |

No new UI, packaging, provider redesign or unrelated infrastructure changes.

**Recommendation:** Keep 7a focused on ownership rather than rewriting the generation runtime. Reuse existing persistence, scheduling and streaming machinery wherever possible.

**Review gate:** Source paths, tests and design reconciliation are verified above. Review the activation/prerequisite qualifications before 7a.2; updating the handoff is outside this verification pass. No production code or commits.
