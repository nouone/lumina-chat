# Phase 2 — Scheduled Assistants (design)

Hermes-style scheduled runs on top of the Phase 1 main-host harness. KISS: one JSON file, one timer, the
existing send path, the existing approvals and notifications.

## What a scheduled task is

| Field | Meaning |
| --- | --- |
| `name`, `prompt` | What to do. The prompt is sent as a user message, so it must stand on its own. |
| `schedule` | `once` (a time), `every` (N minutes, at least 5), or `daily` (HH:MM local, optional weekdays). |
| `copilotId` (optional) | The Assistant to use: its prompt, name and id, like "Use this Assistant". |
| `provider`/`modelId` (optional) | The chat model; default model when unset. |
| `chatId` | The task's own chat, created on the first run and reused, so every run lands in one place. A deleted chat is recreated. |
| `enabled`, `nextRunAt`, `lastRunAt`, `lastOutcome` | Scheduler state. |

Stored in `%APPDATA%\Lumina Chat\scheduled-tasks.json`.

## Decisions (reconciled with `phase1-reliability-design.md`)

- **Lifecycle.** The scheduler lives in Electron main and runs while Lumina runs (window, tray or hidden). It does not
  survive Quit. A "start at login" option covers reboots.
- **Missed runs.** At launch, a task that was due while Lumina was closed runs once (`caught-up`) and then
  continues on schedule; intermediate occurrences are skipped, not replayed. Occurrence outcome (`ran`, `caught-up`,
  `skipped-busy`, `failed`) is kept apart from run status.
- **Approvals.** Scheduled runs use the normal approval policy (not the design doc's unattended refusal): a tool that
  needs approval pauses the run and the request reaches the phone by push. The existing 4-hour approval expiry is
  the backstop.
- **Limits.** 30 minutes of running time per run (time waiting for an approval does not count); then the run is
  stopped. The existing per-run step cap stays. Token/spend caps are deferred (no main-host budget ledger yet).
- **One at a time.** If the task's previous run is still going or waiting, the occurrence is `skipped-busy`.
- **Notifications.** Finished/failed/paused/approval notices already go to desktop and phone.
- **No desktop hijack.** A scheduled run never switches the desktop's open chat.

## Managing tasks

- **From a chat:** a `scheduled_tasks` tool (list, create, update, delete, run now). Create and update need approval
  unless the chat is on Full access, since a scheduled prompt runs later without you watching.
- **From Settings:** an "Scheduled tasks" list to pause/resume, run now and delete.

## Deferred

Cron expressions, task chaining, script-only tasks, delivery to other apps, per-task budgets, an Activity view with
upcoming occurrences.
