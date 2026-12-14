# Slice 7b scoping

**Lumina Chat — Phase 1 reliability: Durable storage and settings ownership**

**Status:** Source verified on 2026-12-14 in the live `H:\Lumina Chat` checkout at `4d3c0455` with the uncommitted 7a implementation present. The evidence includes the tracked diff and the new 7a source and tests. Planning only. Test results in the 7a handoff are historical for this review.

## 1. Objective

Give the main-host service exclusive desktop write authority for sessions, blobs and global settings. Existing renderer features should issue commands to that authority and keep their presentation state locally. Existing sessions and experimental 7a conversations must survive the transfer with stable identities, attachment keys and recovery state. Provider credentials need a main-owned lifecycle so a service run can resolve credentials after its client disconnects.

The storage cutover is a prerequisite for enabling main-host basic chat through the normal product routes. Host-safe provider and prompt execution remains 7c. The shared desktop, HTTP and phone route and replay acceptance remains the Slice 7 integration gate in design row 7 and the 7j handoff.

## 2. Current ownership

Paths and symbols below refer to the live desktop checkout. Native mobile uses its own SQLite adapters and web has browser storage. The paired phone uses the desktop host's API.

| Responsibility | Verified current ownership | Target owner |
|---|---|---|
| Session commands and writes | `src/renderer/app/renderer-application.ts` constructs `sessionRepository` as `CurrentSessionRepository`. `packages/chatbox-react/src/createChatApplication.ts` composes `SessionService` and `SessionWriteCoordinator`. `SessionService.persistCommand` in `packages/chatbox-core/src/application/session/SessionService.ts` commits through the coordinator and publishes changes. `CurrentSessionRepository.executeSessionCommand` uses the shared `RowBackedSessionRepository` and the renderer's `withExclusiveSessionStorageLock`. | Main-owned repository and write coordinator. Renderer generation and maintenance callers use the same command boundary during later execution migrations. |
| Session data and metadata | `src/renderer/adapters/CurrentSessionRecordStore.ts` stores `session:<id>` via the renderer key-value storage, backed on desktop by localForage `chatboxstore` in `src/renderer/platform/desktop_platform.ts`. `getSessionRowStore` selects `IndexedDBSessionRowStore` (`chatbox-messages`, constant in `session-row-idb-records.ts`), and `getSessionMetaStorage` selects `IndexedDBSessionMetaStorage` (`chatbox-session-meta` with in-memory `visibleSnapshots`). `RendererSessionFolderStore` stores folder definitions in renderer key-value storage. `RowBackedSessionRepository.commitPlan` and `IndexedDBSessionRowStore.applyDiff` rely on revision checks. | Main durable record, row and metadata ports. Move folder definitions with session list semantics. |
| Blob storage | `src/renderer/adapters/CurrentBlobStorage.ts` forwards `BlobStoragePort` through the storage singleton. `src/renderer/storage/BaseStorage.ts` and `DesktopPlatform` forward blob IPC. `src/main/main.ts` registers it and `src/main/store-node.ts` implements `getStoreBlob`, `setStoreBlob`, `delStoreBlob`, and `listStoreBlobKeys` under `userData/chatbox-blobs`. Main performs I/O with sanitized filenames, while callers control the lifecycle. `FileTransfers` in `src/main/file-transfers.ts` and `BackupResourceFiles` in `src/main/backup-resource-files.ts` also publish to this directory. | Main blob port with shared publish, lease and delete rules across IPC, transfer, import and service callers. |
| Global settings | Renderer `RendererSettingsStorage` reads via `platform.getSettings` on desktop and writes through `StoreStorage.setItem` (debounced). Shared `SettingsService` in `packages/chatbox-core/src/application/settings/SettingsService.ts` owns migration, validation, publish and persistence sequencing in the renderer. `src/main/main.ts` exposes generic store writes and desktop settings reads. `store-node.ts` uses electron-store `userData/config.json` and rotating config backups. Main already consumes settings independently. Zustand via `packages/chatbox-react/src/stores/createSettingsStore.ts` projects service state. | Main settings service owns validation, revisioned durable commits, migration and recovery. Renderer uses redacted snapshots and mutation commands. |
| 7a basic chat store | `src/main/basic-chat-run-ipc.ts` lazily constructs `BasicChatRunService` with concrete `BasicChatRunStore` under `userData/basic-chat-runs`. `BasicChatRunStore.read/readAll/write` uses per-conversation JSON snapshots with a temp file, file sync and rename. `src/shared/basic-chat-runs.ts` embeds user and reply messages in run records. The service owns admission, checkpoints, terminal writes and interruption recovery within this separate namespace. | Normal repository stores the transcript. Main persists run identity, dedupe and recovery alongside the relevant session transaction or a recoverable journal. |

