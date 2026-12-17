# Slice 7k — Step 0 Scoping

Scope: renderer-path tools absent from main-host Work Mode. No implementation.

Method: `rg -l "<tool>" src/renderer/packages/tools src/renderer/packages/model-calls/toolsets` per tool; targeted follow-up `rg -n` for definition sites, renderer dependencies, and `src/main` counterparts. Paths below are repo-relative.

Status key: **V** = seen in `rg` output; **N/F** = not found in the searched paths; **INF** = inferred from filename/keyword match only, not confirmed.

| Tool | (a) Renderer implementation | (b) Renderer-only dependency | (c) Main-side equivalent |
|---|---|---|---|
| save_memory | `src/renderer/packages/model-calls/toolsets/agent-memory.ts` (V; delegates to `@chatbox/core/application/memory` `createMemoryTools`) | Renderer store `@/stores/agentPersonaStore` (`addMemoryForScope`) | None as implementation; name only in `src/main/tool-policy.ts` write-tool set (V) |
| forget_memory | N/F — appears only in `src/renderer/packages/model-calls/tool-admission.ts` (`EXTERNAL_TOOLS`) and persona prompt text | Unknown | None |
| delete_memory | `toolsets/agent-memory.ts` (V via `deleteMemoryForScope`, same builder as save_memory) | Renderer store `agentPersonaStore` | None |
| load_skill | `src/renderer/stores/session/tools-builder.ts` `buildLoadSkillTool` (V) — outside both searched dirs | Renderer session store skills cache / agent-mode lock | Partial: `src/main/skills/skill-files.ts` (INF) |
| install_skill | `tools-builder.ts` `buildInstallSkillTool` (V) | Renderer session store + approval flow | Partial: `src/main/skills/skill-files.ts` (INF) |
| list_session_attachments | `toolsets/session-attachment-rag.ts` (V) | Renderer `settingsStore` / `settingActions` (V) | None verified |
| query_session_attachment | `toolsets/session-attachment-rag.ts` (V) | Renderer `settingsStore` / `settingActions` (V) | None verified |
| read_session_attachment_parents | `toolsets/session-attachment-rag.ts` (V) | Renderer store-held attachment/message state | None verified |
| search_uploaded_files | N/F — name only in `tool-admission.ts` and `src/main/tool-policy.ts` (V) | Unknown | Name in main policy only |
| read_uploaded_file | N/F — name only in `tool-admission.ts` and `src/main/tool-policy.ts` (V) | Unknown | Name in main policy only |
| knowledge_base (`query_knowledge_base`) | N/F beyond label `src/renderer/packages/tools/index.ts` and `toolsets/knowledge-base.test.ts` (V) | Unknown | Likely `src/main/knowledge-base/ipc-handlers.ts`, `db.ts` (INF) |
| view_image | `toolsets/view-image.ts` (V) | `platform.getStoreBlob` (V), `Blob`/`File` + `fetch` SVG path (V) | None verified |
| create_download | `toolsets/code-execution.ts:453` definition (V); also referenced in `toolsets/filesystem.ts` | Renderer sandbox provider IPC (`copyBlobIn` / `seedBlobsIn`, V) | Likely `src/main/sandbox/persist-artifact.ts` (INF) |
| code_execution | `toolsets/code-execution.ts` (V) | Renderer sandbox provider + attachment blob seeding (V) | Likely `src/main/sandbox/manager.ts` (INF) |
| chatbox_cli | `toolsets/chatbox-cli.ts:9` definition (V); label override in `toolsets/image-generation.ts` | Renderer approval card / image-generation toolset | None verified |

## Pass 1 result — memory tools: BLOCKED (renderer-only store)

Persistence chain verified end to end:

