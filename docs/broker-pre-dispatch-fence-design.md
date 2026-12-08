# Broker Pre-Dispatch Fence & Durable Outbox (Phase 1 Design Note)

## Scope & Isolation

This document describes **Phase 1** of the post-`5083ecd6` redesign: an isolated, feature-gated broker pre-dispatch fence backed by an authoritative MongoDB durable outbox and metadata-only Kue payloads.

- **Feature gate**: `brokerPreDispatchFenceEnabled` in `backend/configs.js` (env `BROKER_PRE_DISPATCH_FENCE_ENABLED`, **OFF / `false` by default**).
- **Phase 1 boundaries**:
  - Adds the outbox Mongoose model (`backend/models/deviceDispatchOutbox.js`), outbox contract (`backend/broker/dispatchOutbox.js`), and broker pre-dispatch fence (`backend/broker/preDispatchFence.js`) with a minimal isolated hook in `backend/broker/broker.js`.
  - **No new HTTP endpoints**, **no OpenAPI/route/service wiring**, and **no changes to live sync behavior** (`backend/deviceLogic/sync.js` and `backend/deviceLogic/dispatcher.js` remain untouched).
  - Existing non-fenced Kue jobs follow the exact legacy broker path with zero behavioral change.
  - Fenced metadata-only jobs arriving while `brokerPreDispatchFenceEnabled` is `false` **fail closed** and never call `connections.deviceSendMessage`.

---

## Guarantees & Impossible Cross-Store Atomicity

flexiManage spans three independent failure domains:

1. **MongoDB** (durable state: entities, tunnel keys, outbox intents)
2. **Redis / Kue** (volatile/semi-durable per-device job queue)
3. **WebSocket / flexiEdge device** (network transport and remote VPP/agent state)

True atomic commits across MongoDB + Redis/Kue + a remote WebSocket peer are **impossible** without distributed two-phase commit (which neither Redis/Kue nor the WebSocket device protocol supports). Any design that assumes "write Mongo and enqueue Kue together atomically" or "remove Kue job on rollback" will fail under process crashes, Redis partitions, duplicate deliveries, or Kue redelivery races.

### What Phase 1 Guarantees

MongoDB is the **single authoritative source of truth** for dispatch intent and ordering (`opId` + monotonic `revision` per `(entityType, entityId, machineId)`):

1. **Intent-first durability (Outbox survives enqueue failure)**:
   - Callers persist the intent in MongoDB (`status: 'pending_enqueue'`) and supersede lower revisions **before** calling `deviceQueues.addJob`.
   - If Redis/Kue enqueue fails or times out, the MongoDB outbox document remains intact (`status: 'pending_enqueue'`, `enqueueAttempts` incremented, `lastEnqueueError` recorded, `kueJobId: null`) so a later relay/retry can enqueue it without losing operator intent.
   - If the broker executes the job *before* the producer's `addJob` callback finishes updating `status` to `'queued'`, the producer's CAS filter (`status: 'pending_enqueue'`) refuses to regress an already `'dispatching'`/`'completed'` record.
2. **Pre-dispatch & post-hydration CAS fencing (Narrows backend stale-send races and prevents duplicate execution)**:
   - Before any WebSocket send, the broker validates the strict metadata-only fence envelope and executes a MongoDB CAS transition (`status: { $in: ['pending_enqueue', 'queued'] }` -> `'dispatching'` with a unique `dispatchToken`) bounded by multi-stage revision checks:
     - **Pre-claim check**: rejects if any higher `revision` exists for `(entityType, entityId, machineId)` or if the authoritative revision provider disagrees.
     - **Atomic single-document CAS**: guarantees at most one broker execution can claim a given `(opId, machineId, revision)` — concurrent or sequential duplicate Kue deliveries lose the CAS and short-circuit without calling `deviceSendMessage`.
     - **Post-claim re-check**: re-checks for a concurrently inserted higher `revision` (or newly opened sync barrier) after acquiring `'dispatching'`, closing the window between pre-check and CAS.
     - **Post-hydration final authoritative pre-send fence (`verifyPreSendFence`)**: runs *after* async secret/task hydration completes and *immediately before* `devUtils.sendMsg` / `connections.deviceSendMessage`, re-checking higher revision, authoritative revision provider, sync barriers, and live `dispatchToken`/lease ownership. If superseded before any task is sent, transitions to `'stale_rejected'` via `dispatchToken` CAS and aborts without sending.
   - Stale or duplicate jobs resolve cleanly as fenced no-ops so they never retry or wedge the concurrency-1 device queue.
3. **Token-guarded finalization & partial-dispatch sync barrier**:
   - Completion (`'completed'`), single-task failure (`'failed'`), partial-dispatch ambiguity (`'ambiguous'`), or pre-socket release (`'queued'`) require matching `{ opId, machineId, status: 'dispatching', dispatchToken }`.
   - **Pre-socket release (`'queued'`) is allowed ONLY when `'Socket Connection Error'` happens before ANY task has been sent (`sentTaskCount === 0`)**, where `Connections.deviceSendMessage` guarantees nothing was written to the socket.
   - **Partial multi-task failure (`sentTaskCount > 0`)**: if an earlier task in a multi-task operation already reached the device and a later task hits `'Socket Connection Error'` (or any transport/fence failure), the broker **never** resets the whole op back to `'queued'` and never replays the partial task list. Instead, it marks the outbox record `status: 'ambiguous'` with `requiresSyncBarrier: true` (recording `completedTaskCount` / `totalTaskCount`), blocks replay of that `opId`, and blocks subsequent operations on `(entityType, entityId, machineId)` until a sync barrier reconciles device state (`clearSyncBarrier`).

### What Phase 1 Cannot Guarantee Alone (Explicit Backend-Only Limits)

- **No backend-only check can prevent post-send stale delivery**: even with the final authoritative pre-send fence running after async hydration immediately before `socket.send(...)`, a concurrent `N+1` mutation can still commit in MongoDB during the microsecond TOCTOU gap between that final DB read and the socket write, or while frames from revision `N` are already in flight across the network. Preventing stale revision `N` from being applied after socket handoff is **impossible on the backend alone** and requires device-side (`flexiagent`) monotonic revision enforcement (see below).
- **No cross-store atomicity** between MongoDB CAS and the network write in `socket.send(...)`: if the broker crashes immediately after `socket.send(...)` and before updating MongoDB to `'completed'`, the outbox remains `'dispatching'` until lease expiry/reconciliation; the outcome on the device is uncertain.

---

## In-Memory-Only PSK Hydration & Strict Allowlisted Metadata

Previously, tunnel jobs embedded raw IPsec PSKs (`crypto-key`, `integr-key` derived from `tunnelKeys.key1..key4`) directly inside Kue job payloads persisted in Redis, requiring best-effort post-hoc scrubbing.

Phase 1 eliminates PSKs from Redis/Kue and outbox metadata using **strict allowlist validation** (not merely key-name denylists):

