# Slice 7f scoping

**Lumina Chat, Phase 1 reliability: Work-mode tools, approval UI, desktop IPC**

**Status**: Planning only. Verified against `H:\Lumina Chat` at `8e6b6b49` on 2026-12-15, with 7a through 7e complete. Runtime tests were outside this review.

## 1. Objective

Run work-mode tool calls for main-host sessions in the main service, using main-side admission policy and persisted approval requests that clients read and answer over desktop IPC. A pending approval must not depend on a renderer dialog callback or on the renderer that started the run, and workspace and command policy must produce the same decision for direct, paused and background execution.

## 2. Current state

| Responsibility | Verified current ownership |
|---|---|
| Tool loop and tool implementations | Renderer-owned. `stores/session/tools-builder.ts` builds the toolset (`run_command`, filesystem tools, memory, image, browser, MCP, PTC) and injects it into the renderer `GenerationService`. Tool implementations run in the renderer and reach the OS through preload IPC: `skills:user-exec` and `skills:resolve-command-retry` (`src/main/skills/ipc-handlers.ts`), and `sandbox:*` read/write/edit/search/kill handlers (`src/main/sandbox/ipc-handlers.ts`). |
| Admission and policy | Mostly renderer-owned. `packages/model-calls/tool-admission.ts` classifies actions, enforces blocked sites, protected resources, forbidden effects, the taint rule, unattended denials, budget reservation and RunLedger outcomes (gated on `runHistoryEnabled`). `toolsets/run-command.ts` receives `approvalMode` and `workingDirectories` from session settings and throws `UserExecApprovalPausedError` / `CommandEscalationApprovalPausedError`. `packages/user-exec-approval.ts`, `user-exec-whitelist.ts` and `user-exec-ai-policy.ts` decide auto-approval; `packages/executor-judge/command-policy.ts` holds the read-only/local classification. `packages/model-calls/safety-policy-settings.ts` reads the effective lists from main over IPC. |
| Main-side enforcement | Partial. `src/main/safety-list-settings.ts` owns user and effective blocked sites, protected folders and `alwaysAskCommands`. `tool-protected-paths.ts` and `desktop-tool-protected-paths.ts` check protected locations and blocked/protected mentions, but the desktop checks are gated on `VITE_RUN_HISTORY=1`. The sandbox manager validates paths against the `workingDirectories` the renderer passes to `sandbox:init-temp`. `skills/user-exec-runner.ts` logs `approvalSource` as audit-only and does not enforce approval. `command-execution-policy.ts` only matches sandbox-failure retry references. |
| Approvals and resume | Paused tool calls are persisted inside the assistant message as `contentParts` with `state: 'paused'` and a `pauseReason`; `GenerationService` sets phase `paused`, `finishReason: 'tool-call-paused'` and the ledger records `waiting` plus `approvalExpiresAt`. `PendingActionBar.tsx` scans message parts through `@chatbox/core/message-approval#listPendingPauseInteractions`, calls `currentGenerationService.continuePausedToolCall` or `stopPausedToolCall`, and the continuation re-enters the renderer tool executor with a call-scoped `approved` binding (`approvalWorkdir`, file preview version). There is no separate approval request record and no answer path outside the renderer process. |
| Main-host runs today | `BasicChatRunService.generate()` streams text only: `provider.model.chatStream(prompt, { agentMode: false })` with no tools, no tool loop, no execution and no approval state. `auxiliary` accepts portable tool schemas only to return model tool-call names and arguments. Runs are mirrored into the renderer RunLedger (`basic-chat-run-mirror.ts`) only so the renderer admission gate recognizes them; that gate wraps renderer tools, which main-host runs never call. `basic-chat-run-ipc.ts` restricts every existing operation to the main application frame. |
| Desktop HTTP boundary | `src/main/local-chat-api/desktop.ts#dispatch` forwards every call to the renderer with `wao-api:request` and returns 503 when the renderer controller is not ready or the window is missing or destroyed (plus 429 at 32 pending calls and 504 on timeout). This is the known 7j gap; 7f only records it. |

## 3. Scope

In 7f:

