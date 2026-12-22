# Slice 7l.1 — Memories move to a main-owned store

> Closes the `Pass 1 result — memory tools: BLOCKED (renderer-only store)` finding in
> `docs/Slice-7k-scoping.md`. No memory tools were added in this slice.

Commits: `280c5d73` (step 1), `5c7e1af1` (step 2), `177c48eb` (step 3).

## Step 1 — main owns the store

**Chosen store: the main process's existing per-user configuration store** (`store-node.ts`
`store`, i.e. `config.json`, `electron-store`/`conf`). Why, and what the alternatives would cost:

- It is the only durable per-user key-value store main already owns and already exposes. The
  renderer's generic store channel (`registerGenericStoreHandlers`, `src/main/desktop-settings-ipc.ts`)
  reads and writes exactly this store for every non-settings key, so the memory keys need no new
  channel, no new file format, and no second copy.
- It is covered by the existing durability machinery: `startConfigBackups()` backs this file up on
  a timer, and `sanitizeConfig`/`readSanitizedConfig` keep credential promotion safe — a new
  sidecar file would have needed its own backup, validation and profile-portability story.
- The backup/restore path (`renderer-backup.ts` `rawKV` → `platform.getStoreValue`) already carries
  these keys, so memory values keep travelling with the profile without new code.
- Rejected alternatives: a new main-side JSON file (a second durability stack for four keys);
  main-side SQLite (the session/RAG databases resolve paths at module load and are not a KV store);
  keeping IndexedDB and mirroring to main (that is a second copy, which the slice forbids).

Changes:

- `src/shared/memory-store.ts` (new) — the four durable memory keys (`agent-memories`,
  `copilot-memories`, `copilot-memory-owners`, `copilot-memory-state-tokens`) plus the run-once
  marker key, and `isMainOwnedMemoryKey`.
- `src/main/memory-store.ts` (new) — `mainMemoryStorage()`: the `Pick<KeyValueStoragePort, 'get' | 'set'>`
  over that store. Reads accept any key (the prompt repository also reads `agent-soul` from the same
  port, so an absent value is simply null); writes are restricted to the memory keys.
- `src/renderer/platform/desktop_platform.ts` — `needStoreInFile` now includes the memory keys, so
  every memory `getStoreValue` / `setStoreValue` / `delStoreValue` goes to main instead of the
  renderer's localforage `chatboxstore`. No renderer memory code changed: `rendererMemoryService`
  (`src/renderer/stores/memoryRuntime.ts`) and its jotai UI mirrors keep the same MemoryService API
  and now resolve the main store through `@/storage`. No IndexedDB copy is written for these keys
  after the cutover.
- `src/main/basic-chat-run-ipc.ts` — the prompt host repository is built on `mainMemoryStorage()`;
  the generic `basicChatMemoryStorage()` helper became `basicChatKeyValueStorage()` and stays the
  run-ledger reservation store (`basic-chat:inference-reservations:*`), which is not a memory store.

Tests: `src/main/memory-store.test.ts` (6) — a value the renderer wrote through the generic channel
is what the main memory port reads; each memory key round-trips to the same store; an out-of-scope
write is rejected. `src/renderer/platform/desktop-memory-store.test.ts` (6) — routing per key over
the real `DesktopPlatform` (including the marker key), and an unchanged split for a renderer-local
key and the config keys.

## Step 2 — one-time migration (idempotent, run-once marker, source kept until confirmed)

Follows the `basic-chat-queue-migration` pattern (renderer reads its own legacy state, one host
command commits, the legacy copy is dropped only after the host confirms).

- `src/main/memory-store-migration.ts` (new) — `migrateRendererMemoryStore(raw)`: if the marker
  exists it returns `alreadyMigrated` without reading or writing; otherwise it copies each absent
  key, keeps a destination value for a key it already has (`skippedExisting`), rejects non-memory
  keys, then **reads every value back and throws if one is missing or differs**, and only then
  writes the marker `agent-memories-main-store-v1` with `{ migratedAt, copied, skippedExisting }`.
  A `registerMemoryStoreMigrationHandler(getOwner)` wrapper authorizes the main application frame
  only, like every other desktop store channel.
- `src/renderer/stores/memory-store-migration.ts` (new) — reads the four keys out of the
  `chatboxstore` IndexedDB keyspace (JSON string or structured value; an unparsable value could
  never have been shown by the memory service, so it is nothing to copy but is still cleared once
  the handoff is confirmed), sends them in one call, and removes each handed-over legacy key only
  after the confirmed answer. On failure nothing is removed and the report carries `failed`, so the
  next launch retries.
