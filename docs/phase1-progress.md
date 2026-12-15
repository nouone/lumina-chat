# Phase 1 progress
## Item 0 — Automatic Judge review and run history cleanup

- Automatic Judge review skips brief social exchanges when the prompt and reply contain only matching conversational text, with no tools, attachments, or links. Other automatic reviews omit the workspace toolset when the reply made no tool calls, preserving the fail-closed unverified verdict for unevidenced approval.
- The Judge runtime and settings recognize reasoning capability from the model registry. Run History now shows live chat names, status badges, elapsed time, usage and a chat link. The ledger and send flow stop capturing chat names on new runs.
- Verified with VITE_RUN_HISTORY=1: 64 tests across auto-review, Judge session, Judge settings, Run History and RunLedger.

## Item 1 — Shared blocked-site policy

- Shared browser and tool admission use the same default and environment domains. Admission rejects blocked-site references in network-capable inputs, including URL-bearing remote tools and PTC source and bridge calls. Remote executors without reviewed semantics remain denied.
- Managed page fetches use local, credential-free HTTP(S) with redirects refused. Search transports check their destinations before dispatch, refuse redirects and omit blocked links from results. The existing browser request interceptor covers page-initiated requests.
- Shell and code approval remains available. Its approval text states that runtime network destinations are not checked against blocked sites.
- Verified 114 targeted tests across admission, transport, browser, PTC, page fetches, search, and shell approval. Follow-up verified all 24 targeted search, page-fetch, and blocked-site tests. Runtime searches return Bing results when configured search is unavailable. Settings connection checks surface the configured provider error.

## Item 2 — Explicit policy denials

- Shared admission and blocked-site transport failures return policy-specific model-facing tool errors with a direction against retrying through other tools. Browser refusals and script request denials use the same wording.
- PTC retains the first nested policy denial in the outer model result, including when the program handles the error internally. Nested shell approvals retain the approval explanation and runtime network warning.
- Verified 89 targeted tests across shared admission, browser, page fetch, browser origin policy and PTC.

## Item 3 — Backend safety-list settings

- Added a dedicated desktop settings store and first-party backend API for listing defaults and user additions, adding and removing entries, and testing URLs or paths. Settings IPC is scoped to the main application frame. Successful changes apply in memory immediately and log the action, list and entry count.
- Merged environment and user blocked sites with the read-only defaults, including the seven requested additions. The browser and admission use the effective list. Managed filesystem tools enforce canonical protected paths, and shell, code and nested PTC calls refuse explicit protected references. User command entries force approval even when an otherwise read-only command would skip it.
- Verified 122 targeted tests across settings, protected paths, shared admission, Windows shell and file execution, and command approvals. The native shell and nested PTC tests verify that an explicit settings-file write is refused. Arbitrary approved code can still compute a protected path at runtime, as tracked under Execution isolation.

## Item 4 — Run History prompt and admission summary

- The list reads each run's exact user message by ID, including older runs, and displays its first line as the title and the live chat name as secondary text. Deleted or unavailable prompts have an explicit fallback. Prompt text stays in the conversation store.
- Rows show approval and denial totals, counting each tool call once per outcome and including declined approvals in denials.
- Verified 10 targeted Run History and ledger tests, including distinct prompts in one chat and duplicate admission events.

## Slice 3 handoff — Run budgets

- Done in `576daf8d`, behind `VITE_RUN_HISTORY`. The ledger reserves tool calls, tokens, priced spend, and active time before managed dispatch. It reconciles reported or estimated usage, stops at the limiting dimension, and retains outstanding charges conservatively across restart. Primary inference, compaction, titles, Work Mode classification, and Executor–Judge share the ledger. Interactive runs default to uncapped. Autonomous background follow-ups use the unattended defaults, with per-Copilot overrides.
- The four-hour approval default persists across reloads and is configurable in Agent settings. Run History shows the limiting dimension, offers cancellation, and asks for confirmation before extending a budget. Continuation requires a settled current reply, retains prior tool results and charges, and records the new attempt separately.
- Verified 374 targeted tests in 17 files. Coverage includes a version-one ledger upgrade, concurrent reservations, price and token stops, partial usage, approval expiry on reopen, SDK dispatch order, and continuation confirmation and refusal. Repository-wide typechecking still reports diagnostics in unrelated session, terminal, and image code. No packaging or release gate ran.
### Isolated Electron smoke test — 2026-12-14