- A main-host tool loop for work-mode runs that executes the file tools and `run_command` in-process through existing main capabilities (sandbox manager, `file-mutations`, user-exec runner, command escalation reference) behind service interfaces, with results, failures and tool-call parts persisted durably.
- Main-side admission and policy for those calls: shared classifier, effective safety lists, protected and blocked checks, taint state, session approval mode and durable working-directory grants.
- Persisted approval requests with service-owned pause, approve, deny, expiry and resume, replacing any wait on a renderer dialog callback. Tool-call parts keep their paused projection for history and UI.
- Desktop IPC to read and answer approval requests (main-frame authorized), and the renderer approval UI reading and answering persisted requests when the main-host client is active. Flag-off renderer behavior is unchanged.
- One admission path preserved across direct runs, paused and resumed runs, queued deliveries and background follow-ups. Unattended runs keep denying unverifiable tools without prompting.

Out of 7f:

- 7g: PTC nested tool approvals and bridge callbacks, and all MCP tools, lifecycle, secrets and OAuth.
- 7h: Judge toolset, read-only Judge `run_command`, orchestration and verdict projection.
- 7i: built-in browser tools and page actions, plus `app_action_approval` (browser scripts, uploads, origin scope). Image generation approval remains with its owning path unless the open question below decides otherwise.
- 7j: desktop, HTTP and phone client boundary, including the `desktop.ts` 503 dispatch gap, answering approvals from HTTP or phone, history, cancellation and replayable run events with the window absent.
- User-editable allow-lists (backlog), "approve and remember" grants, storage or provider ownership changes, execution isolation, and any sandbox behavior change.

## 4. Design

- **Service-owned dispatch.** The main run loop parses model tool calls, validates arguments, runs the dispatch policy, executes the tool and appends the result before the next provider step. Tool schemas and descriptions shared with the model are defined in a host-safe module so the main and renderer toolsets describe the same contract. Execution calls main modules directly instead of round-tripping through preload IPC.
- **Persisted approval request.** The durable session store gains approval records alongside the queue, keyed by request id and bound to `sessionId`, `runId`, reply message id, `toolCallId`, tool name, canonical working directory, an arguments digest, the UI payload (command and explanation or file title, preview, stats and edit version; escalation retry reference and justification) and the session policy context used to decide (approval mode, granted working directories, effective safety lists). Status moves `pending` to `approved`, `denied` or `expired` exactly once, with the answering client identity and timestamps. The paused tool-call part stays a projection written by the service, not the decision record.
- **Pause without a callback.** When admission requires approval, the service creates the pending request, writes the paused tool part and a waiting state, and ends the attempt without holding a promise or permit open. An answer is a service command: it transitions the request conditionally, revalidates policy and binding under the session lock, then executes only the reviewed call once, records the result, clears the pause and resumes the provider turn. Denial keeps the existing batch-scoped refusal semantics. Expiry is evaluated by the service on answer, on restart and on read; it does not rely on a UI timer.
- **Policy preservation.** Promote the pure policy code (command classifier, whitelist and AI eligibility inputs, blocked/protected/forbidden/taint helpers) into a shared module used by both the renderer path and main admission, so the two cannot drift. Main reads effective safety lists from `safety-list-settings.ts`, working-directory grants and approval mode from the durable session settings, and never accepts an `approved` flag, approval mode or directory list supplied by the renderer for a main-host run. Main admission does not depend on `VITE_RUN_HISTORY`. Policy is evaluated when the request is created and again immediately before execution. The sandbox-first host retry path keeps using the main sandbox and `command-execution-policy.ts` reference; file mutation approval stays bound to the previewed content version. For main-host runs, a smart-mode command explanation is produced through the main auxiliary operation (`commandAssessment`) when needed, with the existing failure fallback.
- **Renderer approval UI.** The renderer reads pending approvals (projected with the session read or pushed as an event) and answers with `{ sessionId, requestId, decision }` through `mainBasicChatClient()`, gated by `LUMINA_MAIN_BASIC_CHAT=1` like prior passes. Answers carry no command, directory or approval data; the service looks the request up and validates it. `PendingActionBar` renders the persisted request, shows the deadline from the request, and refreshes on conflict or stale answers. With the flag off, the current paused-part path is untouched.

## 5. Risks and failure modes

