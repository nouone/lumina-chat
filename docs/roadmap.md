# Lumina Chat — Product Roadmap

Lumina Chat (formerly Wao, a Chatbox fork now diverged significantly from upstream) is the user's own local-agent chat app: desktop, phone remote access, voice mode, work mode, MCP/PTC tool execution, and local image generation. The roadmap is four phases. Only Phase 1 is scoped and underway; Phases 2-4 are a named direction, not yet designed.

Baseline tag: `pre-phase1`.

## Phase 1 — Reliability (in progress)

Tool validation, checkpoints, crash recovery, execution budgets, and — as the largest single piece — moving chat/tool ownership from the renderer process to a main-host run service so state survives a crash and is visible to every client (desktop, HTTP, phone), not just whichever renderer window happens to be open.

Detail lives in `docs/phase1-reliability-design.md` (the design/gap-analysis) and `docs/phase1-progress.md` (slice-by-slice history, kept current). Each Slice 7 sub-slice has its own scoping doc (`docs/Slice-7a-scoping.md` through `7j`).

Shipped:

| Slice | What it is |
| --- | --- |
| 2 | Shared tool admission — classified dispatch, taint propagation, protected-path/command checks, browser origin scoping |
| 3 | Run budgets — reserved tool calls/tokens/spend/time before dispatch, reconciled after, Run History cancellation and extension |
| 4 | Checkpoint/rewind — before-image journal for staged file writes, whole-run rewind |
| 5 / 5c | Restart recovery — durable per-tool-call outcome tracking, "Outcome unknown" review, interrupted-run banner, quit guard, tray |
| 6 | Provider concurrency scheduler — per-provider declared limits (no GPU/device detection), priority tiers, queue UI |
| 7a | Run-owned basic chat (main-host send/admission/writes behind `LUMINA_MAIN_BASIC_CHAT`) |
| 7b | Durable storage and settings ownership |
| 7c | Provider dependencies and prompt preparation (host-safe model transport, attachments/RAG/memory/workspace) |
| 7d | Main-host compaction |
| 7e | Durable queue and mid-stream steering (replaces the renderer's localStorage queue), including one-time migration and crash rehearsal |
| 7f (passes 1-2 of 5) | Work-mode tools and approval UI, main-host side: shared policy module, persisted approval requests with expiry/binding revalidation |
| 7f (passes 3-5) | Main-host work-mode tool execution (real dispatcher behind the persisted approvals), desktop IPC + approval UI, isolated Electron rehearsal |
| 7g (complete; OAuth challenge deferred) | PTC `run_program` bridge on the main-host service (serialized bridge calls, nested persisted approval binding, cancel-on-deny/expiry, no replay after restart, progress events) and MCP stdio/HTTP servers with main-only secrets and per-call persisted approval. Interactive OAuth is left as `authorization-required`; the persisted client authorization challenge (pass 6) is deferred to a follow-up. |
| 7h (complete) | Judge orchestration and review lifecycle on the main-host service: host-safe Judge core, durable review records, main-host read-only Judge toolset over the PTC bridge, read-only Judge `run_command` local-only tier enforced in main, main-side `read_file` boundary (realpath + junction walk), service-owned auto-review admission, verdict projection, desktop IPC/UI cutover. |
| 7j (complete; 7i remains) | Desktop/HTTP/phone client-boundary integration: main-side run gateway shared by IPC and HTTP with transport-derived client ids (identity-only answer payloads), answer settles then resumes asynchronously, durable session list/read with pending approvals, `local-chat-api/desktop.ts` dispatch cutover (main-served actions need no renderer) and window-all-closed keep-alive for durable pending work, HTTP approval read/answer routes plus service cancel/steer, bounded replayable event hub with WebSocket `sinceSeq` replay/resync, phone approval cards, main approval notification, flag-on send/steer/stop parity (voice/image payloads carried by the command and its durable queue) and the Slice 7 acceptance Electron rehearsal. 7i (browser tools) remains out of scope. |

In progress / next, in order:

- **7g OAuth follow-up (deferred)**: persisted client authorization challenge (pass 6 of `docs/Slice-7g-scoping.md`): main-owned callback/token exchange with no renderer window.
- **7i**: built-in browser / page DOM onto the service (flagged as the riskiest, most Electron-specific slice — last of the capability moves).
- **7j production activation review**: the acceptance rehearsal passed; activation of the main-host path beyond the flag remains a separate decision.

Known backlog items parked deliberately rather than built now (tracked in `docs/phase1-progress.md`): RunLedger → SQLite migration (needed before session delete can clean up run history), an allowed-commands settings UI, and finishing the Chatbox→Lumina naming cleanup (~940 files, done in three ordered passes: user-visible strings first, then agent-visible text, internal package/provider names last if ever).

## Phase 2 — Autonomy (in progress)

Scheduled Assistants, notifications, mobile approvals, ambient monitoring. Design: `docs/Phase-2-scheduled-assistants.md`.

Shipped: desktop and phone (Web Push over Tailscale HTTPS) notifications for approvals and finished/failed/paused runs; phone approvals (from 7j); scheduled tasks (scheduler in main, `scheduled_tasks` chat tool, Settings → Agent list). Not yet: ambient monitoring, Activity view.

## Phase 3 — Intelligence (not yet scoped)

Self-improving skills, Judge-driven learning, model routing.

## Phase 4 — Multi-agent (not yet scoped)

Subagents, parallel execution, ACP.

---

*Phases 2-4 are one-line directions only; they get their own design docs once Phase 1's main-host cutover (Slice 7) and its production activation review are done. This file is the single top-level pointer — update its Phase 1 table as slices land, keep the detail in `phase1-progress.md` and the per-slice scoping docs.*