- PASS with `VITE_RUN_HISTORY=1` and a loopback fake OpenAI-compatible provider. A synthetic 63,900-token report against a 64,000-token cap stopped the next request before it reached the provider. Confirming the extension in Run History sent exactly one further request with the saved `read_file` result. The ledger recorded one file read and one linked continuation attempt, and the reply completed.
- PASS after restarting Electron on the same isolated profile with a one-minute approval deadline. The saved run became `expired`, the paused tool row recorded the expiry, and the fake provider received no further request. The command’s fixture marker was absent.
- Fixed the Run Budget Settings syntax error surfaced by development startup and the continuation failure caused by the saved stop error excluding the reply from prompt context. The regression test checks that the reply’s error is cleared in storage before inference, with the settled result preserved. All 11 targeted continuation and Run History tests passed. No packaging or release gate ran.
- Still untested live: aborting an in-flight provider request, subscription counters, local GPU reservation-time estimates, and a live scheduled source.

## Slice 2 — Shared tool admission

- Shipped behind `VITE_RUN_HISTORY=1`: a shared local tool dispatcher, input/output checks, execution classes, fail-closed unclassified tools, approval enforcement, taint propagation, protected filesystem and command-path checks, and admission outcomes in run history and tool rows.
- The agent browser checks the blocked-site list and origin scope at the shared request boundary, keys runs by tab, limits temporary origins to a single action, blocks unattributed traffic, records blocked origins, and destroys scoped documents at run end. User-supplied one-time origins are captured by the approval UI and do not become model input fields.
- Verified 493 targeted tests across 19 files and a real isolated Electron smoke test: a tainted script attempted a POST to an unapproved local origin, the destination received zero requests, the ledger recorded the origin denial, and the run-owned tab closed. The managed filesystem and PTC profile reads and the explicit shell profile reference were refused before execution.
- Deferred to Execution isolation: approved shell and code can compute destinations at runtime, beyond the source-text check. Also deferred are stronger guarantees for opaque scripts and shell commands, same-origin data transfers, and speculative DNS paths outside Electron's request hook. Tools without reviewed semantics or a local executable remain unavailable under the flag. Unsupported external actions stop before dispatch.

## Backlog — Safety hardening

- Safety settings changed outside the UI may only tighten; removals are ignored and flagged.
- Agent browser and web fetch block localhost and the Local Chat API.
- Protect the Lumina install folder (`app.asar`) and repo as protected folders.
- Approval card flags commands mentioning `APPDATA`, `Lumina`, `Wao` or settings.
- Execution isolation (restricted account or WSL/container) closes the runtime-path gap for approved shell and code.

## Slice 4 handoff

- Completed the app-private journal engine for staged text writes and run-scoped rewind. It records before-images and expected hashes, resumes interrupted journal entries, and preserves conflicting paths.
- Verified the checkpoint and file-mutation suites.
- Managed desktop workspace writes and edits carry tracked run and tool IDs into the journal. The sandbox backend rechecks active workspace grants before restoring files. Windows sandbox and admission tests passed.
- Journal access expires before-images after 30 days and evicts oldest snapshots to stay within 2 GB. Session deletion purges checkpoint entries. Rewind reports unavailable snapshots alongside restored and conflicted paths.
- Verified 46 focused checkpoint, mutation, Windows sandbox, and admission tests, plus 74 renderer filesystem cases. One platform-gated mutation test and three POSIX renderer fixtures were skipped on Windows.
- Staged writes use explicit file synchronization supported by the repository Node types. The checkpoint and Windows sandbox suites passed after the change.
- Isolated Windows Electron smoke test passed on 2026-12-14 with `VITE_RUN_HISTORY=1`. The renderer dispatched two managed edits and a create through tool admission and the sandbox IPC. After an external process changed one edited file, run rewind restored the other edit byte for byte, removed the created file, and reported the conflict while preserving the external contents. A repeat rewind returned only the same conflict. The harness used a temporary IPC route to call the existing backend. No product code changes or packaging were needed.
- Next: start Slice 5 by mapping the durable run and tool-attempt states at restart, then test a fake tool at the intent, effect and result boundaries.