| Risk | Treatment and verification |
|---|---|
| Crash while an approval is pending | Request, paused part and waiting state are durable. Restart recovery must keep the request readable and resumable if unexpired, or mark it expired and settle the run without executing the tool or sending a provider request. Test crash before and after the pending write. |
| Crash after approval, before or during execution | Record an execution intent before invoking the tool and completion after persisting the result. A restart must never auto-run a call whose outcome is unknown; it surfaces the existing outcome-unknown review instead. Test cuts at intent, effect and result. |
| Two clients answering | The `pending` to resolved transition is conditional on the stored status; the first answer wins and the second receives the resolved state as a conflict, with no second execution. Test concurrent approve and deny. |
| Stale approvals after restart or policy change | Answering revalidates expiry, arguments digest, canonical working directory, content version, session approval mode and effective lists. A changed binding does not reuse the old grant: the service creates a fresh request or denies with a reason. Test setting, directory and safety-list changes while pending. |
| Policy drift between renderer and main | One shared classifier and policy module, one effective-list reader in main, and parity tests feeding the same commands and paths through both paths. The build-time `VITE_RUN_HISTORY` gates must not weaken main admission. |
| Request and message part disagreeing | Only the service writes both, under the session lock; the message part is projected from the request outcome. Projections are read-only in clients. |
| Renderer window absent | Because pause no longer waits on a dialog callback, the run survives a closed window and the request stays pending until a client answers or it expires. Desktop IPC is the only answer path in 7f; HTTP and phone answering and the `desktop.ts` 503 gap remain 7j. |
| Background and queued runs | Queued and background deliveries run through the same admission path. Unattended runs deny unverifiable tools without creating requests. A session with a pending approval must not let the queue deliver the next message into the paused turn; confirm the existing `awaitingPauseDecision` deferral has a main-host equivalent. |
| Background tool effect outside the run | Approved commands and file changes are real side effects, with the existing sandbox and checkpoint rules. Deny, expiry and crash recovery must leave the fixture marker absent; approved runs execute once. |

## 6. Passes

| Pass | Exit condition and tests |
|---|---|
| 1. Shared policy parity | Move the pure command classifier, approval eligibility inputs, taint and blocked/protected rules into one shared module consumed by main and renderer; renderer behavior unchanged. Tests: existing `command-policy.test.ts`, `run-command.test.ts`, `tool-admission.test.ts` plus new parity coverage comparing main and renderer decisions over a shared command/path table. |
| 2. Persisted approval requests in the service | Durable request storage and transitions, policy evaluation in main, paused projection, expiry and conditional answers, binding revalidation. Use a fake tool behind the service interface; no work-mode execution yet. Tests: new `basic-chat-approval.test.ts` modeled on the existing service tests for pause, restart, expiry, concurrent answers and binding drift. |
| 3. Main-host work-mode tool execution | Tool loop and dispatcher for file tools and `run_command` through main sandbox, `file-mutations` and user-exec capabilities; auto-approval paths, approved continuation executing once, denial, unattended and queued deliveries. Tests: extend `basic-chat-run-service.test.ts` and the main sandbox, file mutation and command execution suites; crash cuts proving no duplicate or unknown-outcome re-run. |
| 4. Desktop IPC and approval UI | New main-frame authorized IPC operations and run projection or event; `mainBasicChatClient` methods; `PendingActionBar` and `ToolCallPartUI` read and answer persisted requests when the flag is on, renderer path unchanged when off. Tests: IPC handler tests, `PendingActionBar.test.tsx` refactored against the main client, `ToolCallPartUI` admission tests, flag-off fallback. |
| 5. Isolated Electron rehearsal | A main-host work-mode turn pauses on a command; closing and reopening the window leaves the request answerable; approve runs the command once and its marker appears once; deny and expiry leave the marker absent; crash mid-approval recovers without execution; a background or queued run denies unverifiable tools. Patterns: `basic-chat-run-electron.test.ts` and the 7d/7e rehearsal tests. Production activation review stays with 7j. |

**Review gate**: Approve the shared policy module location, the persisted approval request shape and its expiry semantics before implementation. Any main-host tool execution whose policy or approval mode comes from renderer-supplied data, or any approval not bound to a persisted request, arguments and working directory, blocks cutover.

## 7. Decisions

Decided Dec 15: keep it simple; it has to work first, so no additional complexity beyond what 7f needs.

1. **Approval deadline.** One service-owned deadline per request, derived from settings and shown in the UI. No client-side countdown.
2. **Tool boundary.** 7f moves only the filesystem tools and `run_command` (command, escalation and file-mutation approvals). Image generation and `chatbox_cli` stay out.
3. **Command explanation.** No AI explanation in 7f; `smart` mode prompts without one until a later pass.
4. **Working-directory changes while pending.** Any change to the bound policy context invalidates the pending request.