- `src/renderer/stores/agentPersonaStore.ts:149-150` re-exports `addMemoryForScope` / `deleteMemoryForScope` from `rendererMemoryService` (`src/renderer/stores/memoryRuntime.ts:130-148`), a `@chatbox/core/application/memory` `MemoryService` whose storage port is `@/storage` (`StoreStorage` → `BaseStorage` → `platform.setStoreValue/getStoreValue`).
- Desktop `setStoreValue` (`src/renderer/platform/desktop_platform.ts:226-244`) routes everything except `configs`/`configVersion` (`needStoreValueInFile`, line 222) to `localforage.createInstance({ name: 'chatboxstore' })` (line 49) — IndexedDB in the renderer (`getStorageType() === 'INDEXEDDB'`, line 77).
- Consequence: `agent-memories` and `copilot-memories` exist only in renderer IndexedDB. Main's `basicChatMemoryStorage()` (`src/main/basic-chat-run-ipc.ts:71-78`) reads/writes the electron-store `config.json` (`store-node.ts`), a different store, so a main-side `MemoryService` would not see renderer memories. No main-side localforage/IndexedDB access exists.
- Therefore save_memory / delete_memory are **not ported** in this slice (no renderer bridge, per work rules). The existing main prompt-preparation memory reads inherit the same store mismatch (outside this slice's scope).

`forget_memory` is **dead**: `rg -n forget_memory src packages` hits only `src/renderer/packages/model-calls/tool-admission.ts:29` (`EXTERNAL_TOOLS`). No definition, no builder, no executor, and no persona-prompt occurrence (the scoping table's "persona prompt text" claim did not reproduce).

## Pass 2 result — skill tools: DONE (both ported)

Shared definitions (previously unused by both hosts) are now the single source of truth:

- `src/shared/skills/skill-tools.ts` — `LOAD_SKILL_TOOL_DESCRIPTION`/`loadSkillInputSchema`, `INSTALL_SKILL_TOOL_DESCRIPTION`/`installSkillInputSchema`, `formatInstallSkillOutput`. The renderer builders in `src/renderer/stores/session/tools-builder.ts` now import these instead of their own inline copies, and the duplicate local `formatInstallSkillOutput` was deleted.
- `src/shared/sandbox/phantom-home-path.ts` — the pure prefix rules of `remapPhantomHomePath`, with `linuxHost`/`realHomeDirectory` as inputs. The renderer `sandbox-paths.ts` keeps its `navigator`-based host detection and provider lookup and delegates; the main executor calls the shared function with `process.platform === 'linux'`. `sandbox-paths.test.ts` (15 cases) still passes unchanged.

Main-host port:

- `src/shared/main-host-tools.ts` — `load_skill` and `install_skill` added to `MAIN_HOST_TOOL_NAMES` and `mainHostToolDefinitions`, plus `MAIN_HOST_SKILL_TOOLS` (offer gate) and `MAIN_HOST_SKILL_READ_TOOLS` (taint set, mirrors the renderer's READ_TOOLS entry for `load_skill`).
- `src/main/skills/skill-catalog.ts` (new) — skill discovery/loading extracted from `src/main/skills/ipc-handlers.ts` so the IPC handlers and the executor share one catalog and one name→path cache; `notifySkillsChanged()` moved here too. `ipc-handlers.ts` now imports it (no behavior change to the IPC surface).
- `src/main/main-host-tool-executor.ts` — `MainHostSkillsOptions` seam (`enabledSkillNames`, `load`, `install`, `onInstalled`) and `executeSkillTool`. `load_skill` returns `{ instructions, skillRoot, files }` exactly as the renderer does, with the same not-enabled / not-found error strings. `install_skill` requires an initialized session sandbox (same requirement as the renderer's codeExecution gate), remaps phantom-home paths, then reports the identical success message.
- `src/main/basic-chat-run-ipc.ts` — `mainHostSkills()` wires the seam to `loadSkillByName`/`installSkillFromSandbox` and performs the renderer's auto-enable step by committing `skills.enabledSkillNames` through `desktopSettings`; the existing `desktop-settings:changed` push reloads the renderer mirror (`src/renderer/app/renderer-application.ts:120-125`), so no renderer bridge was built.
- Gate: offered in `mainHostToolsFor` only when `approvals.skills` is wired, the main-side equivalent of the renderer's skills-feature gate; `install_skill` also needs `codeExecution` there, which on main is the session sandbox checked inside the executor.
- Policy: `src/main/tool-policy.ts` classifies `load_skill` as `read` and `install_skill` as `irreversible-external`, matching `src/renderer/packages/model-calls/tool-admission.ts`. Because the shared rule denies every external action without a verified destination, `install_skill` is denied on both hosts — six parity cases added to `src/shared/tool-policy-parity.test.ts` (78 tests green), including the taint and judge cases for `load_skill`.
- Taint: a successful `load_skill` taints the run through `MAIN_HOST_SKILL_READ_TOOLS` in both the direct and approval-resumed paths.

Tests (`src/main/basic-chat-run-service.test.ts`, 69 green): offered when the seam is wired / hidden when it is not; `load_skill` executes once and sets `basicChatRun.tainted`; `install_skill` is denied without executing and without an approval row.

Note on model-output formatting: main-host tool results are handed to the model as JSON (`toolResultOutput`), as for every other main-host tool; only the result *shape* needs parity, and it matches.

## Pass 3 result — attachment RAG tools: DONE (all three ported)

Feasibility first: the RAG database, vector store, embedding/rerank providers and the query SQL already live in main (`src/main/session-attachment-rag/db.ts`, `model-providers.ts`, `ipc-handlers.ts`), so no renderer bridge was needed and the port was unblocked.

Shared definitions:

- `src/shared/session-attachment-rag/attachment-rag-tools.ts` — the three descriptions/schemas, `buildSessionAttachmentQueryPlan` (the renderer's exact recall/final/rerank plan), and `sessionRetrievalAttachmentIds` (the renderer's gate predicate over `files`/`compactedFiles`).
- `src/renderer/packages/model-calls/toolsets/session-attachment-rag.ts` and `src/renderer/stores/session/tools-builder.ts` now import these instead of their own inline copies (executors unchanged; `session-attachment-rag.test.ts` 5 green, `tools-builder.test.ts` 82 green).

Main-side single implementation:

- `src/main/session-attachment-rag/queries.ts` (new) — `listSessionAttachmentViews`, `querySessionAttachments`, `readSessionAttachmentParentBlocks` (+ `toRendererSessionAttachment`, `toTimestamp`) moved verbatim out of `ipc-handlers.ts`; the three IPC handlers now delegate with no behavior change, so the renderer channel and the work-mode executor cannot drift.
- `src/main/main-host-tool-executor.ts` — `MainHostAttachmentRagOptions` seam (`attachmentIds`, `getAttachments`, `query`, `readParents`, optional `rerankModel`) plus `executeAttachmentRagTool`. Per call it re-resolves the session's attachment ids, scopes the query/read to them (never model-supplied), and builds the shared plan. Empty ids returns the `No large uploaded attachments...` error rather than an unscoped query.
- `src/main/basic-chat-run-ipc.ts` — `mainHostAttachmentRag(storage)` wires the seam to the query module (lazy import; `db.ts` resolves sqlite paths at module load) and to `getDefaultRerankModelString` for the plan.
- Gate: `mainHostToolsFor` is now async (takes `sessionId`) and offers all three only when `approvals.attachmentRag` is wired **and** the durable messages reference at least one retrieval-mode attachment — the same condition the renderer derives from its message list. Both call sites (`generate`, `resumeAfterApproval`) await it; work-mode behavior is otherwise unchanged.
- Policy: `src/main/tool-policy.ts` classifies all three as `read`, matching `src/renderer/packages/model-calls/tool-admission.ts` `READ_TOOLS`. Five parity cases added (`src/shared/tool-policy-parity.test.ts`, 83 green), including after-taint and judge variants for the read-side tools.
- Taint: a successful call taints the run via `MAIN_HOST_ATTACHMENT_RAG_READ_TOOLS` in both the direct and approval-resumed paths (all three are reads on both hosts).

Deviation from parity (documented, not silent): the renderer falls back to the chatbox-ai remote `session_attachment_rerank` capability when no default rerank model is configured. That fallback is a renderer HTTP call (`packages/remote.ts`), so the main-host path uses only the configured default rerank model and otherwise queries without rerank. Embedding provider, recall/final limits and result shape are identical.

Tests: `src/main/basic-chat-run-service.test.ts` 73 green — offered when the seam is wired and ids are present / hidden when the seam is absent / hidden when the session references none; a `query_session_attachment` call executes once, needs no approval and sets `basicChatRun.tainted`. `src/main/main-host-tool-executor.test.ts` 8 green — the three calls reach the seam with the session ids and the shared plan; empty ids produce the error result. `basic-chat-approval.test.ts` 44 green, `tsc --noEmit` 0 errors.

**Dead names confirmed:** `search_uploaded_files` and `read_uploaded_file` exist only as strings in `src/renderer/packages/model-calls/tool-admission.ts:23` (`READ_TOOLS`) and `src/main/tool-policy.ts` (`MAIN_HOST_READ_TOOLS`). No description, schema, builder or executor anywhere in `src`/`packages` (the live file-reading tools are `read_file` and the `@shared/uploaded-file-tools.ts` `readFileSchema`). Nothing to port; they remain harmless policy allow-list entries.

## Pass 4 result — knowledge_base BLOCKED, view_image BLOCKED, create_download DONE

**Tool name correction (open item 1 resolved):** the knowledge-base tool's real name is `knowledge_base`, defined in `src/renderer/packages/model-calls/toolsets/knowledge-base.ts` (name/constants in `src/shared/tools/knowledge-base.ts`). `query_knowledge_base` is only a display label (`src/renderer/packages/tools/index.ts:66`, `ToolCallPartUI.tsx:246`, `shared/work-activity.ts:40`) — never a tool name, so there was nothing to search for under that string.

### knowledge_base: BLOCKED (session binding is renderer-local storage)

The data plane is already main-owned (`src/main/knowledge-base/file-loaders.ts` `searchKnowledgeBase`/`readChunks`, `db.ts`, and the same functions the `kb:*` IPC handlers call), so the executor was portable. The **gate** is not:

- The renderer offers the tool only for the knowledge base attached to the session: `src/renderer/adapters/CurrentGenerationService.ts:227` reads `uiStore.getState().sessionKnowledgeBaseMap[session.id]`, and the same map feeds `tools-builder.ts:358-366` (`knowledgeBase && model.isSupportToolUse('knowledge-base')`).
- That map lives in the persisted renderer ui-store: `src/renderer/stores/uiStore.ts:112` (state), `:375-392` (add/remove), `:523` (`partialize` includes `sessionKnowledgeBaseMap`), `:531` (`storage: safeStorage`), and `src/renderer/stores/safeStorage.ts:14-49` is `window.localStorage`. It is never mirrored to main: `rg -n "sessionKnowledgeBase|knowledgeBase" -i src/main src/preload` finds only sqlite/kb-service code, no store, no IPC; and `rg -n "knowledgeBase" src/shared/types.ts src/shared/basic-chat-runs.ts` shows no `SessionSettings` field, so durable session settings do not carry it either.
- The tool description is also per-KB (`describeTool` lists the base's ready file names), so the binding is needed at definition time, not just at execution time.
- Secondary gap (verified, not the deciding one): the main-host provider view is `Pick<ModelInterface, 'chatStream' | 'paint'> & { isSupportVision?: () => boolean }` (`src/main/basic-chat-run-service.ts:501`), so `isSupportToolUse('knowledge-base')` is unavailable on main.
- Consequence: porting needs a renderer→main bridge for the per-session knowledge-base binding, which the work rules forbid. Not ported.

### view_image: BLOCKED (no main-side pixel path)

Three independent blockers, all verified:

1. **Delivery.** The renderer's result is `{file_path, image_storage_key, media_type}` and the *pixels* reach the model either inside the tool result (`toModelOutput` → `buildViewImageToolResultContent`, only when `supportsToolResultImages(apiStyle)`) or as a follow-up user message (`injectImagesIntoStepMessages`, wired into `prepareStep`). Main-host results go to the model as JSON only — `toolResultOutput` (`src/main/basic-chat-run-service.ts:471-483`) yields `{type:'json'}` and `mainHostStepMessages` has no image-part or injected-user-message path — so a naive port would hand the model a storage key and no image. `apiStyle` (the media-capability input, `src/shared/tools/view-image.ts:81-88`) is not on main's provider view either.
2. **Normalization.** The renderer downscales with `getImageBase64AndResize` / `svgToPngBase64` (`src/renderer/packages/pic_utils.ts`, canvas + `fetch`/`File`/`Blob` — DOM only) and always stores `image/webp` under `MODEL_IMAGE_MAX_DIMENSION`/`VIEW_IMAGE_MAX_NORMALIZED_LENGTH`. Main has no canvas; `nativeImage` (used in `src/main/esrgan-upscaler.ts:118,196` and `built-in-browser/controller.ts:258`) encodes only PNG/JPEG and does not rasterize SVG, and `sharp` appears in `package.json` only under `pnpm.onlyBuiltDependencies` (line 373), not as a declared dependency — so it cannot be imported from main. Media type and size parity are therefore unattainable on main.
3. **Batch/replay bounds.** `createViewImageBatchBudget` (max 8 per step) and `boundToolResultImages` / `injectImagesIntoStepMessages` (`src/shared/tools/view-image-batch.ts`, `view-image-replay.ts`) run through the renderer's per-step `prepareStep`; the main loop has no equivalent hook.

Byte reading itself is not the blocker: `fs:read-image` (`src/main/main.ts:1336`) and `sandbox:read-file-bytes` (`src/main/sandbox/ipc-handlers.ts:345`) are main-side, and the blob store is main-owned (`setStoreBlob`/`getStoreBlob` → `desktopBlobStore`, `src/main/store-node.ts:318-330`), so a future port would need items 1–3 designed, not bridged.

### create_download: DONE

- Shared definition: `src/shared/tools/create-download.ts` — `CREATE_DOWNLOAD_TOOL_NAME`, `CREATE_DOWNLOAD_TOOL_DESCRIPTION`, `createDownloadInputSchema`. `src/renderer/packages/model-calls/toolsets/code-execution.ts` now imports them instead of its inline copies (description/schema text unchanged; `code-execution.test.ts` still green).
- `src/shared/main-host-tools.ts` — `create_download` added to `MAIN_HOST_TOOL_NAMES` and `mainHostToolDefinitions`; `MAIN_HOST_DOWNLOAD_TOOLS` is the offer-gate set (a write, so it is deliberately absent from every read/taint set).
- `src/main/main-host-tool-executor.ts` — `MainHostSandboxCodeOptions` seam (`persist?`) plus `executeCreateDownloadTool`: rejects `/__chatbox__/files/` virtual paths with the renderer's exact message, remaps phantom-home paths (`/home/user/x` → `x`, `linuxHost` from `process.platform`) so the copy is always scoped into the sandbox, requires an initialized session sandbox like the renderer, then persists and returns `{downloadable, file_path, display_name, provider_type:'local'}` — the same shape the download card reads. Default `persist` is `persistSandboxArtifact` (`src/main/sandbox/persist-artifact.ts`), the very function behind the renderer provider's `persistArtifact` IPC (`src/main/sandbox/ipc-handlers.ts:302`), so both hosts write the same artifact store. Desktop main is always the local sandbox, so the renderer's cloud branch (resolve via `provider.exec`, then persist) has no main-side counterpart to port.
- `src/main/basic-chat-run-ipc.ts` — `mainHostSandboxCode()` wires the seam (default artifact store) into both `mainHostToolsFor`/`executeTool`.
- Gate: offered only when `approvals.sandboxCode` is wired — the main-side equivalent of the renderer's code-execution gate (`canExecuteCode && sandboxProvider`, `CurrentGenerationService.ts:206-233`), on top of the existing work-mode requirement.
- Policy: unchanged. `src/main/tool-policy.ts` already classifies `create_download` as `reversible-write`, matching `tool-admission.ts` `WRITE_TOOLS`; the shared rule was untouched, so `tool-policy-parity` only gained cases: 4 added (`src/shared/tool-policy-parity.test.ts`, 87 green) — allowed, allowed after taint (a write is not an untrusted read), allowed unattended, denied for the Judge.
- Taint: none, like the renderer. A successful `create_download` does not taint (verified by test).

Tests: `src/main/basic-chat-run-service.test.ts` 76 green — offered when the seam is wired / hidden when it is not; one executed call needs no approval row and leaves `basicChatRun.tainted` unset. `src/main/main-host-tool-executor.test.ts` 10 green — the seam receives the remapped sandbox path and the result carries the artifact path; a virtual upload path errors without touching the store. `basic-chat-approval.test.ts` 44 green, `tsc --noEmit` 0 errors.

## Pass 5 result — code_execution SKIPPED (renderer gate excludes it on this host), chatbox_cli SKIPPED (no main-side executor)

### chatbox_cli: SKIPPED — no main-side executor (the pass's own condition)

- `rg -n "executeChatboxCli|ChatboxCliOptions" src/main packages` → no matches. The whole virtual CLI is renderer-only: `src/renderer/packages/chatbox-cli/` (`index.ts` `executeChatboxCli`, plus `account.ts`, `settings.ts`, `chats.ts`, `images.ts`, `image-queue.ts`, `local-image-provider.ts`, `session-row-scan.ts`), reached from `toolsets/chatbox-cli.ts`. Its domains read renderer stores/state (account, settings mirror, image queue, background-task follow-ups), so there is nothing main can call — a port would need a renderer bridge, which the work rules forbid.
- In `src/main`, `rg -n "chatbox_cli|chatboxCli"` hits only built-in skill prompt text (`src/main/skills/builtin/chatbox-product-info.ts:19,32`), no implementation.
- Policy note (verified, not the deciding ground): the shared rule keeps `chatbox_cli`'s external-action exception renderer-specific — `toolName === 'chatbox_cli' && !input.tainted` (`src/shared/tool-policy.ts:1192`) — but the *classification* that feeds it lives in the renderer (`tool-admission.ts` `classify` → `parseChatboxCliInput`). Main's `classifyMainHostToolAction` has no `chatbox_cli` branch, so main would deny it as "no reviewed action policy" rather than mirror the renderer's read/external split. Equalizing that is a policy change, out of scope for a parity port.

### code_execution: SKIPPED — the renderer does not offer it on the host main represents

A main-side executor **does** exist, so the pass's stated condition is met on that axis alone: `execCode` (`src/main/sandbox/manager.ts:1031`) is the single code-execution entry point all platforms use, and it is exactly what the renderer's `LocalSandboxProvider.exec` reaches over IPC (`platform.sandboxExecCode` → `sandbox:exec-code`, `src/main/sandbox/ipc-handlers.ts:42`). Attachment seeding (`seedBlobsToSandbox`), the output capture path (`createCommandOutputCapturePath`) and kill (`killRunningCommand`) are main-side too.

The blocker is the **gate**, which the work rules require to match the renderer's:

- The renderer registers **exactly one** script tool (`tools-builder.ts:412-415`: "Exactly one script tool is registered: `code_execution` (legacy contract, or run_command unavailable) or `run_command`"), and `exposesCodeExecution = legacyCommandTools || sandboxCodeExecutionFallback` (`:414`). `legacyCommandTools` is `agentToolContractVersion === 1` (`:337-338`), and `runCommandAvailable` needs only `!legacyCommandTools && commandRunnerAvailable && commandExecution !== undefined` with `commandRunnerAvailable` true on darwin/linux/win32 (`:402-413`). So on a desktop host with the v2 command contract — the configuration main-host work mode is built for — `exposesCodeExecution` is **false** and `code_execution` is deleted from the toolset (`:485-489`); only `read_file` and `create_download` survive from that toolset.
- The renderer exposes `code_execution` on desktop only for a legacy v1 thread (or a first-generation contract frozen at v1), and in that case it *suppresses* `run_command` and registers `user_exec` instead (`tools-builder.ts:398-431`, `agent-harness.ts`).
- Main cannot adopt that half of the gate without changing already-shipped behavior: the main-host toolset is v2 by construction — `run_command` is offered unconditionally (`MAIN_HOST_TOOL_NAMES`, and `mainHostToolsFor` has no contract branch), and `read_file`'s description hard-codes the v2 chunk reader, `readFileToolDescription('a Node.js script run through run_command')` (`src/shared/main-host-tools.ts`). The renderer's v1 variant points the same guidance at `code_execution` (`code-execution.ts` `chunkedReadInstruction`). Offering both tools would be a third state the renderer never produces.
- Consequence: there is no parity gap to close on desktop. Porting `code_execution` means porting the v1 contract switch (hide `run_command`, add `user_exec`, re-point `read_file` guidance, and read `agentToolContractVersion` at definition time), which is new design work rather than parity, and it would rewrite existing pass 1–3 tests. **Not ported.**
- Reusable groundwork landed anyway (see below), so the port is now a gate/executor change with no duplicated tool contract left behind.

### Shared definitions extracted (renderer reuses them; no behavior change)

- `src/shared/tools/code-execution.ts` — `CODE_EXECUTION_TOOL_NAME`, `CODE_EXECUTION_TOOL_DESCRIPTION`, `codeExecutionInputSchema` (code / language enum node|powershell|bash / timeout / `output_filter`). `toolsets/code-execution.ts` now imports these instead of its inline copies.
- `src/shared/sandbox/exec-tool-result.ts` — `buildCodeExecutionResult(result, normalizedFilter, { cancelled })`, a verbatim move of the renderer's post-processing: apply the filter where the executor did not, truncate each stream to `SANDBOX_EXEC_INLINE_OUTPUT_LIMIT`, exit code 130 when cancelled, and only surface `outputFile` once something was actually shortened. Its parameter is the *normalized* `CommandOutputFilter` (validated before any sandbox work, as before). `CodeExecutionContext['scriptTool']`'s local `truncateOutput` stays for `read_file`/`create_download` guidance, which use the same 50 000-char bound via `MAX_STDOUT_LENGTH`.

Verified: `code-execution.test.ts` 54 green and `tools-builder.test.ts` 82 green with the shared modules in place, `tool-policy-parity` 87 green (`code_execution` parity was already covered by the three approval-mode command cases for each of `run_command`/`user_exec`/`code_execution`), `basic-chat-run-service.test.ts` 76 green, `basic-chat-approval.test.ts` 44 green, `tsc --noEmit` 0 errors. No main-host offer changed, so no new tool-parity tests were added in this pass.

## Open items carried into step 1

1. `knowledge_base` resolved in pass 4: the tool exists as `knowledge_base` (not `query_knowledge_base`) in `toolsets/knowledge-base.ts`, and is blocked on the renderer-local session binding. `forget_memory` is dead; `search_uploaded_files` / `read_uploaded_file` are dead names.
2. `view_image` and `knowledge_base` need main-side design work (image delivery in the main tool loop; a main-readable per-session knowledge-base binding) before they can be ported without a renderer bridge. `load_skill` / `install_skill` / the three attachment tools / `create_download` are ported.
3. `code_execution`: the executor and every dependency are main-side, but the renderer's one-script-tool rule keeps it off the table on the v2 command contract main uses. Port it together with the v1 contract (drop `run_command`, add `user_exec`, re-point `read_file`'s chunk reader) or not at all. `chatbox_cli` needs a main-side implementation of the CLI domains first.
2. Main-side "equivalent" entries marked INF need confirmation against `src/main/tool-policy.ts` and the named files.
3. `load_skill` / `install_skill` resolved in pass 2: shared definitions moved to `src/shared/skills/skill-tools.ts`, main catalog in `src/main/skills/skill-catalog.ts`, seam wired in `basic-chat-run-ipc.ts`.