## Backlog — Rewind (after v1)

- v1 is whole-run rewind only, available when the run is not active, desktop only.
- Later if needed: per-edit rewind, "Rewind to here", reverse-diff preview, "Not rewindable" labels for shell side effects.

## Slice 5 handoff — Restart recovery

- Finding (from an earlier pass whose commit was lost): the run ledger records tool admission durably, but generic tool completion is not independently durable. After a restart, a tool that ran but whose result wasn't saved can't be told apart from one that never ran.
- Done (5b, committed as 3f295bdf):
  - Each tool call has a durable `toolExecutions` record (strict-durability writes): `intent` on reservation, `completed` once the result passes checks, `approval-required` on an approval pause.
  - On restart, every call still at `intent` becomes `Outcome unknown`. A result refused after the tool ran is also recorded as `Outcome unknown`, with a reason: `result-invalid`, `result-too-large` or `not-serializable`.
  - An unsettled call blocks `resumeRun` (`outcomeUnknown`), budget continuation and the safe-reply lookup. A finished or unknown call is never reserved again, so the tool never runs twice.
  - `resolveUnknownOutcome(runId, toolCallId)` marks an unknown call `user-reviewed`. Resume may then pass it, and the tool is still never re-run.
  - Tests: fake non-idempotent tool cut at intent, effect and result; each refused-result reason; review unblocks resume without a re-run.
- 5c: see "Slice 5c handoff" below.

## Slice 5c handoff — Recovery UI, quit guard, tray (committed c96ea733)

- Interrupted banner (Resume, Leave as is): shows under the run's reply and in Run History, only when a resume would be allowed (run interrupted, no call with an unknown outcome, reply settled). `resumeRun` now also resumes interrupted runs, records a new attempt, and never re-runs a finished tool.
- Outcome unknown panel: lists each such call with tool name, exact arguments and a plain reason. "I've checked, continue" calls `resolveUnknownOutcome`, the row shows "Checked", and Resume is enabled once every call is checked. "Leave stopped" dismisses the panel. The ledger stores only tool names, so arguments come from the reply's tool-call parts and show "Arguments unavailable" if missing.
- Quit guard: in `before-quit` and the window close handler, so tray Quit, the menu, Cmd+Q and closing the last window are all covered. Dialog "N runs are active": "Keep running in tray" (default) or "Stop and quit" ("Stopping N runs…" while states are saved). No dialog when nothing is running. Renderer messages are accepted only from the main window.
- Tray: tooltip like "Lumina Chat · 1 running, 1 waiting for approval", or "idle". A notification fires when a run stops as Interrupted, Outcome unknown or Budget stopped; clicking it opens that chat with the run's details.
- Stale reply flag: startup recovery and `stopRunsForQuit` set `generating: false` on an interrupted run's reply, so the banner can show after a crash (`clearReplyGenerating` in `run-history.ts`).
- Decisions: only `running` runs count as active for the quit dialog (waiting approvals survive a restart); no queued count in the tooltip; the guard also holds back the updater's normal quit behind the dialog; "Keep running" creates a tray if none exists, or minimizes if one can't be created.
- Tests: 88/88 across the related files before the stale-flag fix; 40/40 on the four files re-run after it. `tsc` shows no errors in touched files. Judge approved the stale-flag fix.
- Electron smoke test (`VITE_RUN_HISTORY=1`) PASS on all 5 steps, 2026-12-14: (1) closing the window during a long run showed the quit dialog with Keep running as default; (2) Keep running, tray tooltip showed "1 running"; (3) Stop and quit, relaunch, showed the banner with Resume; (4) force-kill mid-run, relaunch, banner showed; (5) a budget stop (token cap) sent a notification and clicking it opened the chat with the run's details. The `main.ts` quit branching, tray and notification click still have no automated tests, but are now manually verified. Slice 5c is done.
- Backlog: new strings are English-only (not in translation files; notification text not localized in main); budget continuation panel does not refresh live after a call is checked. Translation type errors in `RunBudgetSettings.tsx` (lines 24 and 102) fixed with `?? undefined`, Judge-approved, pending its own commit.
- Next: slice 6 (local inference scheduler).

