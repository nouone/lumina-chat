# Phase 1 progress
## Item 0 — Automatic Judge review and run history cleanup

- Automatic Judge review skips brief social exchanges when the prompt and reply contain only matching conversational text, with no tools, attachments, or links. Other automatic reviews omit the workspace toolset when the reply made no tool calls, preserving the fail-closed unverified verdict for unevidenced approval.
- The Judge runtime and settings recognize reasoning capability from the model registry. Run History now shows live chat names, status badges, elapsed time, usage and a chat link. The ledger and send flow stop capturing chat names on new runs.
- Verified with VITE_RUN_HISTORY=1: 64 tests across auto-review, Judge session, Judge settings, Run History and RunLedger.

## Item 1 — Shared blocked-site policy (decision pending)

- Inspected the browser request hook, renderer admission, remote page parsers, search providers, MCP wrapping, PTC bridge, and sandbox network configuration. No implementation files are touched. MCP executors without a reviewed action policy are already denied, and the PTC worker has no direct network API, but its host bridge can invoke shell commands.
- The Windows shell and code executors can initiate network requests without exposing their effective destinations to admission. The existing design allows approved opaque interactive execution and defers stronger isolation. Enforcing the block list for every network-capable tool requires disabling these executors wherever outbound traffic cannot be mediated or expanding scope to add enforcement for their outbound traffic.
- Next step after the decision: move the host matcher into shared policy, pass the main-process policy to admission, and add pre-dispatch and redirect enforcement for mediated network paths. Keep hosted page fetches unavailable wherever redirect enforcement cannot be established and test each named path before closing the item.

## Slice 2 — Shared tool admission

- Shipped behind `VITE_RUN_HISTORY=1`: a shared local tool dispatcher, input/output checks, execution classes, fail-closed unclassified tools, approval enforcement, taint propagation, protected filesystem and command-path checks, and admission outcomes in run history and tool rows.
- The agent browser checks the blocked-site list and origin scope at the shared request boundary, keys runs by tab, limits temporary origins to a single action, blocks unattributed traffic, records blocked origins, and destroys scoped documents at run end. User-supplied one-time origins are captured by the approval UI and do not become model input fields.
- Verified 493 targeted tests across 19 files and a real isolated Electron smoke test: a tainted script attempted a POST to an unapproved local origin, the destination received zero requests, the ledger recorded the origin denial, and the run-owned tab closed. The managed filesystem and PTC profile reads and the explicit shell profile reference were refused before execution.
- Deferred to Execution isolation: stronger guarantees for opaque scripts and shell commands, same-origin data transfers, and speculative DNS paths outside Electron's request hook. Tools without reviewed semantics or a local executable remain unavailable under the flag. Unsupported external actions stop before dispatch.