- Wired: `src/main/main.ts` registers the handler next to the settings handlers;
  `bootstrapRenderer.ts` runs the handoff at the start of the desktop block, before the queue
  handoff, so no memory read can resolve a scope first.
- Marker lives in the **destination** store, so a wiped renderer profile cannot re-run the copy
  over newer main-side values.

Tests: `src/main/memory-store-migration.test.ts` (8) — copy + marker; re-run is a no-op that does
not rewrite a value main already owns; a destination value wins for a key main has while the pass
still completes; empty handoff completes; an unconfirmable write leaves the marker unwritten;
non-memory key and non-object payload rejected with nothing written; main-frame-only authorization.
`src/renderer/stores/memory-store-migration.test.ts` (7) — payload equals the IndexedDB values and
each copy is dropped only after confirmation; failure keeps every copy; a host-kept key is still
dropped; an already-migrated host clears the rest; corrupt value cleared; no host bridge, no call.
`src/main/memory-store-parity.test.ts` (4) — renderer and main `MemoryService` instances see the
same global list, the same copilot list and preferences, a main-side write seen by the renderer, and
migrated values visible to both. The renderer half is wired through the exact generic-channel wire
path `DesktopPlatform` uses (its per-key routing is pinned by the step 1 test), so "renderer and main
read the same memories" is verified across the real boundary, not beside it.

## Step 3 — main-host prompt preparation reads the main store

`mainMemoryStorage()` is already what `BasicChatPromptPreparer` uses (step 1), which is necessary
but not sufficient: the core `MemoryService`'s built-in preference mirror caches the first read of
`copilot-memory-owners`/`copilot-memory-state-tokens` for the process lifetime, and the host is no
longer the sole writer of those lists.

- `src/main/basic-chat-prompt-preparation.ts` — `createBasicChatPromptHostRepository` now passes
  `durablePreferenceList` instances for owners and tokens: same parse rules, but every read goes to
  the durable store, so a copilot memory toggle or a state-token rotation the renderer made is
  visible to the next preparation. Memory entries and the frozen-snapshot rules are untouched.

Tests: `src/main/basic-chat-prompt-memory-store.test.ts` (3) — a memory saved through the renderer
memory service appears in the instructions and snapshot of the next Work Mode preparation; a copilot
memory toggle made by the renderer after the first preparation switches the host's memory scope and
memory list (verified to fail when the live preference lists are removed, i.e. it tests the change);
a frozen snapshot stays byte-stable while memory state is unchanged and reloads only its memory slice
when the renderer disables then re-enables global memory.

## Reviewer follow-up — migration data-loss path (one commit)

Finding: the handoff could delete an IndexedDB memory that the main store never received. Two
holes: (a) main treated *any* present destination value as existing, so an empty default seed the
renderer UI writes before the handoff (`[]` / `{}` / `null`) made the real legacy list
`skippedExisting` — and the renderer then dropped it; (b) the renderer dropped every
`skippedExisting` key and, on `alreadyMigrated`, every handed-over key, on the host's say-so.

- `src/main/memory-store-migration.ts` — `isEmptySeed()` defines absent / `null` / `[]` / `{}` as
  missing: such a key is copied over (`copied`, confirmed by read-back like any other copy), and
  only a non-empty destination becomes `skippedExisting`. The result gained `destinations`: the
  current destination values for the handed-over keys, returned on a normal **and** an
  `alreadyMigrated` pass (which now reads the payload keys instead of returning before it was
  parsed — validation still applies).
- `src/shared/memory-store.ts` — `MemoryStoreMigrationResult.destinations` documented; the
  empty-destination rule is stated on the command type.
- `src/renderer/stores/memory-store-migration.ts` — `confirmedByHost(key, legacy, result)`: drop a
  legacy key only when the host copied it **or** `destinations[key]` deep-equals the legacy value.
  `skippedExisting` keys with a different destination value are kept, and an `alreadyMigrated`
  answer goes through the same rule instead of clearing everything. The report gained `retained`
  (kept, with a warn log) and `dropped` lists exactly the keys removed. A failed call still keeps
  every copy. An unparsable IndexedDB value stays nothing-to-copy but is cleared only after a
  completed pass, never on a failed one.

Why keeping a copy is safe: reads and writes already go to the main store, so a retained legacy
key costs only storage and is offered again on the next launch; dropping an unconfirmed value is
the only irreversible outcome.