## Slice 6 handoff — Provider concurrency scheduler

- 6a: scheduler core as a standalone module (`src/shared/inference/local-scheduler.ts`), keyed by provider id rather than GPU device. Concurrency limit is a per-provider, user-declared setting, not detected hardware — works identically for local providers (Basalt, Lamina) and remote ones (OpenRouter). Priority tiers (interactive > Judge > scheduled > image), aging, a bounded queue, cancellation, separate session/cache-identity locks, and suspend/resume for nested same-provider calls (deadlock prevention).
- 6b: wired into the three real dispatch call sites (`generation.ts`, `judge-session.ts`, `imageGenerationActions.ts`) via a thin adapter (`src/renderer/packages/inference-scheduling.ts`). Schema gained `concurrencyLimit` on provider settings. Resolution order: explicit limit, then loopback host defaults to 1, then remote default 8.
- 6c: run queue UI — amber "Waiting — <provider> busy" badge with queue position, shown in the chat run header and Run History detail, cancelable via the scheduler handle's own `cancel()`. No GPU/device concepts anywhere in the UI, matching the design pivot away from hardware detection.
- 6d: per-provider "Concurrency limit" field on every provider's settings page, built-in and custom alike, with the resolved default shown as a placeholder and an advisory note when a sibling loopback-hosted provider is already capped at 1.
- Enforcement gap closed: `ScheduledHandle` gained `whenRunning()`, a promise that resolves when the scheduler admits the request and rejects on cancel before admission, which also fixed a stale-gate bug in `resumeAfterDependent()` along the way. All three real dispatch call sites (`generation.ts`, `judge-session.ts`, `imageGenerationActions.ts`) await it before dispatching, so the configured concurrency limit is actually enforced, not just bookkept, and 6c's UI now gates on the same state it reports. One real behavioral side effect: same-`sessionKey` requests now serialize at dispatch (the scheduler's session lock was already designed in, just not enforced before).
- Next: slice 7 (scope 7a in detail).

## Slice 7 — Main-host cutover in increments

Per the design doc's runtime-placement coupling table and implementation-order row 7: introduce main hosting first for basic chat behind the existing API, then compaction/steering, then each work-mode capability and Judge. Each sub-slice ships behind a capability flag and enables its route only once the service owns the relevant writes and all three clients (desktop, HTTP, phone) see the same run status.