1. **Strict allowlisted scalar metadata for Kue and outbox**:
   - Kue `message` accepts **only** `{ fence }` with the exact 8 allowlisted scalar fields:
     ```json
     {
       "fence": {
         "version": 1,
         "opId": "<uuid>",
         "revision": 2,
         "entityType": "tunnel",
         "entityId": "<objectId>",
         "machineId": "<device-uuid>",
         "side": "deviceA",
         "action": "reprovision"
       }
     }
     ```
   - Kue `response` accepts **only** `{ method: "fencedOutbox", data: {} }` (empty plain `data` object; arbitrary keys and nested payloads are rejected).
   - Kue `metadata` accepts **only** the allowlisted scalar queue metadata fields (`target`, `username`, `org`, `init`, `jobUpdated`, optional `sendAttempts`).
   - Outbox `intent` accepts **only** explicitly allowlisted typed scalar fields (`targetUsePrivateEndpoints`, `previousUsePrivateEndpoints`, `lifecycleGeneration`, `tunnelNum`, `encryptionMethod`, `trigger`) — both in `dispatchOutbox.js` and in the `DeviceDispatchOutbox` Mongoose schema.
   - Nested arbitrary objects/arrays, non-allowlisted innocuous keys (e.g., `note`, `memo`, `label`), secret-bearing key names, and secret-like scalar values (such as 32+ hex PSKs, PEM blocks, or JWTs) all fail closed on enqueue, outbox creation, and broker receipt.
2. **Broker memory-only hydration**:
   - Only **after** the MongoDB pre-dispatch CAS succeeds does the broker invoke the entity hydrator to read authoritative secrets (e.g., `tunnelKeys`) from MongoDB into ephemeral local variables and construct the device task list in process memory.
   - Immediately after hydration completes and before sending, `verifyPreSendFence` re-validates revision/barrier/token ownership so a revision `N+1` landing during async hydration aborts before `deviceSendMessage`.
   - The broker **never** writes hydrated tasks onto `job.data`, never calls `job.set()` / `job.save()` with hydrated payloads, and clears local task references in a `finally` block after `devUtils.sendMsg` completes or fails.
   - Structured logging in `backend/logging/logging.js` continues to pass through `backend/utils/redact.js`, which masks `cryptokey`, `integrkey`, `tunnelkey`, `presharedkey`, and `key1`–`key4`.

---

## Device-Side Revision Support Needed for Post-Socket Stale Commands

The broker pre-dispatch and post-hydration fences only operate **before `connections.deviceSendMessage` / `socket.send(...)`**. No backend-only check can eliminate the final DB-read-to-socket-write window or recall frames already handed to the WebSocket/TCP stack. Stale post-send delivery can still occur in scenarios such as:

- Revision `N+1` commits in MongoDB immediately after `verifyPreSendFence` succeeds on revision `N`, right before `socket.send(...)` executes for revision `N`.
- A broker sends revision `N` to a half-open socket, stalls/crashes, a newer revision `N+1` is dispatched over a newly established socket (or on another broker host), and delayed packets or buffered commands from revision `N` are processed out of order on the edge device.
- A command times out at the broker (`Send Timeout`), causing uncertainty while the agent still applies the command after a transient stall.

Achieving true end-to-end fencing after socket handoff requires **future `flexiagent` (device-side) protocol support**:

1. **Envelope metadata on wire**: carry `{ entityType, entityId, revision, opId }` (or a monotonic per-entity/per-device config epoch) alongside `msg` in the WebSocket command frame.
2. **Monotonic revision guard on device**: persist the highest applied `revision` per managed entity (or device config epoch) locally on the agent and reject/no-op any command with `revision < lastAppliedRevision` (and return idempotent success for exact `opId` replay).
3. **Versioned capability negotiation**: advertise revision-fence capability in the agent registration/connect handshake so flexiManage can enforce strict post-socket fencing once supported agents are deployed, while degrading cleanly and explicitly for legacy agents.

Until device-side revision support exists, post-socket stale/uncertain deliveries and `'ambiguous'` partial dispatches must be reconciled via explicit desired-state convergence (sync barrier) rather than blind command replay.

---

## Phase 2: Durable Outbox Relay, Lease Recovery & Startup DB Target Guards

Phase 2 builds directly on Phase 1 without wiring tunnel HTTP endpoints, `expressserver.js`, or live `deviceLogic/sync.js` yet:

- **Feature gates (both OFF by default)**:
  - `brokerPreDispatchFenceEnabled` (`BROKER_PRE_DISPATCH_FENCE_ENABLED`, default `false`)
  - `brokerOutboxRelayEnabled` (`BROKER_OUTBOX_RELAY_ENABLED`, default `false`)
  - `isOutboxRelayEnabled` requires **both** flags to be `true`; otherwise `OutboxRelayWorker.start()` returns `false` and `runOnce()` skips without touching MongoDB, Redis, or Kue.
- **Startup explicit DB target guards (`assertExplicitMongoTarget` / `assertExplicitRedisTarget`)**:
  - `OutboxRelayWorker.start()` and `runOnce()` refuse to run unless `mongoUrl` uses `mongodb://` or `mongodb+srv://` with a valid explicit database name.
  - Isolated test mode (`requireIsolatedLoopback: true`) additionally rejects non-loopback hosts, `mongodb+srv://`, default MongoDB ports (`27017`/`27018`/`27019`), default Redis port (`6379`), and protected database names (`flexiwan`, `flexiwanAnalytics`, `flexibilling`, `flexivpn`, `admin`, `local`, `config`).
