# PTC security isolation and memory-limit limitations

Programmatic Tool Calling (PTC) runs model-authored JavaScript in a dedicated
worker OS process (`assets/ptc/ptc-worker.mjs`, spawned with
`ELECTRON_RUN_AS_NODE=1`). This document records what the isolation does and
does not guarantee, so reviewers and future maintainers do not over-trust it.

## What is enforced today

- **No host capabilities in the guest.** The `node:vm` context is created with
  an empty global and no `require`, `process`, `fs`, `fetch`, `WebSocket`,
  `Worker` or module access. `codeGeneration` is disabled for strings and wasm,
  so `eval`, `Function` and `.constructor`-based factory tricks cannot compile
  host-realm code. Tool functions are defined inside the guest realm, so their
  constructor chain cannot reach host globals.
- **Bridge by value only.** Tool call payloads cross the boundary as JSON
  strings; no host object or guest object is ever handed to the other side.
- **Hard deadlines.** The supervisor SIGKILLs the worker when the active
  deadline (default 120 s, reset by worker activity) or the absolute wall clock
  (30 min) expires. A synchronous infinite loop dies at the deadline.
- **Memory cap.** The worker starts with `--max-old-space-size=256`; exceeding
  it ends the process and the supervisor reports an error outcome.
- **Cancellation.** `cancel` SIGKILLs the worker immediately; app quit kills
  all workers; a worker whose stdin closes self-exits.
- **Permissions.** Every tool call inside a program is routed through the
  standalone tools' own `execute()` implementations, so path rules, sandbox
  routing, whitelists, AI auto-approval and user approval apply unchanged.

## Known limitations

1. **No OS-level sandbox.** The worker runs as a normal child process of the
   app user. The isolation is V8-realm isolation plus the absence of injected
   host globals. It is not a security boundary against a determined attacker:
   a V8 engine vulnerability (JIT type confusion, etc.) would escape directly
   to the user session. There is no seccomp/AppContainer/SRT confinement, no
   network namespace, and no filesystem jail for the worker process itself.
2. **The memory cap is V8-only.** `--max-old-space-size` bounds the JS heap.
   It does not bound off-heap memory: large `ArrayBuffer`s, external strings,
   or buffered stdout can grow the process beyond 256 MB without tripping the
   cap. There is no total-RSS limit and no cgroup/jobs-object accounting.
3. **Buffered output can grow unbounded inside the worker.** Console output is
   accumulated in an array until the outcome is emitted; a program that logs
   gigabytes will allocate heavily even though the delivered console text is
   bounded to 20,000 characters. The deadline eventually kills it, but peak
   memory is not enforced between activity resets.
4. **Cancellation is not preemption at the instruction level.** SIGKILL stops
   the process at the OS level, which is immediate, but a program stuck in a
   long synchronous loop holds the worker's single thread until the deadline
   fires. There is no per-instruction interrupt.
5. **The bridge trust assumption.** The renderer answers bridge requests and is
   trusted to route them through the real tool implementations. A compromised
   renderer could answer a bridge call with arbitrary data; that is the same
   trust the existing tool-call path already carries, but PTC widens the window
   because one renderer compromise can feed many fabricated results into one
   program.
6. **Approval suspension keeps the process alive.** A program parked at an
   approval boundary holds its worker process (and its memory) for up to the
   approval-wait window (10 min) before the watchdog kills it. This is
   intentional (resume without replay) but means paused executions are not free.
   Bridge calls are serialized per execution on the main-host path: one call is
   dispatched at a time, the rest queue in arrival order, and at most one
   approval request parks per execution.
7. **No CPU accounting.** There is no CPU-time limit; a program can saturate
   one core until the deadline. Multiple concurrent executions each get their
   own process, so N executions can use N cores.
8. **Windows-specific process semantics.** SIGKILL maps to TerminateProcess on
   Windows; job-object cleanup of grandchildren is not configured, so a worker
   that itself spawns children (it cannot today, because it has no child-process
   APIs) would not be fully reaped by killing the worker alone.

## Recommended hardening if PTC becomes a broader attack surface

- Run the worker under a platform sandbox (SRT on macOS already confines the
  legacy code path; Windows job objects or AppContainer; Linux seccomp/bwrap).
- Add a total-RSS watchdog that samples the worker and kills it past a ceiling.
- Stream console output to the log file instead of accumulating it in memory.
- Sign or hash-verify the worker script before spawning it.