- 7a. Run-owned basic chat. Move command admission, session serialization, placeholder creation and write ownership for the send flow behind the service; keep draft clearing, notifications, speech playback, query invalidation and presentation in clients. Foundational — everything else in slice 7 depends on this.
- 7b. Durable storage and settings ownership. One writer for session repository, blobs and settings, with durable ports; inventory provider secrets, session migration and cache invalidation before cutover. Needed alongside 7a since service-owned writes require service-owned storage.
- 7c. Provider dependencies and prompt preparation. Host-safe model transport, credential/config resolution, attachments, RAG, memory, workspace and Copilot defaults behind a dependency; protected vision/engine implementations stay outside the migration. Unblocks generation running off-renderer.
- 7d. Compaction. Reuse existing planning/service logic with service-side model budgeting and writes; project compaction UI state over events. Depends on 7a–7c.
- 7e. Queue and steering. Durable, sequenced service commands replace localStorage-based drain/consumer ownership; migrate pending entries once with their conversation anchors and message IDs; preserve turn edits, deferrals and safe insertion boundaries. Depends on 7a.
- 7f. Work-mode tools, approval UI, desktop IPC. Reuse main capabilities behind service interfaces; persist approval requests instead of waiting on a dialog callback; preserve workspace and command policy across direct, paused and background execution. Depends on 7a–7c.
- 7g. PTC bridge and MCP stdio/HTTP/OAuth. Route child callbacks to the service dispatcher with progress as events; recompose the MCP core controller with service-owned lifecycle and secret storage, replacing renderer IPC and OAuth callbacks with a client authorization challenge when interaction is required.
- 7h. Judge orchestration and review lifecycle. Recompose its ports, move auto-review admission into the run service, project persisted verdicts into message parts. Depends on 7a and 7f.
- 7i. Built-in browser and page DOM. Separate Electron-owned page execution from view attachment and host-sender lookup; preserve tab/session attribution and request cancellation; an attached client handles visible handoff. Riskiest and most Electron-specific — last among the capability moves.
- 7j. Desktop/HTTP/phone client boundary. Preserve existing HTTP auth, pairing and response shapes while routing run operations directly to the service; add phone history, run cancellation and paired-client settings; replace window-presence assumptions with service readiness and replayable run events. This is the integration slice tying the others together — matches row 7's own acceptance test (destroy/reopen the desktop window during an active run, verify HTTP/phone access with the window absent, verify event replay and single ownership).

## Slice 7a handoff: Run-owned basic chat