### Provider secret inventory

| Credential family | Current persistence and access | Proposed move |
|---|---|---|
| Provider API keys and AWS credentials | `ProviderSettingsSchema` in `packages/chatbox-core/src/domain/settings/settings-schema.ts` defines `providers[id].apiKey` (including custom providers) and `accessKey`, `secretKey`, `sessionToken` for AWS-style credentials, alongside nonsecret provider configuration. On desktop these travel in the settings payload stored in `config.json` and its rotating backups. `src/shared/migration/legacy-provider-settings.ts` maps historical flat keys into provider entries. `src/main/adapters/index.ts#createModel` currently loads settings through `store-node.getSettings`. | Extract by stable provider ID and credential kind into a main-owned credential port with OS-backed encryption. Keep provider IDs, auth mode, endpoint, model and concurrency settings in the ordinary settings projection. Expose configured status and explicit replace/clear operations. |
| Generic provider OAuth | The same provider settings carry `oauth.accessToken`, `refreshToken`, expiry and `extra`, with a separate `activeAuthMode`. `src/main/oauth/index.ts#registerOAuthHandlers` brokers auth and refresh. `src/renderer/hooks/useOAuth.ts` persists sign-in results and `RendererOAuthAdapter.refreshCredential/persistCredential/clearCredential` round-trips credentials and updates settings. `src/shared/oauth/resolve-auth.ts` implements desktop OAuth selection and API key fallback behavior. | Move token persistence, refresh serialization, sign-out and revocation handling into main. Preserve provider mapping, both configured auth methods and active-mode behavior. Use a credential generation check so a refresh cannot recreate a deliberately cleared credential. |
| ChatGPT Subscription | Already separate. `src/main/chatgpt-subscription-electron.ts` creates `ChatGPTSubscription` with Electron `safeStorage` and checks the Linux backend. `src/main/chatgpt-subscription.ts` stores encrypted `credentials` and `registration` under `userData/chatgpt-subscription`. Main exposes status, sign-in, sign-out and mediated transport. | Retain its separate store and lifecycle. Use its secure-storage availability handling as a reference for generic provider credentials. |

The same settings schema also includes `textToSpeech.apiKey` and MCP OAuth state. Treat those and the separate application `authInfo` store as distinct consumers when auditing redaction and generic exports. Provider migration is scoped to model credentials. Credential-inclusive backup is an existing explicit option in `packages/chatbox-core/src/backup-host/globals.ts`. Preserve that choice through a privileged host export/import flow and keep ordinary snapshots, events and exports free of model credentials. Rotation and retirement of historical `config-backup-*.json` copies need a migration policy because extraction alone leaves plaintext copies. Older portable exports remain external copies. If secure storage is unavailable, keep the migration pending and surface a recoverable status before changing authority or removing source credentials.

## 3. Target runtime boundary

```mermaid
flowchart TD
    C[Renderer commands and projections] --> H[Main storage and run services]
    H -->|Committed revisions and changes| C
    H --> S[Durable session and run ports]
    H --> B[Durable blob port]
    H --> G[Settings and provider credential ports]
```

### Main-host responsibilities