Tests: `src/main/memory-store-migration.test.ts` (8 → 10) — new: the empty seeds `[]`, `{}`, `null`
are overwritten and reported as copied, not skipped; a key neither side holds is absent from
`destinations`. Existing copy/re-run/skip/confirm/authorization cases now assert `destinations`.
`src/renderer/stores/memory-store-migration.test.ts` (7 → 10) — the host mock now mirrors the real
handler (empty seed → copy, non-empty → skip, marker → report destinations); new: **(a)** first
handoff fails, the UI seeds `[]`, the next launch copies the real legacy list over it and only then
drops it; **(b)** a non-empty differing destination keeps the legacy copy and reports it retained;
**(c)** re-run is a no-op — after a completed pass a copy the host never received survives,
alongside the rule applied to `alreadyMigrated` (equal value dropped, different value kept). Also:
drop-on-equal-value, corrupt value cleared only on a completed pass, failure keeps everything.

## Verification

- Reviewer follow-up, green: `src/main/memory-store-migration.test.ts` 10,
  `src/renderer/stores/memory-store-migration.test.ts` 10, `memory-store-parity` 4,
  `memory-store` 6, `desktop-memory-store` 6, `basic-chat-prompt-memory-store` 3 (39 in one run);
  `copilotMemoryPersistence` 10, `agentPersonaStore` 29, the five chatbox-core memory suites
  (10+7+13+5+4), `basic-chat-prompt-preparation` 9 (87 in one run). `pnpm exec tsc --noEmit` → 0.
- Touched suites, all green: the five new memory suites above (6+6+8+7+4+3 = 34), plus
  `basic-chat-prompt-preparation.test.ts` 9, `basic-chat-run-service.test.ts` 76,
  `basic-chat-approval.test.ts` 44, `basic-chat-approval-ipc.test.ts` 7, `basic-chat-judge-ipc.test.ts` 3,
  `desktop-settings.test.ts` 15, `qa-preflight.test.ts` 2, `desktop-connection.test.ts` 3,
  `copilotMemoryPersistence.test.ts` 10, `agentPersonaStore.test.ts` 29, `copilotStore.test.ts` 25,
  `tools-builder.test.ts` 82, `agent-harness.test.ts` 53, and the five
  `packages/chatbox-core/src/application/memory` suites (39). Combined runs: 163 and 173 tests
  passed across 9 and 8 files.
- `pnpm exec tsc --noEmit` → exit code 0, no diagnostics (run after each step).

## Not verified / carried forward

- `biome` lint and `check-docs`/`check-shared-boundaries` were denied by this session's command
  policy (`node …` and lint invocations), so formatting and the repo boundary scripts are
  **unverified**; no `check` script was run in full.
- Live Electron behavior (real IndexedDB profile, real `config.json`) was not exercised — no dev
  launch or rehearsal test was run. The behavior is verified at the `DesktopPlatform`/IPC-handler and
  MemoryService seams only.
- `save_memory` / `delete_memory` are still not offered to main-host Work Mode; the store mismatch
  that blocked them is gone, so porting them is now a tool-definition/gate task (Slice 7k open item).
- Web and mobile keep their own storage; only the desktop host changed.

## Slice 7l.2 result — memory tools and the Chat-mode toolset

- `save_memory` / `delete_memory` run on the main host in both Chat mode and Work Mode. The tools are the core `createMemoryTools` (shared contract, same descriptions and schemas as the renderer) bound to the main-owned store through `BasicChatPromptHostRepository.memoryWrites`, exposed to the run service as the `memory(copilotId)` approval seam. Gate matches the renderer: a Copilot with its own memory, or the global memory switch. The persistent-memory guidance the renderer added to its instructions rides on the `save_memory` description.
- Execution happens in `BasicChatRunService.generate()` (like `run_program`), not in `executeMainHostTool`; outcomes are recorded like every other tool call.
- Policy: `save_memory` stays a reversible write; `delete_memory` is now classified `irreversible-external` on main, matching the renderer's EXTERNAL_TOOLS.
- Chat mode (agent mode off) now gets a main-host toolset instead of none: web_search / parse_link (Web Search toggle), the session-attachment tools (their gate) and the memory tools. File, command, run_program, skill, download and MCP tools stay Work Mode only. `agentMode` on the provider call now follows the session's Work Mode setting, not whether tools are present.
- Not on the main host yet (renderer offered them in Chat mode): image generation and knowledge_base.
- Trade-off: a Chat-mode turn that has tools runs through the tool loop, so mid-stream steering (which the main host only does outside the tool loop) does not apply to it; a message sent mid-reply is queued for the next turn instead.