- Main-host run service now owns, behind `LUMINA_MAIN_BASIC_CHAT=1` (off by default, renderer's normal send path untouched): command admission, per-session serialization, message/placeholder IDs, durable streaming writes, provider dispatch, and cancellation for basic text chat.
- The inference scheduler is shared between renderer and main-host via IPC (one permit counter, not two), fixing a gap found during implementation where the two paths briefly used separate scheduler instances.
- Verified: renderer-free disconnect/reconnect integration test (client disconnects mid-stream, run completes, new client reconstructs identical state from durable storage, one scheduler acquisition/release, no duplicates) and a contention test proving the shared permit limit holds in both directions. 37 test files / 549 tests passing, no regressions.
- Explicitly open, not yet attempted: full app-level acceptance (destroy/reopen the Electron window mid-run, verify HTTP and phone clients see the same state), deferred because it needs storage ownership (7b) and provider/prompt plumbing (7c) migrated further first, per the slice-7 design.
- Next: scope 7b (durable storage and settings ownership) in detail.

## Slice 7c handoff: Provider dependencies and prompt preparation

- Four passes shipped, each behind `LUMINA_MAIN_BASIC_CHAT=1`: main-owned authenticated discovery (provider listing and credential/config resolution on the main host), main-host connection testing, generation/transport behind a host-safe model transport, and prompt/RAG/media dependencies (attachments, RAG, memory, workspace and Copilot defaults behind a dependency interface), with protected vision/engine implementations left outside the migration.
- `rendererCredentialConsumersReady` stays false for now: production activation of the main-host provider path is a separate decision, pending slice 7's full integration gate (7j).
- Next: 7d (compaction).

## Slice 7d handoff: Main-host compaction

- Four passes shipped, each behind `LUMINA_MAIN_BASIC_CHAT=1` (off by default, renderer's normal path untouched): main-host compaction runs (the automatic/manual/generation-time command family inside `BasicChatRunService`, service-owned `ongoing`/`requestOverhead`/`compactedSizes` state, summary via the existing auxiliary operation with one main-side ledger reservation, commit through the 7b durable session port, and the persisted compaction baseline that survives restart); projected compaction state (status, bounded streamed progress, terminal error and retry prompt on the run-state contract, replacing the renderer-only jotai atom); and the trigger/queue cutover (renderer send flow and manual entry points routed through the main commands, durable queue entry kept 7e-compatible, `deferIfBusy` path for renderer-owned work, renderer orchestration retired behind the flag).
- Pass 4 is the cutover rehearsal: a real-Electron acceptance test (crash mid-summary with a killed child, fresh-process recovery, no-immediate-re-trigger after restart, two simultaneous clients with one summary write and one reservation) written and committed but not yet executed, so cutover readiness is not yet confirmed. Production activation review stays with the slice-7 integration gate (7j).
- Next: 7e (queue and steering).

## Backlog — RunLedger / SQLite cleanup

- `src/renderer/storage/RunLedger.ts` (the IndexedDB `lumina-run-ledger` database backing the Running badge, Run History and Rewind) has no session-scoped delete method at all — confirmed by reading every exported function (`start`, `update`, `setStatus`, `settleToolExecutions`, `list`, etc.). `src/renderer/stores/session/crud.ts`'s `deleteSession`/`deleteSessions` never reference it. Deleting a chat today leaves every run row and its event history for that chat's turns orphaned in IndexedDB permanently.
- `docs/Slice-7b-scoping.md` already flagged this store as recovery evidence needing explicit handling ("Explicitly carry or reconcile ledger/recovery evidence for sessions crossing the boundary... Preserve recovery for unmigrated execution paths through the main command adapter"), consistent with the broader desktop direction away from renderer IndexedDB (`IndexedDBSessionRowStore`, `IndexedDBSessionMetaStorage`) and toward the SQLite stores already in use elsewhere (main-host `native-session-store.ts`/`basic-chat-session-storage.ts`; mobile's `SQLiteSessionRowStore`; renderer's own not-yet-cutover `SQLiteSessionRowStorage.ts`/`SQLiteSessionMetaStorage.ts`).
- Decision (Dec 14): don't patch delete-cleanup into the current IndexedDB implementation as throwaway work. Fold it into whichever slice migrates RunLedger to SQLite — not yet numbered — so the delete-on-session-removal behavior gets built once, against the real final shape, instead of twice.

## Backlog — Allowed-commands settings UI

- Goal: a settings panel in Agent settings to adjust which `run_command` commands the executor may run, instead of editing code. Today the allow-lists live in `src/renderer/packages/executor-judge/command-policy.ts` (read-only cmdlets; local verification tier; `classifyVitestRunCommand` for no-prompt vitest), and only `blockedSites`, `protectedFolders` and `alwaysAskCommands` are user-editable (`src/shared/safety-lists.ts`, `agent-safety-lists.json`).
- Wanted: user-editable lists for (a) commands that run without an approval prompt (for example vitest, tsc, git add/commit), (b) commands always asked (extends `alwaysAskCommands`), and (c) which of them stay allowed after untrusted content was read (the taint local tier). Show the current effective list, a reset-to-defaults action, and the reason a command was denied or prompted.
- Constraints: fail closed; user lists may add to or narrow the built-in tiers but never allow redirection, script blocks, `git push`/`pull`/`fetch`, installs or `curl` (the denied-syntax rules stay hard-coded). No "approve and remember" per command unless it goes through the same list.
- Open question: whether "remember this approval" belongs on the approval card (today approvals apply to one call and workdir only).

## Backlog — Chatbox naming cleanup

- The app is Lumina Chat. About 940 source files still say "chatbox" (display strings, `@chatbox/*` package scope, `chatbox-*` Tailwind and CSS tokens, `ChatboxAI` provider and API names, `chatbox_cli`, `chatboxai.com` URLs). Done so far: agent git instructions no longer add a Co-authored-by trailer and use the `lumina/` branch prefix.
- Do in this order, one commit per step: (1) user-visible strings and window/app titles; (2) agent-visible text (tool descriptions, skill names such as `chatbox-product-info`); (3) only then consider internal names. Leave the `ChatboxAI` provider, its endpoints and the `@chatbox/*` package scope alone unless the provider is removed, since renaming them changes behavior or breaks imports.

## Slice 7e handoff: Queue and steering (passes 1-3)

- Pass 1: main-host durable message queue. `send()` queues a busy session's message durably instead of throwing; delivers in order once the prior turn settles, resumes idempotently after restart, pauses rather than misdelivers into a diverged conversation. Took three rounds on a genuine concurrency bug — the per-session generation lock is held for the whole turn, so a naive busy-check inside the lock can never observe "busy" (by the time a second caller gets the lock, the first turn already finished); fixed by peeking `hasPendingSessionGeneration` before attempting the lock, plus correct admission-promise settlement across all four combinations of {fulfilled, rejected} × {admitted, not yet admitted}.
- Pass 2: main-host mid-stream steering ("Send now"). A flagged queued message jumps into an in-flight generation instead of waiting; since a single provider request can't take new input mid-flight, the loop breaks at a safe chunk boundary, finalizes the interrupted segment via the existing `generation-segment-split` structure command, and starts a continuation request. Handles multiple steers per generation, including several queued at one boundary.
- Pass 3: projected the durable queue/steering into `local-chat-api.ts` (HTTP/phone) and the renderer UI (`QueuedMessagesBar`, the manual-compaction gate, Judge auto-review), same `mainBasicChatClient()`-present-or-fallback pattern as 7d's `readCompactionRunning`.
- **Open finding from pass 3, not yet resolved**: `src/main/local-chat-api/desktop.ts`'s `dispatch()` forwards every HTTP call to the renderer over IPC and returns 503 if the window is missing or destroyed — confirmed by reading it directly. Pass 3's routing makes `local-chat-api.ts`'s own logic correctly main-host-aware, but that's necessary, not sufficient: the HTTP server still can't do anything at all without a live renderer window, because `dispatch()` is the single choke point upstream of `local-chat-api.ts`. "HTTP/phone access with the window absent" (the acceptance test named in the original Slice 7 breakdown and repeated in `docs/Slice-7e-scoping.md`) requires cutting `desktop.ts`'s own dispatch over to call main-host directly instead of forwarding to the renderer — a separate, not-yet-scoped piece of work. Flag for whoever scopes 7j (client-boundary integration): this is likely where it belongs, since 7j is the slice already responsible for the client-boundary acceptance gate.
- Known limitations accepted for pass 3: image/voice busy-sends via `local-chat-api.ts` still go through the renderer queue (main-host's send command is text-only); manual compaction queued behind other pending work still calls the renderer's `enqueueCompactionRequest`; desktop's own composer (as opposed to `local-chat-api.ts`) still sends/enqueues/steers entirely through the renderer path — flag-on parity for the desktop renderer's own generations was never this pass's scope.
- Pass 4: one-time migration of pending `localStorage` queue items into the main host at first activation (per-session atomic write, barrier against the recovery/drain race), plus a real-process crash rehearsal covering all four scoping-doc scenarios (crash before delivery, multi-step steer killed mid-sequence, anchor-mismatch pause, end-to-end migration). Found and fixed during review: a failed migration write left a session's queue stuck until the next app launch (claim stopped the renderer's own drain but nothing reverted it on failure); fixed to hand the claim back and resume the renderer's drain immediately instead.
- Slice 7e is otherwise complete. What's left before production activation (7j's scope): the confirmed `desktop.ts` dispatch gap above, and the known image/voice/manual-compaction limitations noted under pass 3.

## Out-of-slice bug-fix round (Dec 14)

Six commits landed outside slice 7 (five bugs plus one pure layout follow-on), verified by static diff review only, no tests executed:

- Judge verification surface (`f71df007`): the desktop Judge toolset shipped no `run_command`, so every Judge verification fell back to static inspection. `buildDefaultJudgeToolset` is now async and registers `run_command` via `buildRunCommandTool`, gated by a new two-tier `classifyJudgeRunCommand` policy: tier 1 read-only inspection, tier 2 verification commands (test runners, tsc, linters; watcher flags denied), with chaining and filter pipelines allowed.
- Tool-admission gate for host-driven turns (`ba0d55d2`): main-host runs had no renderer-side ledger row, so the RunLedger tool-admission gate never recognized them. Run admission and terminal state now mirror into the renderer's RunLedger (`basic-chat-run-mirror.ts`, `linkReply` at admission, terminal status at completion).
- Rewind staying disabled after a run finished (`5fba7236`): `RunFileChangesForReply` never refreshed on run completion, leaving the Rewind control stuck disabled.
- Run status badge placement (`8b45baea`, `0ee13abf`): the badge moved from the page header into the input toolbar, then merged into the Work Mode status row when that row is showing, instead of rendering separately.
- Stuck Running badge (`4ac485d4`): `modifyMessage`'s observe condition in `CurrentGenerationService` never matched a normal successful finish, so a terminal `finishReason` was never written to the RunLedger and the badge stayed Running forever. A 210-line completion-trace test landed with the fix (not executed in this round).
- Timeline Loader spinner (`abf56a94`): a logged `'running'` event in the Run History timeline reused the live-status badge component, so a past event animated forever. The spinner is now live-only; a history row gets a static icon instead.

## Known test issues

- inference-scheduling.integration.test.ts 'shares one provider permit...' still fails on hasActiveRuns staying true: the harness's createModel one-shot mock is consumed by the renderer leg, so the main-host run's generate never enqueues or unwinds and its active controller is never released. The test now cancels the lingering run; the cancel does not clear the non-aborted auxiliary controller that keeps hasActiveRuns true.

## Slice 7f pass 1 handoff: Shared policy parity

- Shipped only pass 1 (sections 4-7 of `docs/Slice-7f-scoping.md`); passes 2-5 and 7g-7j not started. No flag, no behavior change: renderer admission, `run_command`, approval and search paths call the same code as before.
- `a7f41b94`: moved the pure policy code into `src/shared/tool-policy.ts` — command classifier (`classifyRunCommandReadOnly`, `classifyJudgeRunCommand`, `classifyLocalRunCommand`, `classifyVitestRunCommand`, unchanged), approval eligibility inputs (`requiresCommandApproval`, `isCommandAutoApprovable`, `getAiAutoApprovalEligibility`, `tokenizeShellWords`, `extractCommandBaseName`), blocked-site helpers, protected-resource and forbidden-effect checks, and new taint + pure decision helpers (`sourceTaintsRun`, `runEventsTaintRun`, `isUntrustedRead`, `isLocalOnlyRunCommand`, `isTaintDenied`, `evaluateToolCallPolicy`). `src/shared/blocked-sites.ts`, `src/shared/unverifiable-tool-policy.ts` and the five renderer modules (`command-policy.ts`, `user-exec-whitelist.ts`, `user-exec-ai-policy.ts`, `user-exec-command-utils.ts`) are now re-export shims; `requiresCommandApproval` moved off `safety-lists.ts`. Renderer `tool-admission.ts` now runs the same `evaluateToolCallPolicy` decision instead of inline checks, with identical outcomes and reason strings.
- `c9083ab0`: `src/main/tool-policy.ts` adds main-side action classification for the 7f tool boundary (file tools and `run_command`) and `evaluateMainHostToolPolicy` over the shared decision, taking the main effective safety lists. No caller yet; it exists for pass 2's main-side evaluation.
- `778039c7`: `src/shared/tool-policy-parity.test.ts` (22 tests) feeds one table of commands and paths through both consumers — renderer `createToolAdmission` (ledger-backed, with tainted/unattended/judge contexts) and main `evaluateMainHostToolPolicy`, plus `assertToolPathAllowed` for the paths — and compares outcome and reason.
- Verified: baseline before changes was `command-policy.test.ts` 21/21, `run-command.test.ts` 64/64, `tool-admission.test.ts` 24/24; after the change `command-policy`, `user-exec-whitelist` (223), `user-exec-ai-policy` (26), `unverifiable-tool-policy` (1), `safety-list-settings` (1), `run-command` and `tool-admission` all pass, and the parity table passes 22/22. `tsc --noEmit` reports no errors in touched files (182 unrelated diagnostics remain). Full suite run twice: 34 failed test files against the 34-failed baseline, no new failure file (one run additionally showed the known-flaky `session-attachment-rag/db.test.ts` EPERM temp cleanup). Renderer behavior change was checked by the existing suites only; no Electron or dev smoke run.
- Not verified / not done: no real main-host consumer yet, so main policy parity rests on the parity test and `tsc`; command explanation stays out; nothing in passes 2-5.
- Next: pass 2 (persisted approval requests in the service) per the scoping doc.