- Compose the shared session repository and writer over main-safe durable adapters. Evaluate commands against current committed state, including expected-revision checks, and serialize conflicts across generation, edits, recovery, backup and maintenance. Publish only after the relevant writes are durable.
- Make one admitted run's stable session, command, run, user and reply IDs discoverable together. Persist the user and assistant placeholder with admission, then checkpoint and finalize through the same writer. Reuse revision-checked row operations and streaming write ordering. Persist dedupe and interruption evidence with the message writes or use a durable journal that can finish or reconcile an interrupted commit before serving.
- Own blob publication and reference protection. Retain existing blob keys and files. Use staged writes and an atomic publish step for new writes. Establish leases for draft uploads, transfers and import staging so orphan processing cannot race a pending reference. Define retry and repair for a committed blob whose session reference fails to commit.
- Hydrate and migrate settings in main before admission. Provide typed, revision-aware mutations and durable acknowledgements, and resolve provider authentication inside the host. Feed model configuration and scheduler settings from the same committed snapshot for admission. Keep secret values out of general-purpose store IPC and redacted projections.

### Client responsibilities

- Retain drafts and presentation, submit commands, and clear drafts after durable admission. Adapt existing desktop session, blob and settings entry points to use main IPC so capabilities still executed in the renderer share the same writer.
- Maintain query and Zustand projections from committed changes and authoritative reads. Use a host epoch and revision or cursor. On subscription, reconnect, a detected gap or an epoch change, re-read authoritative state and discard responses and optimistic overlays tied to older revisions or epochs.
- Use existing clients' authorization boundaries. Storage service readiness may begin under a dedicated cutover gate while normal UI, HTTP and phone run routing awaits the full capability gate.

## 4. Risk and coupling points

| Coupling | Risk | Required treatment |
|---|---|---|
| 7a snapshot is a separate authority | `BasicChatRunService.create/send/read` works on a separate conversation type and `send/generate` mutate and write the whole snapshot. A naive dual write can duplicate turns, drop edits or acknowledge a run before the normal transcript exists. | Replace the concrete snapshot dependency with repository-backed commits. Import experimental snapshots once if present. Preserve command dedupe, run IDs, partial replies and terminal states; reconcile running snapshots as interrupted on host restart. Conflicting IDs require a recoverable conflict path. |
| 7a routing and scheduler | The only call to `createBasicChatRunClient` is in `basic-chat-run-service.test.ts`. Basic chat IPC checks the owning window's main frame, and the flag also sends existing renderer scheduling through main. Both `basic-chat-run-ipc.ts` and `inference-scheduling.ts#registerProvider` consult settings. | Keep one scheduler and one permit acquisition per operation. Coordinate storage readiness separately from route activation. Have both dispatch paths use authoritative provider settings and stable session/cache keys. Keep existing text-only restrictions until the relevant dependencies land. |
| Existing renderer writers | Commands, generation checkpoints and startup recovery can overlap with row migration, backup and import. Renderer locks and revision checks only protect callers participating in that storage path. `src/renderer/stores/run-history.ts` and `src/renderer/storage/RunLedger.ts` hold Slice 5 recovery evidence in renderer IndexedDB. | Fence legacy writes across entry points before promotion. Explicitly carry or reconcile ledger/recovery evidence for sessions crossing the boundary, including paused tool outcomes and reply associations. Preserve recovery for unmigrated execution paths through the main command adapter. |
| Asset paths and cleanup | Direct blob IPC, transfer publication, backup staging and main readers such as `src/main/session-attachment-rag/file-loaders.ts` share keys or files. Sanitized filenames can alias distinct logical keys. Older references and in-flight producers must survive cleanup. | Resolve legacy names deterministically, detect collisions before publication, and route all mutations through the blob owner. Preserve backup import rollback semantics and verify sandbox/RAG reads. Use committed reference scans and pending leases before removing blobs. |
| Settings and credential write races | Debounced whole-value writes, versioned hydration, import and OAuth refresh can overwrite newer settings. 7a's main model adapter directly consumes persisted settings, and its temporary image adapter is outside the normal blob key space. | Route import/reset and OAuth through the same commit service. Block generic read/write/delete and bulk routes from bypassing settings ownership once promoted. Replace temporary asset persistence where a migrated run needs blob capabilities and coordinate generic OAuth injection with 7c. Preserve invalid-config and telemetry-consent behavior. |
| Cache invalidation | `packages/chatbox-react/src/query/session-query-bridge.ts#SessionQueryBridge` listens to an in-process event bus and projects commits into queries and transcript subscriptions. `IndexedDBSessionMetaStorage.visibleSnapshots` lives in the old renderer adapter. `src/renderer/hooks/useBlob.ts` caches even missing data with infinite staleness. Settings and provider UI are also projections. | Bridge main commit notifications to the client query layer. Refresh header, list/archive/folders, message, transcript/tree, generation-control, token-history and search state as affected. Invalidate blob keys on publish, replacement and delete, including prior misses. Reset old adapter state at authority switch. Rehydrate settings and provider/model projections by revision. Keep the existing model conversation ID stable. |

