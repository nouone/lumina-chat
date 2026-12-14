# Phase 1 progress

## Slice 2 — Shared tool admission

- Shipped behind `VITE_RUN_HISTORY=1`: a shared local tool dispatcher, input/output checks, execution classes, fail-closed unclassified tools, approval enforcement, taint propagation, protected filesystem and command-path checks, and admission outcomes in run history and tool rows.
- The agent browser checks the blocked-site list and origin scope at the shared request boundary, keys runs by tab, limits temporary origins to a single action, blocks unattributed traffic, records blocked origins, and destroys scoped documents at run end. User-supplied one-time origins are captured by the approval UI and do not become model input fields.
- Verified 493 targeted tests across 19 files and a real isolated Electron smoke test: a tainted script attempted a POST to an unapproved local origin, the destination received zero requests, the ledger recorded the origin denial, and the run-owned tab closed. The managed filesystem and PTC profile reads and the explicit shell profile reference were refused before execution.
- Deferred to Execution isolation: stronger guarantees for opaque scripts and shell commands, same-origin data transfers, and speculative DNS paths outside Electron's request hook. Tools without reviewed semantics or a local executable remain unavailable under the flag. Unsupported external actions stop before dispatch.
