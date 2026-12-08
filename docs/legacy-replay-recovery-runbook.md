# Legacy Replay Recovery Runbook (Local Candidate / Gated)

Scope: legacy Kue jobs whose response method is `tunnelEndpointReprovision`, using the
insert-only replay journal plus the versioned recovery record. All new behavior is
default OFF. This runbook does not authorize a production change.

## Invariants

- Do not enable the recovery path until the journal and recovery unique indexes exist.
- Do not scrub Kue `job.data` while any old worker can replay or rewrite it.
- A recovery record is evidence, not a send authorization.
- A permit is minted at most once from a committed journal tombstone and an `armed`
  recovery record; `permitMintedAt` is not a capability by itself.
- A `held` record denies future permit preparation. Holding does not revoke an
  already-minted permit.
- Never delete recovery records or replay tombstones to "clean up". There is no TTL.

## Preconditions

1. The candidate commit is locally reviewed and green on the targeted suites and the
   isolated replica-set suite. Deployment is a separate authorization.
2. MongoDB is a replica set; the journal and recovery collections are on the main DB.
3. Provision the indexes explicitly with majority+j, then verify read-only:
   - journal: `uniq_deploymentNamespace_kueJobId`
   - recovery: `uniq_deploymentNamespace_kueJobId`
   Neither index has a TTL or partial filter.
4. Both feature flags are OFF:
   - `BROKER_LEGACY_REPLAY_JOURNAL_ENABLED`
   - `BROKER_LEGACY_REPLAY_RECOVERY_ENABLED`

   With every broker feature flag OFF, startup deliberately skips cutover/marker/worker
   validation and does not require a durable cutover baseline. Before enabling any broker
   flag, initialize the durable cutover baseline explicitly and verify it; do not expect a
   flags-OFF deploy to create it.

   The dispatch/outbox/cutover models now set `autoIndex: false` and `autoCreate: false` so the flag-OFF startup path cannot create collections or indexes. Before enabling any of those separate features, provision their declared indexes explicitly in a reviewed bootstrap step; do not rely on Mongoose auto-index.

## Old-worker quiescence evidence

The recovery path must not be enabled while a pre-journal worker can still send. Collect
and retain all of the following before enabling:

- `attested: true` and a non-empty `attestedBy` plus `attestationTicket`.
- `oldWorkersTerminatedConfirmed: true` and `kueDrainVerifiedConfirmed: true`.
- An explicit disjoint inventory in `expected_new_worker_ids` and
  `expected_old_worker_ids`, with per-old-worker termination evidence.
- `draining_epoch` greater than 0 and strictly less than the current cutover epoch.
- A valid `attested_at` timestamp.
- `operatorEvidenceUnverifiableByDb` must be `true`; the database cannot prove process
  termination by itself.

Empty Kue lists are not quiescence proof. A heartbeat timeout is not proof. Keep the
evidence ticket with the change record.

## Enable order (after separate authorization)

1. Start with the journal flag ON and the recovery flag OFF. Run one canary scoped job
   on an isolated environment; confirm one journal tombstone and no duplicate send.
2. Only after the quiescence evidence is valid, turn the recovery flag ON for the
   canary. Confirm the first job performs reserve -> arm -> one-time mint and sends
   exactly once.
3. If reconciliation is ambiguous, use `holdLegacyReplayRecovery` only while the record
   is `armed` and `permitMintedAt` is null. A held record is for manual review and
   denies future permit preparation. If a permit was already minted, hold is denied;
   use the existing incident/reconciliation process instead of deleting evidence.
4. Keep flags OFF for all other environments until each has its own quiescence
   evidence and authorization.

## Kue `job.data` handling

- Do not call `job.save()` or write `job.data` from the recovery path.
- Do not scrub, rewrite, or remove the Kue job while old workers can still replay it.
  The durable journal/recovery layer blocks replay; the secret-bearing job data is
  retained until a separately reviewed cleanup exists.
- Only `reserved` records can be retired through the current API. `armed`, `held`, and
  post-cleanup retirement semantics are not implemented.

## Read-only checks

Use primary/majority reads. Do not update or delete during verification.

```js
db.legacyReplayJournal.getIndexes()
db.legacyReplayRecovery.getIndexes()
db.legacyReplayRecovery.aggregate([
  { $group: { _id: { status: '$status', disposition: '$disposition' }, count: { $sum: 1 } } }
])
db.legacyReplayRecovery.find({ permitMintedAt: { $ne: null } }, {
  deploymentNamespace: 1, kueJobId: 1, status: 1, disposition: 1,
  cleanupProgress: 1, permitMintedAt: 1, version: 1
}).limit(20)
```

## Rollback

- Turn both flags OFF. Do not drop indexes or delete recovery/journal records.
- A record left `held` remains held; a record left `armed` remains armed but cannot send
  without a valid permit path. Investigate before re-enabling.
- Preserve logs, attestation tickets, and the exact commit/deployed build identity.

## Remaining gaps

- No automated Kue `job.data` scrub or post-projection cleanup.
- No writer for `cleanupProgress`, recovery completion, or armed retirement.
- No production caller reconciles unknown outcomes or completes a held record.
- The runtime recovery path is flag-gated and tested offline; live activation remains a
  separate authorization and operational step.