### Session migration and cutover

1. Establish the migration source in the existing Electron partition. `src/renderer/app/bootstrapRenderer.ts#initializeRenderer` runs legacy `src/renderer/stores/migration.ts#migrate` before normal bootstrap. `bootstrapRenderer` also starts `startSessionMigrationTrickle`, which has `pauseAndDrain` and recovery-protected skips. `CurrentSessionRepository.migrateSession` and shared `SessionRowMigration` handle legacy whole-session data and row upgrades. Use a restricted migration reader in that partition for IndexedDB extraction and use the shared decoding/row logic. Keep the current authority available until the source can be copied safely.
2. Pause and drain legacy writes, including debounced settings, background migration, transfers/import touching the same data, and active session writes. Fence admission and stop stale renderer instances from writing. Stage under a durable migration version and progress marker. Handle legacy-only, row-authoritative, mixed, archived and recovery-protected data explicitly. Preserve opaque session IDs, message/thread/branch IDs, ordering, selected model, attachment keys, folder and archive state, generation controls and recovery references. Rebuild derived indexes only where their behavior can be reproduced.
3. Verify the staged destination by stable IDs, committed revisions, counts and relationship/reference checks, including an inventory of preexisting missing assets. Validate settings decoding, secret readback and 7a dedupe evidence. Promote with a durable authority marker and issue a new cache epoch. Startup resumes or restarts incomplete staging idempotently. Reserve legacy fallback for before promotion. After the first main commit, return to the old backend only through a verified reverse migration or matched restore.
4. Keep source data available for recovery through verification. Retirement of secret-bearing copies requires the credential migration policy above. Route all normal readers, writers and maintenance through the new owner after promotion.

**Design reconciliation:** `docs/phase1-reliability-design.md:49-51` pairs service-owned send writes with durable session/blob ports, settings and host-safe execution dependencies. Row 7 (`:165`) gates each capability on one writer and matching status for desktop, HTTP and phone. The 7a fake-client test exercises reconnect within the experimental namespace. 7b's gate should prove product-shaped storage ownership and migration, while the Electron window destruction, headless HTTP/phone reads and replay flow remains the integration gate.

## 5. Test plan

### Before cutover

Run the existing targeted suites during implementation. This planning pass verified their presence against the checkout.

| Coverage | Existing test sources |
|---|---|
| Repository and row contracts | `src/renderer/adapters/CurrentSessionRepository.contract.test.ts`, `packages/chatbox-core/src/application/session/RowBackedSessionRepository.test.ts`, `src/renderer/storage/__tests__/SessionRowStorage.schema.test.ts` and `SessionRowStorage.import.test.ts` in the same directory |
| Migration and recovery | `packages/chatbox-core/src/application/session/SessionRowMigration.test.ts`, `src/renderer/setup/session-migration-trickle.test.ts`, `src/renderer/stores/migration.test.ts`, `src/renderer/packages/session-startup-recovery.test.ts`, `src/renderer/storage/RunLedger.test.ts` |
| Blob and backup | `src/renderer/adapters/CurrentBlobStorage.contract.test.ts`, `src/renderer/adapters/backup-resources.test.ts`, `src/main/backup-resource-files.test.ts`, `src/main/sandbox/copy-blob.test.ts` |
| Settings and auth | `packages/chatbox-core/src/application/settings/SettingsService.test.ts`, `packages/chatbox-core/src/domain/settings/settings-migrations.test.ts`, `src/renderer/adapters/RendererSettingsStorage.test.ts`, `packages/chatbox-core/src/backup-host/settings.test.ts`, `src/main/oauth/index.test.ts`, `src/shared/oauth/credential-manager.test.ts` |
| 7a and client projection | `src/main/basic-chat-run-service.test.ts`, `src/main/inference-scheduling.integration.test.ts`, `packages/chatbox-react/src/query/session-query-bridge.test.ts` |

