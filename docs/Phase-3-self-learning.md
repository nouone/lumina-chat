# Phase 3 — Self-learning scheduled tasks (design)

A per-task toggle (`learning`). Off: tasks behave exactly as in Phase 2. On:

- **Fresh start every run.** Each run gets its own chat (`<task> · <date>`, filed under the
  "Scheduled tasks" project). The model sees only the task prompt, the task's notes, and a short
  handoff (the previous run's result, trimmed to 1,500 chars). No growing history.
- **Notes are the playbook.** Up to 10 short instructions (what worked, what to skip), stored on
  the task in `scheduled-tasks.json`, shown in Settings, clearable with "Forget what it learned".
- **Reflect only when there is something to learn:** the run failed, a tool errored, one of the
  first 3 runs, or the run took much more work than the last one (> 1.5× steps + 2).
- **One change at a time.** The Executor (the chat's model) proposes add / replace / remove / none.
  Notes about approvals, permissions, sandbox, budgets or settings are refused outright.
- **The Judge decides twice** (the configured Judge model, else the chat's model):
  1. accept or reject the proposed change (specific, supported by the run, not already covered);
  2. after the next run, keep the note only if the result was as good or better with the same or
     less effort; otherwise it is dropped.
- **Log.** The last 20 decisions ("trying", "kept … (−18 steps)", "dropped", "judge rejected").

Code: `src/main/scheduled-task-learning.ts` (logic, tested), `scheduled-tasks.ts` (fresh chat +
prompt, run-end hook), `scheduled-tasks-host.ts` (model calls via the auxiliary path, Judge
selection), Settings switch and notes in `ScheduledTasksSettings.tsx`, `learning` on the
`scheduled_tasks` tool.

Deferred: turning a stable playbook into one `run_program` script; learning outside scheduled tasks.
