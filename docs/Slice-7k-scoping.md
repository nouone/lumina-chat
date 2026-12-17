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

## Open items carried into step 1

1. `forget_memory`, `search_uploaded_files`, `read_uploaded_file`, `knowledge_base` have no located renderer implementation in the two searched directories — locate before designing.
2. Main-side "equivalent" entries marked INF need confirmation against `src/main/tool-policy.ts` and the named files.
3. `load_skill` / `install_skill` live in the renderer session store, not the toolsets dir; their boundary with main skill files needs a decision.