### New service-owned tests

| Test | Expected result |
|---|---|
| Main adapters and bypasses | Existing repository and blob contracts pass on real isolated durable adapters. Destination revision survives restart. Direct legacy writes are fenced after promotion and both renderer-originated and service-originated commands use the same serialized writer. |
| Migration and failure injection | Legacy, mixed rows, archived/paused chats, folders, legacy blobs and 7a snapshots migrate with stable IDs and intact references. Restart after staging, validation and authority switch converges without duplicate data. Corrupt/unsupported source, conflicting IDs, missing assets and unavailable key storage produce recoverable outcomes. |
| Durable admission and mutation | Inject failure at admission, checkpoint and completion. Retry the same command across reconnect and restart. See one user/reply pair, stable run status and recoverable partial text. Race edit/delete/import and late stream writes against terminal transitions and ensure stale writes are rejected. |
| Blob coordination | Test concurrent transfer/import/ordinary writes, stable legacy keys, aliases, publish failures, missing-then-published caches, orphan cleanup with staged references, and reads by attachment, RAG and sandbox paths. |
| Settings and provider secrets | Test old flat settings and current envelopes, API keys, AWS credentials, OAuth refresh versus logout, auth-mode choice, and secret-free projections/events. Verify explicit credential-inclusive backups, restore through the new writer, old plaintext backup handling, interrupted extraction and secure-storage unavailability. Test a concurrent provider update during admission and consistent model/scheduler configuration. |
| Cache and reconnect | Test duplicate, delayed and missing notifications, startup subscription races, session delete/archive/list updates, thread and transcript edits, stale read results, blob misses/changes and settings updates. A new client fetches the committed revision while a detached run continues with one scheduler permit. |

### Proposed acceptance check

Using an isolated upgraded Electron profile and a deterministic provider, migrate one existing branched session with attachments and one 7a snapshot. Confirm their identities, metadata and content through the main repository. Submit basic chat against the migrated session, detach the requesting client during streaming, read the final transcript after reconnect and restart, and verify that a stale client mutation cannot overwrite it. Confirm one durable turn, agreement between run status and transcript, usable blobs and credentials, and one scheduler acquisition/release. Run the 7a regressions through the new adapters. Use design row 7's desktop-window, HTTP/phone and replay flow before enabling the product route.

## 6. Recommended implementation order

| Step | Scope |
|---|---|
| 7b.1 | Pin storage and recovery contracts. Define main command and read ports, authority marker and revision semantics. Capture isolated fixtures for real desktop storage generations and optional 7a data. |
| 7b.2 | Build main session adapters and the shared writer, including metadata and folders. Bring blob IPC, transfer and backup publication under one blob port. Prove contracts and reference safety on isolated data. |
| 7b.3 | Move settings hydration and mutation to main. Add provider credential extraction, safe projection, rotation and backup handling. Give 7a and the shared scheduler the same settings source. |
| 7b.4 | Build resumable legacy and 7a import plus the renderer command and cache adapters. Exercise dry-run, drain, verification, switch and recovery on representative profiles. |
| 7b.5 | Point 7a admission, checkpoints and terminal commits at the shared writer. Enable the storage gate for verification only after all desktop writers are routed or fenced, then run acceptance. Coordinate product route activation with 7c and the row 7 integration gate. |

**Recommendation:** Reuse the shared row repository and its revision checks. Select the concrete main durable backend in 7b.1 against transaction, migration and Electron support requirements. Keep the current desktop blob directory as the backing store and consolidate its write paths before authority switches.

**Review gate:** Review this document before updating the handoff or other design notes.

