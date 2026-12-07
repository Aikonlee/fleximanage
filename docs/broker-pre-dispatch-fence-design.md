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
2. **Pre-dispatch CAS fencing (Stale & duplicate Kue jobs never call `deviceSendMessage`)**:
   - Before any WebSocket send, the broker validates the metadata-only fence envelope and executes a MongoDB CAS transition (`status: { $in: ['pending_enqueue', 'queued'] }` -> `'dispatching'` with a unique `dispatchToken`) bounded by revision checks:
     - **Pre-claim check**: rejects if any higher `revision` exists for `(entityType, entityId, machineId)` or if the authoritative revision provider disagrees.
     - **Atomic single-document CAS**: guarantees at most one broker execution can claim a given `(opId, machineId, revision)` — concurrent or sequential duplicate Kue deliveries lose the CAS and short-circuit without calling `deviceSendMessage`.
     - **Post-claim re-check**: re-checks for a concurrently inserted higher `revision` after acquiring `'dispatching'`, closing the window between pre-check and CAS; if superseded, transitions to `'stale_rejected'` via `dispatchToken` CAS and aborts before `deviceSendMessage`.
   - Stale or duplicate jobs resolve cleanly as fenced no-ops so they never retry or wedge the concurrency-1 device queue.
3. **Token-guarded finalization**:
   - Completion (`'completed'`), failure (`'failed'`), or pre-socket release (`'queued'` only on `'Socket Connection Error'`, where `Connections.deviceSendMessage` guarantees nothing was written to the socket) require matching `{ opId, machineId, status: 'dispatching', dispatchToken }`.

### What Phase 1 Cannot Guarantee Alone

- **No cross-store atomicity** between MongoDB CAS and the network write in `socket.send(...)`: if the broker crashes immediately after `socket.send(...)` and before updating MongoDB to `'completed'`, the outbox remains `'dispatching'` until lease expiry/reconciliation; the outcome on the device is uncertain.
- **No post-socket fencing** once bytes are handed to the WebSocket/TCP stack (see below).

---

## In-Memory-Only PSK Hydration & Metadata-Only Kue Payloads

Previously, tunnel jobs embedded raw IPsec PSKs (`crypto-key`, `integr-key` derived from `tunnelKeys.key1..key4`) directly inside Kue job payloads persisted in Redis, requiring best-effort post-hoc scrubbing.

Phase 1 eliminates PSKs from Redis/Kue entirely for fenced jobs:

1. **Metadata-only Kue payload**:
   - Kue receives only a small reference envelope:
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
   - `assertMetadataOnlyPayload()` fails closed on both enqueue and broker receipt if any secret-bearing key (`crypto-key`, `integr-key`, `key1`–`key4`, `tunnelKeys`, `preshared-key`, `secret`, `token`, `password`, etc.) or pre-rendered `tasks` array is present.
2. **Broker memory-only hydration**:
   - Only **after** the MongoDB pre-dispatch CAS succeeds does the broker invoke the entity hydrator to read authoritative secrets (e.g., `tunnelKeys`) from MongoDB into ephemeral local variables and construct the device task list in process memory.
   - The broker **never** writes hydrated tasks onto `job.data`, never calls `job.set()` / `job.save()` with hydrated payloads, and clears local task references in a `finally` block after `devUtils.sendMsg` completes or fails.
   - Structured logging in `backend/logging/logging.js` continues to pass through `backend/utils/redact.js`, which masks `cryptokey`, `integrkey`, `tunnelkey`, `presharedkey`, and `key1`–`key4`.

---

## Device-Side Revision Support Needed for Post-Socket Stale Commands

The broker pre-dispatch fence stops stale and duplicate commands **strictly before `connections.deviceSendMessage` / `socket.send(...)`**. Once a message crosses the socket boundary, the broker cannot recall in-flight frames. Stale post-socket application can still occur in scenarios such as:

- A broker sends revision `N` to a half-open socket, stalls/crashes, a newer revision `N+1` is dispatched over a newly established socket (or on another broker host), and delayed packets or buffered commands from revision `N` are processed out of order on the edge device.
- A command times out at the broker (`Send Timeout`), causing uncertainty while the agent still applies the command after a transient stall.

Achieving true end-to-end fencing after socket handoff requires **future `flexiagent` (device-side) protocol support**:

1. **Envelope metadata on wire**: carry `{ entityType, entityId, revision, opId }` (or a monotonic per-entity/per-device config epoch) alongside `msg` in the WebSocket command frame.
2. **Monotonic revision guard on device**: persist the highest applied `revision` per managed entity (or device config epoch) locally on the agent and reject/no-op any command with `revision < lastAppliedRevision` (and return idempotent success for exact `opId` replay).
3. **Versioned capability negotiation**: advertise revision-fence capability in the agent registration/connect handshake so flexiManage can enforce strict post-socket fencing once supported agents are deployed, while degrading cleanly and explicitly for legacy agents.

Until device-side revision support exists, post-socket stale/uncertain deliveries must be reconciled via explicit desired-state convergence rather than blind command replay.

---

## Remaining Acceptance Gates (Post-Phase 1)

Phase 1 intentionally stops at the isolated, feature-gated contract and broker pre-dispatch fence. Subsequent phases require:

1. **Outbox relay / reaper worker**: durable background poller for `'pending_enqueue'` retry and expired `'dispatching'` lease reconciliation.
2. **Real MongoDB replica-set integration tests**: exercising unique index enforcement and concurrent CAS races against an isolated MongoDB instance (not only the in-memory CAS harness).
3. **Production hydrator & caller migration**: wiring tunnel reprovision/tunnel mutations to emit durable outbox intents and hydrate PSKs via `prepareTunnelAddJob` / `prepareTunnelRemoveJob` under the feature gate.
4. **Sync & status reconciliation integration**: coordinating fenced outbox completion with `deviceLogic/sync.js` and dispatcher callbacks without regressing legacy sync.
5. **Device-side revision fencing (`flexiagent`)**: protocol extension, capability negotiation, and staged rollout with live edge verification.