- **Durable outbox relay (`backend/broker/outboxRelay.js` — `relayPendingEnqueues`)**:
  - Scans eligible `status: 'pending_enqueue'` records (`nextEnqueueAt` null or `<= now`, `relayLeaseExpiresAt` null or `<= now`) using a single-document atomic MongoDB CAS lease (`relayToken`, `relayLeaseExpiresAt`).
  - Concurrent duplicate relay workers race on the single-document CAS lease; **only one worker holds an active relay lease at a time until lease expiry**. This does **not** guarantee exactly-once Redis/Kue enqueue: Redis enqueue is **at-least-once**, and duplicate Kue jobs can still be created in Redis under:
    - a lost enqueue ACK (Redis persists Job #1, the client sees a timeout/disconnect, and a later retry enqueues Job #2),
    - a post-save callback failure (`DeviceQueues.updateSyncState` throwing after `job.save` already persisted Job #1 in Redis), or
    - relay lease expiry / worker stall / process crash after `queue.addJob` and before MongoDB updates from `'pending_enqueue'` to `'queued'`.
  - Supersedes stale lower-revision `pending_enqueue` intents (`status: 'superseded'`) without touching Redis, defers intents when an unresolved sync barrier or in-flight `dispatching` op exists on `(entityType, entityId, machineId)`, and applies bounded exponential backoff (`nextEnqueueAt`) on Redis/Kue enqueue failures.
  - Duplicate Kue jobs created by any of those interleavings are deduplicated by the broker's MongoDB pre-dispatch claim CAS (`claimForDispatch`) on `(opId, machineId, revision)`, which guarantees **at-most-once (`<= 1`) device socket send** per op. If the broker already claims and completes Job #1 before a retry runs (completed-before-retry), `claimForDispatch` clears `relayToken`, `relayLeaseExpiresAt`, and `nextEnqueueAt`, the late enqueue failure/success CAS cannot regress `'completed'`, and the relay skips re-enqueuing.
- **Replay-safe expired `dispatching` lease recovery (`recoverExpiredDispatchLeases`)**:
  - Always runs **before** `relayPendingEnqueues` in `runOutboxRelayCycle`.
  - Any `status: 'dispatching'` record whose `dispatchLeaseExpiresAt <= now` (or missing lease timestamp past fallback lease duration) is transitioned via token-guarded single-document CAS (`{ opId, machineId, status: 'dispatching', dispatchToken }`) to **`status: 'ambiguous'`, `requiresSyncBarrier: true`, `dispatchToken: null`, `dispatchLeaseExpiresAt: null`, `leaseRecoveredAt: now`**.
  - **Never** resets an expired `dispatching` record back to `'pending_enqueue'` or `'queued'` and **never** re-enqueues a Kue job for it, because bytes may have crossed the WebSocket boundary before broker crash/stall.
  - Both broker `claimForDispatch` and `verifyPreSendFence` also block newer revisions on `(entityType, entityId, machineId)` while another op is still in `status: 'dispatching'` (`in_flight_dispatch_active`), closing the pre-reaper race window.
  - Slow hydration hitting an expired lease before task 1 converges to the same `'ambiguous'` + `requiresSyncBarrier: true` state without calling `deviceSendMessage`.
- **Optional proven-pre-socket queued orphan recovery (`recoverOrphanedQueuedJobs`)**:
  - When a caller supplies `queuedJobStateResolver`, ONLY `status: 'queued'` records (which mathematically never attempted a socket send) whose Kue job is proven `'failed'` or `'missing'` are transitioned back to `'pending_enqueue'` via CAS on `{ opId, machineId, status: 'queued', kueJobId }`.

---

## Phase 3: Production Tunnel Operation Hydrator (Broker Memory-Only)

Phase 3 wires the production in-memory tunnel operation hydrator (`backend/broker/tunnelOperationHydrator.js`) into `backend/broker/preDispatchFence.js` without migrating tunnel HTTP callers, `deviceLogic/sync.js`, `expressserver.js`, or `flexiEdge` yet:

- **Feature gates remain OFF by default**:
  - `brokerPreDispatchFenceEnabled` (`BROKER_PRE_DISPATCH_FENCE_ENABLED`, default `false`)
  - `brokerOutboxRelayEnabled` (`BROKER_OUTBOX_RELAY_ENABLED`, default `false`)
  - When `brokerPreDispatchFenceEnabled` is `false`, legacy non-fenced Kue jobs continue along the exact legacy broker path with zero hydrator/outbox interaction, and fenced jobs fail closed before resolving or invoking any hydrator.
- **Lazy default wiring in `preDispatchFence.js`**:
  - `resolveHydrator('tunnel')` lazily loads `hydrateTunnelOperation` from `backend/broker/tunnelOperationHydrator.js` unless overridden via `configureRuntime({ hydrators })`.
  - `resolvePreSendValidator('tunnel', hydrator)` pairs the tunnel hydrator with `revalidateTunnelOperation` (`hydrateTunnelOperation.verifyPreSend`) inside `verifyPreSendFence` unless overridden via `configureRuntime({ preSendValidators })`.
  - Requiring `broker.js` or `preDispatchFence.js` with flags OFF incurs zero eager `models/tunnels` or `deviceLogic/tunnels` side effects.
- **Authoritative MongoDB validation, mandatory `lifecycleGeneration`, & memory-only task materialization**:
  - Validates fence/outbox identity (`entityType === 'tunnel'`, valid ObjectId `entityId` & `org`, `side` in `deviceA` / `deviceB`, supported actions `reprovision` / `rollback` / `add` / `remove`).
  - **Mandatory captured `intent.lifecycleGeneration`**: ALL tunnel mutation intents — including `remove`, `add`, `reprovision`, and `rollback` — MUST carry a valid non-negative integer `intent.lifecycleGeneration`. Omitting `lifecycleGeneration` fails closed (`MISSING_LIFECYCLE_GENERATION`, `status: 'failed'`, no sync barrier) *before* loading tunnel secrets or materializing tasks, preventing an old `remove` from hydrating against a deleted-and-reused tunnel slot. A mismatch against authoritative `tunnel.lifecycleGeneration` aborts pre-materialization as `SUPERSEDED_GENERATION` (`status: 'stale_rejected'`).
  - Re-verifies authoritative outbox revision (`DeviceDispatchOutbox` higher-revision check, `dispatchToken` claim ownership, and optional `authoritativeRevisionProvider`) both **before** loading Mongo secrets and **after** materializing tasks.
  - Loads the authoritative `Tunnels` document from MongoDB scoped by `{ _id, org }` with populated `deviceA`, `deviceB`, `peer`, and `org`, verifying:
    - entity existence, org/id match, `isActive`/`isPending`, exact `lifecycleGeneration` match, `tunnelNum`, `encryptionMethod`, and `side` -> `device.machineId` binding;
    - for `reprovision` and `rollback`: authoritative `tunnel.endpointReprovision` presence, `tunnelGeneration === lifecycleGeneration`, `operationId === fence.opId`, matching `action`, dispatchable (non-terminal) state, side `machineId`/status not already satisfied, intent alignment (`targetUsePrivateEndpoints`/`previousUsePrivateEndpoints`), WAN interface presence, and same-LAN private endpoint invariants when `targetUsePrivateEndpoints === true`;
    - for `psk` tunnels: all 4 stored `tunnelKeys` (`key1`–`key4`) MUST already exist in MongoDB (fails closed BEFORE calling `prepareTunnelAddJob` so keys are **never** silently regenerated or written back to MongoDB) and post-checks that hydrated `add-tunnel` SAs preserve the exact stored PSKs for `deviceA` and `deviceB`;
    - for `ikev2` tunnels: validates stored peer PSK or device certificates.
  - **Post-builder & immediately-before-socket authoritative tunnel revalidation**:
    - After async task builders (`prepareTunnelRemoveJob` / `prepareTunnelAddJob`) complete, `tunnelOperationHydrator.js` re-reads the authoritative `Tunnels` document from MongoDB and re-validates all entity, `lifecycleGeneration`, `endpointReprovision` (`operationId`/`action`/`state`/`tunnelGeneration`/side status), and materialized-input drift invariants (tunnel number, encryption method, endpoint mode, secret fingerprint) — catching mutations even when no higher outbox revision was written.
    - Immediately before every `devUtils.sendMsg` / `connections.deviceSendMessage` call, `preDispatchFence.verifyPreSendFence` executes both the outbox checks and `revalidateTunnelOperation`, followed by a fail-closed post-revalidation lease-deadline check (`dispatchLeaseExpiresAt <= Date.now()` -> `'ambiguous'` + `requiresSyncBarrier: true`) with zero `await`s between returning `{ allowed: true }` and synchronous `socket.send(...)`.
  - Materializes tasks strictly into ephemeral local broker memory via `prepareTunnelRemoveJob` / `prepareTunnelAddJob` (never mutating `job.data`, never calling `job.set()` / `job.save()`, and sanitizing any secret-like hex/PEM/JWT tokens from error messages and `lastError`).
  - Superseded revisions, superseded `endpointReprovision.operationId`, stale `lifecycleGeneration`, or terminal/already-satisfied operations abort pre-send as `status: 'stale_rejected'` (clean fenced no-op, no socket send). Missing entities, missing `lifecycleGeneration`, inactive/incomplete tunnels, non-dispatchable states, materialized state drift, missing keys, broken invariants, or DB read errors fail closed before task 1 as `status: 'failed'` without raising a sync barrier (0 bytes sent) and without calling `deviceSendMessage` (or `'ambiguous'` + `requiresSyncBarrier: true` if task 1 was already sent).
- **Explicit residual post-check-to-socket TOCTOU boundary**:
  - Bounded MongoDB rereads (after builders and immediately before socket send) close the async-builder and hydration-to-send race windows, but **cannot eliminate the residual post-check-to-socket TOCTOU window**: a concurrent writer can still commit a `Tunnels` or outbox mutation in MongoDB during the network/scheduling interval between the final `verifyPreSendFence` MongoDB snapshot read and `info.socket.send(...)` (or while frames are in flight to `flexiagent`).
  - Because MongoDB, Node.js TCP/WebSocket, and remote `flexiagent` are independent failure domains without distributed 2PC, closing that residual requires Phase 3b (all tunnel writers serialized through the durable outbox) and Phase 5 (device-side monotonic revision/generation enforcement on the `flexiagent` wire protocol).

---

## Phase 3b (Bounded Step 1): `tunnelEndpointReprovision.js` Outbox Intent & Queue Handoff

`backend/deviceLogic/tunnelEndpointReprovision.js` now migrates per-side intent construction and queue handoff to `DeviceDispatchOutbox` (`createDurableIntent` + `enqueueFromOutbox`) strictly behind the existing default-OFF flags (`brokerPreDispatchFenceEnabled === true && brokerOutboxRelayEnabled === true`):

- **Monotonic authoritative tunnel revision (`models/tunnels.js`)**:
  - Adds purely additive, backwards-compatible `Tunnels.dispatchRevision` (default `0`) and `Tunnels.endpointReprovision.revision` (default `null`).
  - `startReprovision` and `startRollback` atomically allocate `nextRevision = currentDispatchRevision + 1` in the single-document tunnel lock CAS (matching `0` / `null` / missing for legacy docs). `dispatchRevision` is never decremented or reset on pre-outbox lock restoration or tunnel slot deactivation/reactivation (`tunnels.js` / `TunnelsService.js`).
- **Immutable per-side intent & metadata-only Kue handoff**:
  - `buildSideOutboxIntent` derives frozen, allowlisted scalar metadata (`org`, `entityType: 'tunnel'`, `entityId`, `machineId`, `side`, `opId: operationId`, `revision`, `action`, and `intent` with mandatory `lifecycleGeneration`, `targetUsePrivateEndpoints`, `previousUsePrivateEndpoints`, `tunnelNum`, `encryptionMethod`, `trigger`) strictly from authoritative locked tunnel state.
  - Neither PSK material nor task payloads are constructed or persisted in outbox metadata or Kue jobs (`response: { method: 'fencedOutbox', data: {} }`).
- **Supersession & failure rollback safety**:
  - Pre-outbox errors (confirmed zero persisted outbox intents) restore the prior lock cleanly while keeping `dispatchRevision` burned.
  - Once a side's durable outbox intent is persisted (including post-insert supersession errors or `enqueueFromOutbox` failures), the tunnel lock is preserved (`pendingTunnelModification: true`, `partial_queue_failed`/`rollback_failed`, side marked `enqueue_uncertain`), ensuring subsequent `startRollback` allocates `revision + 1` and supersedes prior claimable intents on every persisted side without ever superseding `'ambiguous'` sync-barrier records.
- **Default-OFF legacy preservation**:
  - When either flag is `false` (default), the exact legacy task-preparation and `deviceQueues.addJob` path executes unchanged with zero outbox model loading or writes.

### Phase 3b Completion Integration (Blocker #1 Fix): Broker Fenced Outcomes → `tunnelEndpointReprovision`

`backend/broker/preDispatchFence.js` and `backend/deviceLogic/tunnelEndpointReprovision.js` now integrate durable, idempotent, token/revision/generation-scoped completion and failure/ambiguous outcome handling for fenced tunnel reprovision and rollback jobs:

- **Strict Outbox-CAS-first ordering (no premature commit)**:
  - `preDispatchFence.processFencedJob` ALWAYS executes the `dispatchToken`-guarded single-document outbox CAS (`{ opId, machineId, entityType, entityId, revision, status: 'dispatching', dispatchToken }`) **before** invoking the entity completion handler (`resolveCompletionHandler('tunnel')` → lazily loaded `tunnelEndpointReprovision.handleFencedDispatchOutcome`).
  - Side success (`outcome: 'completed'`) is invoked **only** if the `dispatchToken` CAS modified the outbox document (`modifiedCount > 0`). If the CAS misses (e.g., expired lease already recovered as `'ambiguous'` by `recoverExpiredDispatchLeases`), side completion is **never** invoked and the job fails closed (`alreadyFinalized = true`), projecting `'ambiguous'` safely if needed.
  - Pre-send non-stale failures (`'failed'`) and post-send / partial / lease-expiry ambiguity (`'ambiguous'`, `requiresSyncBarrier: true`) project sanitized side failures to `Tunnels` (`endpointReprovision.<side>.status = 'failed'`, `endpointReprovision.state = 'failed' | 'rollback_failed'`), keeping `pendingTunnelModification: true` and leaving `advancedOptions.usePrivateEndpoints` unchanged.
- **Token, revision, generation, action, and machine scoping**:
  - `handleFencedDispatchOutcome` requires authoritative proof (`dispatchToken` from winning outbox CAS or `outboxVerified: true` from verified durable outbox recovery/reconciliation) and strictly scopes `Tunnels` updates (`complete`, `markSideFailed`, and `tryCommitOperation`) by `operationId`, `dispatchRevision` + `endpointReprovision.revision`, `lifecycleGeneration` + `endpointReprovision.tunnelGeneration`, `action`, `side`, and `machineId`.
  - Relay-created replacement Kue jobs with a different `jobId` still converge cleanly via authoritative fence identity rather than legacy `jobId`-only matching.
  - Single-side completion and fast callbacks arriving during `'preparing'` / `'rollback_preparing'` update only that side without committing; `tryCommitOperation` commits `advancedOptions.usePrivateEndpoints` and clears `pendingTunnelModification: false` via single-document CAS only once both sides are satisfied and `state` is `'queued'` / `'rollback_queued'`.
  - Zero secret persistence: Kue payloads remain strictly metadata-only (`{ method: 'fencedOutbox', data: {} }`), `scrubQueueJobSecrets` is skipped on fenced callbacks, and all persisted errors are sanitized against hex/PEM/JWT secrets.
- **Duplicate Kue protection, atomic projection ownership CAS, & durable due-retry/escalation**:
  - Because `DeviceDispatchOutbox` and `Tunnels` are updated via sequential single-document MongoDB CAS operations (no cross-store 2PC), `DeviceDispatchOutbox` declares explicit completion projection fields (`completionAppliedAt`, `completionLastError`, `completionAttempts`, `nextCompletionRetryAt`, `completionState` in `'pending' | 'applied' | 'escalated'`, `completionClaimToken`, `completionLeaseExpiresAt`, `completionLeaseRecoveredAt`, `completionEscalatedAt`, `completionEscalationReason`) and compound indexes supporting durable due-retry scans, expired projection lease recovery, and escalated-row queries.
  - **Explicit projection contract (`applied` | `already-converged` | `rejected`)**: `tunnelEndpointReprovision.handleFencedDispatchOutcome` returns an explicit structured status (`applied` when `Tunnels` CAS projected the outcome, `already-converged` when post-CAS-miss verification proves the exact `(opId, revision, generation, action, side, machineId)` outcome is already durably reflected on `Tunnels`, or `rejected` on mismatched proof, scoping mismatch, non-reprovision action, or unprojected CAS miss while the tunnel side remains `queued`).
  - **Atomic per-row projection ownership & attempt-count CAS (`claimCompletionProjection`)**: before invoking any completion handler, `preDispatchFence.notifyCompletionOutcome` executes a single-document MongoDB `findOneAndUpdate` CAS that verifies `completionAppliedAt: null`, `completionEscalatedAt: null`, `completionState !== 'escalated'`, `completionAttempts < maxCompletionAttempts`, due `nextCompletionRetryAt`, and unheld/expired lease while atomically incrementing `completionAttempts` and acquiring a unique `completionClaimToken` + `completionLeaseExpiresAt`. Concurrent duplicates or sweep workers cannot double-project or exceed `maxCompletionAttempts`; post-handler applied/retry/escalation writes are strictly guarded by `completionClaimToken` so slow zombie workers cannot clobber a newer lease or applied state.
  - **Durable due-retry sweep, expired projection lease recovery, & persistent escalation (`processDueCompletionRetries` / `recoverExpiredCompletionLeases`)**: integrated into `runOutboxRelayCycle` and `OutboxRelayWorker` (strictly behind default-OFF `brokerPreDispatchFenceEnabled && brokerOutboxRelayEnabled`, with zero automatic server startup wiring). Recovers expired projection leases via token-guarded CAS (transitioning dead-worker leases directly to persistent `'escalated'` if `completionAttempts >= maxCompletionAttempts`, or releasing with bounded backoff if under cap), scans and claims terminal outbox rows (`'completed' | 'failed' | 'ambiguous'`) with `completionAppliedAt: null` and due `nextCompletionRetryAt` without requiring duplicate Kue deliveries, and persists explicit escalation (`completionState: 'escalated'`, `completionEscalatedAt`, `completionEscalationReason`, `nextCompletionRetryAt: null`) immediately upon cap exhaustion or non-retryable rejection.
  - Once projection proves `applied` or `already-converged`, `completionAppliedAt` and `completionState: 'applied'` are set (and lease/retry fields cleared) so subsequent sweeps and duplicate Kue deliveries short-circuit with zero socket sends, zero hydration, and zero `Tunnels` writes.
  - **Failed-state & out-of-order reconciliation (never commits failed ops)**: if one side fails or becomes `'ambiguous'` (moving `endpointReprovision.state` to `'failed'`, `'rollback_failed'`, or `'partial_queue_failed'`) while the other side reaches a terminal outbox outcome (`'completed' | 'failed' | 'ambiguous'`) without broker projection, `reconcileOperationFromQueue` also reconciles outstanding `'queued'` sides in failed states, projecting accurate side status and marking `completionAppliedAt` while strictly forbidding `tryCommitOperation` from ever committing a failed operation (`pendingTunnelModification: true`, `advancedOptions.usePrivateEndpoints` unchanged).

---

## Cutover Protocol Step 1 (Barrier Staging Only — NOT Release-Ready)

To address the remaining critical barrier where legacy unfenced Kue `tunnelEndpointReprovision` jobs could be delivered after a fenced rollback, Step 1 implements a **default-OFF** durable monotonic cutover barrier (`backend/models/dispatchCutoverState.js`, `backend/broker/cutoverGuard.js`) covering the exact scoped `tunnelEndpointReprovision` surface:

### Exact Coverage Inventory (Scoped vs Out-of-Scope)

1. **Scoped legacy producers (covered)**:
   - `backend/services/TunnelsService.js`: `tunnelsIdEndpointReprovisionPOST` → `tunnelEndpointReprovision.startReprovision`, `tunnelsIdEndpointReprovisionRollbackPOST` → `tunnelEndpointReprovision.startRollback`.
   - `backend/deviceLogic/tunnelEndpointReprovision.js`: `startReprovision` & `startRollback` (pre-lock admission check), `enqueueSideJob` (fail-closed pre-queue-save admission check immediately before `deviceQueues.addJob` for both `deviceA` and `deviceB`), `persistAndEnqueueSideOutbox` (fenced producer cutover admission check before outbox creation and queue handoff).
2. **Scoped broker consumers & malformed-fence guards (covered)**:
   - `backend/broker/broker.js`: `validateStartupCompatibility`, `deviceConnectionOpened` (ALWAYS loads durable cutover state and validates startup compatibility before `startQueue`, even when local `brokerCutoverGuardEnabled` is `false`), `deviceProcessor` (ensures startup compatibility is validated before admitting any job even when local flag is `false`, and enforces fail-closed legacy `tunnelEndpointReprovision` admission BEFORE first socket send AND before every subsequent task in `tasks`; permanent cutover rejections never re-queue to `inactive`).
   - `backend/broker/preDispatchFence.js`: hardened `isFencedJob` via `cutoverGuard.hasMalformedOrFencedIndicator` so malformed fences (`message.fence: null` / `undefined` own-property, `response.method === 'fencedOutbox'` missing `fence`, hybrid `fence` + `tasks`, primitive `fence`) ALWAYS route fail-closed into `processFencedJob` and never fall through to the legacy `tasks` loop; `processFencedJob` and `verifyPreSendFence` ALWAYS enforce `assertFencedConsumerAdmission` for scoped `tunnel` `reprovision`/`rollback` ops against durable cutover state.
   - `backend/expressserver.js` & `backend/bin/www`: UNCONDITIONAL startup gate calling `await broker.validateStartupCompatibility()` in `launch()` **before** starting ANY periodic job (`deviceStatus`, `deviceQueues`, `deviceSwVersion`, `deviceSwUpgrade`, `notifyUsers`, `appRules`, `applications`, `statusesInDb`, `releasePendingTunnels`, `componentReleasePoller`), before initializing `roleSelector.initializeSelector('websocketHandler')`, and before creating HTTP/HTTPS/WebSocket servers, registering `broker.deviceConnectionOpened` / close callbacks, or binding ports — even when local `brokerCutoverGuardEnabled` is `false`. `ExpressServer` stores `this.startupPromise = this.setupMiddleware()` and `bin/www` awaits it and exits non-zero on failure so no background tasks or listeners ever run on check/DB errors.
3. **Scoped callbacks & reconciliation (existing non-fenced guards verified)**:
   - `backend/deviceLogic/dispatcher.js` (`methods.tunnelEndpointReprovision`: `complete`, `error`, `remove`) and `backend/deviceLogic/tunnelEndpointReprovision.js` (`complete`, `error`, `remove`, `markSideFailed`, `tryCommitOperation`, `reconcileOperationFromQueue`): all legacy callbacks already enforce `withLegacyNonFencedFilter` (refusing to mutate tunnels with fenced `endpointReprovision.revision`) and reject `fencedOutbox: true` payloads; fenced outcomes go strictly through `handleFencedDispatchOutcome` with authoritative outbox receipt binding.
4. **Out-of-scope paths (explicitly NOT gated in Step 1)**:
   - Generic tunnel add/delete/modify (`backend/deviceLogic/tunnels.js`, `backend/services/TunnelsService.js`, `backend/services/PeersService.js`) and all other non-`tunnelEndpointReprovision` device job methods (`modify`, `sync`, `start`, `stop`, `vrrp`, etc.) remain unchanged.

### Safe Pre-Cutover Baseline Protocol, Durable Monotonic Marker & Hard Operational Gates

- **Feature gate & unconditional durable cutover check**: `brokerCutoverGuardEnabled` (`BROKER_CUTOVER_GUARD_ENABLED`, **default `false`**). Even when `false`, `expressserver.js`, `broker.js`, and `cutoverGuard.js` **always** load durable cutover state + durable monotonic marker (`DispatchCutoverMarker`) and perform startup compatibility before starting periodic tasks, binding listeners, or admitting any job:
  - **Fail closed on missing/uninitialized `DispatchCutoverState` (NEVER guess pristine legacy or cache absence)**: A fresh flag-OFF process cannot mechanically distinguish a truly pristine legacy database from an advanced `draining`/`fenced_only` deployment whose `dispatchCutoverState` (or cutover collections) was deleted or omitted during a backup restore. Therefore:
    - Missing `DispatchCutoverState` when `DispatchCutoverMarker` exists at `highestEpoch >= 1` fails closed (`CUTOVER_STATE_MISSING_AFTER_ADVANCE`).
    - Missing `DispatchCutoverState` when `DispatchCutoverMarker` exists at `highestEpoch === 0` fails closed (`CUTOVER_STATE_MISSING_AFTER_INIT`).
    - Missing `DispatchCutoverState` when `DispatchWorkerCapability` has any records for the scope fails closed (`CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS`).
    - Missing `DispatchCutoverState` when all cutover collections are empty **also fails closed** (`CUTOVER_BASELINE_UNINITIALIZED`) rather than guessing pristine legacy.
    - Missing `DispatchCutoverMarker` while `DispatchCutoverState` exists fails closed (`CUTOVER_MARKER_MISSING`), and restoring/downgrading `DispatchCutoverState` below `DispatchCutoverMarker` fails closed (`CUTOVER_MONOTONICITY_MARKER_VIOLATION`).
    - **No indefinite caching**: `ensureStartupCompatibilityValidated()` always re-reads durable `DispatchCutoverState` + `DispatchCutoverMarker` live (never caching an absent record or indefinitely caching a `legacy` verdict across post-startup deletion, restore, or cutover advance).
  - **Hard operational baseline initialization & separate manual recovery gate (preserving legacy safely)**: Before deploying guard-aware binaries onto an existing legacy cluster (even with `BROKER_CUTOVER_GUARD_ENABLED=false`), operators MUST execute the one-time explicit baseline initialization (`initializeCutoverState`), which ONLY creates the paired epoch-0 legacy baseline (`DispatchCutoverState` at `mode: 'legacy', epoch: 0` AND `DispatchCutoverMarker` at `highestMode: 'legacy', highestEpoch: 0, highestRank: 0, baselineInitialized: true`) when BOTH records are absent, in-process high-water marks have not advanced, and zero `DispatchWorkerCapability` records exist for the scope. It is idempotent ONLY when BOTH records already exist and form an intact epoch-0 `legacy` pair. Once this explicit durable `legacy (epoch 0)` baseline and matching marker exist, existing legacy operation runs identically with `BROKER_CUTOVER_GUARD_ENABLED=false`.
    - **MongoDB replica-set transaction required (majority write concern, fail-closed, NO fallback)**: `initializeCutoverState` executes BOTH baseline inserts (`DispatchCutoverState` and `DispatchCutoverMarker`) inside ONE MongoDB replica-set multi-document transaction/session (`readConcern: { level: 'snapshot' }`, `writeConcern: { w: 'majority' }`) with `{ session }` passed explicitly to both model operations on their shared `mainDB` connection, aborting the transaction on either write/commit failure (`CUTOVER_BASELINE_TXN_ABORTED`) so neither record can be stranded. If MongoDB replica-set transactions or sessions are unsupported/unavailable (e.g., standalone `mongod` without a replica set, missing `startSession()`, or mismatched model connections), `initializeCutoverState` fails closed (`CUTOVER_TRANSACTION_UNSUPPORTED` / `CUTOVER_TRANSACTION_UNAVAILABLE` / `CUTOVER_TRANSACTION_CONNECTION_MISMATCH`) and **NEVER** falls back to two non-transactional writes. Concurrent initializers racing on the unique `{ scope: 1 }` indexes (`WriteConflict` / `E11000`) abort cleanly and converge idempotently ONLY when an intact epoch-0 pair is committed.
    - **Strict fail-closed & NO self-heal on pre-existing partial/advanced state**: `initializeCutoverState` NEVER recreates a missing `DispatchCutoverMarker` from an existing `DispatchCutoverState` (whether advanced `draining`/`fenced_only` → `CUTOVER_MARKER_MISSING_AFTER_ADVANCE`, or `legacy (epoch 0)` after a pre-existing partial pair/deletion → `CUTOVER_MARKER_MISSING`), NEVER creates a missing `DispatchCutoverState` when `DispatchCutoverMarker` or `DispatchWorkerCapability` records already exist (`CUTOVER_STATE_MISSING_AFTER_INIT` / `CUTOVER_MONOTONICITY_MARKER_VIOLATION` / `CUTOVER_STATE_MISSING_WITH_WORKER_RECORDS`), and NEVER succeeds if state has already advanced (`CUTOVER_STATE_ALREADY_ADVANCED`). Startup continues to block in every broken/partial state.
    - **Separate manually authorized operational recovery gate**: Resolving any pre-existing partial pair, missing-marker, missing-state, or state/marker mismatch condition is intentionally NOT automated by `initializeCutoverState`. Operators MUST halt/quiesce broker workers, inspect MongoDB collections (`dispatchCutoverState`, `dispatchCutoverMarker`, `dispatchWorkerCapability`, `dispatchOutbox`, backup/oplog history) to establish the true highest cutover state/epoch and rule out partial restore or unauthorized deletion, obtain change-ticketed authorization, and run a separate audited recovery procedure before restarting the fleet.
  - **Honest whole-DB backup-restore boundary (hard operational gate)**: `DispatchCutoverMarker` catches deletion of `DispatchCutoverState` alone, deletion of `DispatchCutoverMarker` alone, deletion of both (fails closed as uninitialized), and partial restore/manual downgrade of `DispatchCutoverState` while `DispatchCutoverMarker` remains advanced. However, MongoDB **cannot** detect a coordinated full-database point-in-time restore of **both** `DispatchCutoverState` AND `DispatchCutoverMarker` (plus worker/outbox collections) back to an older snapshot taken when both were `legacy (epoch 0)`. Preventing full-DB rollback across a cutover boundary requires operational backup/restore policy controls and full fleet quiescence.
  - After durable cutover advances (`draining` or `fenced_only`), a fresh-process restart with local flag `false` (empty in-process high-water mark), any hidden flag reversal, or durable DB unavailability **fails closed** with zero periodic jobs started, zero listeners bound, and zero broker jobs/socket messages admitted.
- **Monotonic states & epoch (`DispatchCutoverState` + `DispatchCutoverMarker`)**: strictly forward-only `legacy (epoch 0)` → `draining (epoch >= 1)` → `fenced_only (epoch >= 2)`. Reverse transitions, skipping `draining`, decreasing `epoch`, or deleting either the cutover state or monotonic marker all fail closed. An in-process monotonic high-water mark plus unconditional live durable state+marker checks prevent both in-process and fresh-restart flag reversal (`BROKER_PRE_DISPATCH_FENCE_ENABLED=false`, `BROKER_OUTBOX_RELAY_ENABLED=false`, or `BROKER_CUTOVER_GUARD_ENABLED=false`) from falling back to legacy dispatch.
- **Explicit complete old+new worker inventory & independent operator evidence (NO automatic transition)**:
  - There is **NO automatic transition** to `draining` or `fenced_only`.
  - `assertAllWorkersSupportGuard` requires an explicit non-empty `expectedWorkerIds` inventory (never optional) and refuses missing expected workers, unexpected non-stopped workers outside the inventory, incompatible non-stopped workers (even with stale/expired heartbeats), empty fleets, or retired old workers still non-stopped in `DispatchWorkerCapability`.
  - `transitionToFencedOnly` (`draining -> fenced_only`) requires an explicit, complete, disjoint inventory of BOTH expected new guard-capable workers (`expectedWorkerIds`) AND expected old workers (`expectedOldWorkerIds`), plus per-worker independent operator evidence (`attestation.oldWorkerEvidence` with `verifiedRetired: true`, out-of-band `verificationMethod`, `evidenceRef`, and `verifiedAt`).
  - **Registry absence alone NEVER implies termination**: absence of an old worker from `DispatchWorkerCapability`, an empty Kue list, or an expired heartbeat/permit is explicitly rejected as evidence.
  - **Honest operational limitation — hard operational gate remains**: MongoDB **cannot** mechanically prove that operator-supplied retirement evidence is truthful or that no unregistered or SIGSTOP-paused pre-guard OS process still exists on an arbitrary host with an open Redis/WebSocket handle (`quiescenceGate.operatorEvidenceUnverifiableByDb: true`). MongoDB only records and structurally validates the operator-supplied inventory and evidence. Operators MUST perform actual out-of-band quiescence verification (host/process inventory, PM2/systemd/container termination across all hosts, and Kue drain) before invoking `transitionToFencedOnly`. **Cutover Step 1 is barrier staging only — NOT release-ready and NOT ready for a fleet-wide switch without actual quiescence.**

---

## Remaining Acceptance Gates (Phase 3 & Cutover NOT Yet Release-Ready)

1. **Hard operational baseline initialization, manual recovery, backup-restore, & old-worker quiescence gates (Step 2 live rollout runbook)**: existing legacy clusters MUST run on a MongoDB replica set supporting multi-document transactions with majority write concern and execute one-time explicit baseline initialization (`initializeCutoverState` atomically creating paired `DispatchCutoverState` + `DispatchCutoverMarker` at `legacy`/`epoch: 0` inside one replica-set transaction strictly from a clean pre-cutover state) before deploying guard-aware binaries; standalone MongoDB without replica-set transactions fails closed with no fallback; any pre-existing partial pair, missing marker/state, or state/marker mismatch fails closed with NO self-heal and requires a separate manually authorized, change-ticketed recovery runbook; backup/restore policies MUST forbid full-DB restores reverting both `DispatchCutoverState` and `DispatchCutoverMarker` across a cutover boundary; and local code cannot prove absence of unregistered/paused pre-guard OS processes — requiring out-of-band fleet termination verification, worker capability registration wiring (`registerWorkerCapability` lifecycle + explicit decommission to `status: 'stopped'`), and an audited admin CLI/runbook for `initializeCutoverState` → `transitionToDraining` → `transitionToFencedOnly`.
2. **Real MongoDB replica-set & Redis integration run**: execute `backend/tests/broker-outbox-relay.mongo.test.js` (`MONGO_OUTBOX_TEST_URL`) and `backend/tests/broker-cutover-guard.mongo.test.js` (`MONGO_CUTOVER_TEST_URL`, isolated non-default loopback scratch replica-set URI) against an isolated local MongoDB replica set + Redis instance.
3. **Remaining tunnel HTTP callers (Phase 3b step 2)**: migrate generic tunnel add/remove/modify callers (`tunnels.js` / `TunnelsService.js` / `PeersService.js`) under the feature gate and extend cutover scopes before full tunnel cutover.
4. **Sync, status reconciliation & server bootstrap wiring (Phase 4)**: wire `OutboxRelayWorker` lifecycle and `DispatchWorkerCapability` registration in `expressserver.js` and coordinate `'ambiguous'` sync barrier clearing with `deviceLogic/sync.js` and `deviceLogic/dispatcher.js` without regressing legacy sync.
5. **Device-side revision fencing (`flexiagent`, Phase 5)**: protocol extension, capability negotiation, and staged rollout with live edge verification to close the post-socket TOCTOU window (including paused workers after `socket.send` handoff).

---

## Stage 2: Scoped Legacy Replay Journal Broker Wiring (NOT Full Replay Fix Yet)

Stage 2 wires the Stage 1 insert-only MongoDB tombstone store (`backend/models/legacyReplayJournal.js`, `backend/broker/legacyReplayJournal.js`) into the scoped legacy `tunnelEndpointReprovision` broker path (`backend/broker/broker.js`, `backend/broker/utils.js`) and the direct `Connections.deviceSendMessage` pathway (`backend/websocket/Connections.js`) strictly behind a **default-OFF** flag:

- **Default-OFF explicit scoped feature flag**:
  - `brokerLegacyReplayJournalEnabled` (`BROKER_LEGACY_REPLAY_JOURNAL_ENABLED`, **default `false`**) in `backend/configs.js`, plus optional `brokerLegacyReplayJournalNamespace` (`BROKER_LEGACY_REPLAY_JOURNAL_NAMESPACE`, defaulting to `<environment>:<kuePrefix>`).
  - When `false`, existing legacy broker behavior is preserved unchanged with zero journal index checks, reads, or inserts.
  - Scope is strictly legacy `tunnelEndpointReprovision` broker jobs; fenced outbox jobs (`DeviceDispatchOutbox`) and non-scoped legacy methods (`modify`, `sync`, etc.) remain unchanged.
- **Fail-closed runtime unique index verification (`autoIndex: false`)**:
  - Because `legacyReplayJournalSchema` sets `autoIndex: false` and `autoCreate: false`, runtime NEVER auto-creates indexes.
  - `verifyLegacyReplayJournalUniqueIndex` inspects collection indexes read-only and **fails closed** at startup (`broker.validateStartupCompatibility` / `deviceConnectionOpened`), at scoped legacy job admission, and immediately before Task 1 journal insert if the non-partial, non-sparse unique compound index `{ deploymentNamespace: 1, kueJobId: 1 }` is missing/unverified or if ANY TTL index (`expireAfterSeconds`) exists on the collection.
- **Scoped legacy job admission (regardless of cutover epoch once enabled)**:
  - Before any socket send, Redis sequence write, or journal insert — and regardless of cutover epoch (`legacy` / `draining` / `fenced_only`) once `brokerLegacyReplayJournalEnabled` is enabled — broker admission verifies the unique index and performs a primary + majority tombstone read (`readLegacyReplayTombstone`).
  - Existing tombstones deny as duplicate (`LEGACY_REPLAY_TOMBSTONE_EXISTS`, `replayBlocked: true`, `ambiguous: true`, `requiresSyncBarrier: true`, `retrySafe: false`); read outages or missing index fail closed before any sends.
- **First-task actual socket-send boundary & direct `Connections.deviceSendMessage`**:
  - `Connections.deviceSendMessage` validates org ownership and live direct socket (`isSocketAlive`) FIRST (before invoking `beforeSocketSend`, before allocating `msgQueue`/timers, and before writing the Redis sequence key `redisClient.setex`).
  - Only after transport preflight proves the socket live, worker health checks pass, cutover admission passes, live socket is re-verified, and unique index is verified does Task 1 arm the journal (`journalArmed = true`) and attempt the insert-once `{ w: 'majority', j: true }` tombstone (`acquireLegacyReplayPermit`).
  - ONLY the confirmed first caller holding an authentic in-memory local permit (`isAuthenticLocalPermit`) proceeds past `beforeSocketSend` to re-verify live socket, write Redis `setex`, and call `socket.send(...)`. Duplicate (`E11000`) or unknown/lost-reply insert outcomes deny with zero Redis sequence writes and zero socket sends.
  - Tombstones are retained forever; full Kue `job.save()` is NEVER called on journal-enabled paths; no task bodies, PSKs/secrets, or raw DB error text are persisted in the journal or emitted in journal logs.
- **Pre-journal retryability vs post-arm quarantine & Tasks 2+ continuation**:
  - First-task proven pre-socket disconnect (`!isSocketAlive`) strictly BEFORE journal arming writes zero tombstone and zero Redis sequence and remains retryable (`job.state('inactive')` without `job.save()`).
  - Once `journalArmed` is set (immediately before the insert-once write), ANY subsequent failure (unknown insert outcome, post-insert socket drop before `socket.send`, worker heartbeat loss, `Send Timeout`, non-OK ACK, or Task 2 cutover rejection) **quarantines** (`ambiguous: true`, `requiresSyncBarrier: true`, `retrySafe: false`, `job.attempts(1)`, `job.failed()`, zero `job.save()`, tombstone retained forever).
  - Tasks 2+ are allowed ONLY for the original caller possessing the authentic in-memory local permit strictly after prior task ACK (`sentTaskCount === taskIndex - 1`, monotonic task index, never re-acquiring or replaying).

### Hard Operational Gate Before Enabling Stage 2

- **ALL old / pre-Stage-2 workers MUST be quiesced before enabling `BROKER_LEGACY_REPLAY_JOURNAL_ENABLED=true`**:
  - An old worker running without the Stage 2 replay journal ignores `legacyReplayJournal` tombstones and can still replay legacy Kue jobs concurrently or after a Stage 2 worker has armed/quarantined a job.
  - MongoDB cannot mechanically prove that no unregistered or paused old OS worker process remains attached to Redis/Kue. Operators MUST perform out-of-band fleet quiescence/termination of every old/non-journal worker AND provision and verify the unique `{ deploymentNamespace: 1, kueJobId: 1 }` index (with zero TTL indexes) on `legacyReplayJournal` before enabling the flag.

### Explicit Stage 2 Boundaries & Remaining Gaps (NOT Claiming Full Replay Fix Yet)

1. **Stage 3 runtime side effects & Kue secret scrubbing are NOT implemented yet**: Stage 2 intentionally omits automated recovery/reconciliation side effects and Kue payload scrubbing on journal-denied/quarantined jobs (separate Stage 3). A local recovery record/reservation/arm/retire transaction API now exists for review, but it is not wired into any send path and does not implement Kue scrubbing or recovery completion.
2. **Offline-only verification in Stage 2**: Stage 2 broker wiring tests run offline with deterministic in-memory stores and mocked Redis/WebSocket transport (no live MongoDB/Redis/device); end-to-end isolated loopback MongoDB replica-set + Redis integration tests for Stage 2 broker wiring remain to be executed separately.
3. **Post-socket / wire-level TOCTOU**: as with Phase 1–3, closing post-socket replay/reordering requires Phase 5 `flexiagent` device-side revision enforcement.
4. **Scope boundary**: Stage 2 covers legacy `tunnelEndpointReprovision` jobs only; other legacy job methods remain out of scope.

### Stage 3 Step A/B: Recovery Record and Reservation Transaction API (Flag-Gated at Runtime)

- `backend/models/legacyReplayRecovery.js` defines a separate, strict, metadata-only recovery record with unique `{ deploymentNamespace, kueJobId }` identity, immutable operation binding, fixed lifecycle/disposition/cleanup enums, and a version field for future compare-and-set transitions. It has no TTL, automatic index creation, recovery transitions, or Kue cleanup behavior.
- The model intentionally has no schema-level write concern. Mongoose applies a schema `writeConcern` to transactional updates, which makes Mongo reject them with code 72 inside a multi-statement transaction. Non-transactional reserve/retire/hold pass `{ w: 'majority', j: true }` explicitly; arm runs a majority+j transaction whose per-operation writes omit write concern, while the transaction itself carries majority+j for commit. `permitMintedAt` is a nullable one-time marker set by the recovery permit mint CAS; it is not a send authorization by itself.
- `backend/broker/legacyReplayRecovery.js` adds `reserveLegacyReplayRecovery` (insert-only reservation with duplicate/unknown handling), `armLegacyReplayRecovery` (one transaction that inserts the journal `claimed` tombstone and CAS-moves the reservation `reserved` v0 to `armed` v1), `retireLegacyReplayRecovery` (CAS-only for `reserved` records), `holdLegacyReplayRecovery` (CAS-only manual-review hold for `armed` records with `permitMintedAt: null`), `readLegacyReplayRecovery` (read-only projection for duplicate/unknown reconciliation), and `buildLegacyReplayRecoveryIdentity` (read-only mapping from a scoped legacy job response to the recovery binding). A held record is denied future permit preparation. Holding is not permit revocation: already-minted permits are unaffected. `backend/broker/legacyReplayRecoveryPermit.js` adds `prepareLegacyReplayRecoveryPermit`, which performs reserve -> arm -> one-time mint without sending. `backend/broker/legacyReplayJournal.js` adds `mintLegacyReplayPermitForCommittedClaim`, which requires a primary-majority journal tombstone owned by the caller and CASes `permitMintedAt` with majority+j before minting one local permit. The coordinator is now selectable at the Task 1 send gate behind the new default-OFF flag; the individual APIs remain otherwise unwired.
- **Integration gate:** `broker.js` now selects `prepareLegacyReplayRecoveryPermit` at Task 1 only when both `brokerLegacyReplayJournalEnabled` and the new default-OFF `brokerLegacyReplayRecoveryEnabled` are true; otherwise it calls the existing `acquireLegacyReplayPermit` path unchanged. The recovery path builds the job identity, performs reserve -> arm -> one-time mint, and still requires `isAuthenticLocalPermit` before any send. The flag is strictly OFF by default and no production flag was enabled. Unknown commit results are returned as explicit `unknown` and must be reconciled by reading the record; they are never treated as success or failure.
- **Index prerequisite:** `autoIndex: false` remains, and schema write concern no longer governs index creation. Provision the unique `{ deploymentNamespace: 1, kueJobId: 1 }` recovery index explicitly (for example with `createIndex` and majority+j), verify it before first reserve, and keep TTL indexes out. This applies to bootstrap/runbooks, not to runtime index creation. `ensureLegacyReplayRecoveryIndex({ recoveryStore })` provisions this exact index with explicit majority+j and re-verifies it; reserve/arm/retire/hold still verify the index read-only.
- **Remaining Stage 3 gaps:** Kue secret scrubbing and post-projection cleanup are still not implemented; only `reserved` records can be retired through the current API; armed transitions other than the manual-review hold, dispositions other than `manual_review`, `cleanupProgress`, and recovery completion have no writers; and no production caller reconciles or completes a recovery. Stage 2 behavior and all feature flags remain unchanged/default OFF. Operational preconditions, quiescence evidence, and rollback are documented in `docs/legacy-replay-recovery-runbook.md`.
