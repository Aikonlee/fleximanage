# NetFlow exporter operations

## Current status

Default OFF. Management wiring is present, but the scheduler starts only when
`NETFLOW_ENABLED=true`. Its tick interval is `NETFLOW_RECONCILE_PERIOD`
(default 60000 ms) and its lease is 110000 ms. It fetches an advertisement
per tick with `get-device-info`; disconnect implicitly invalidates that
advertisement. The compiled allowlist in `backend/netflow/acceptedBuilds.js` is
empty, so enable requests return HTTP 409 `EXPORT_UNAVAILABLE`. No lab evidence
has been collected for this package.

The scheduler intentionally does not create a Kue `netflow.reconcile` job.
Reconcile intent is durable in `netflowSettings`; a task-free device-queue job
breaks sync bookkeeping, while a task-bearing job would send
`netflow.configure` twice.

## Open lab checklist and promotion

For each exact agent build, VPP build and NetFlow version, archive the build
identifiers, timestamped task replies and packet captures with the review.

- [ ] Verify authenticated contract 1 advertisement, disconnect invalidation
  and rejection of unsupported versions and builds.
- [ ] Capture traffic at the intended collector. Verify version, destination,
  decoded records and isolation across organizations and devices.
- [ ] Compare effective read-back with every enable field. Exercise stale
  revisions, conflicting replays, identical retries and later renewals.
- [ ] Verify packet silence after disable, expiry, clock loss and reboot.
  Check management restart with a fresh session and renewed lease.
- [ ] Rehearse downgrade and confirm export stays stopped after agent reboot.

After review, add only the proven `{agentBuild, vppBuild, version}` tuple as a
frozen entry in the compiled list, rerun tests and deploy through release
review. Startup integration and enablement remain separate work.

## Expected behavior once wired

Rebuild work after restart. Reconcile pending, failed and enabled rows every
60 seconds. Supply only fresh authenticated advertisements and invalidate them
on disconnect. Treat elapsed enabled leases as pending until read-back confirms
renewal. A stored observation alone cannot establish live export.

Enable requires synchronized clocks and a future lease of at most 120 seconds.
The library defaults to 60 seconds. Allow scheduling and transport margin when
choosing a renewal interval. Without renewal the agent must stop at expiry.
Clock loss and reboot must also stop export until a valid renewal.

## Disable and rollback

1. While the build pair is still accepted, request disable at a newer revision
   on a contract 1 session. Verify read-back has the same contract and revision,
   enabled false and a null lease. Confirm packet silence.
2. If confirmation is unavailable, prevent renewals, wait out the last possible
   lease and verify silence before downgrade.
3. Turn the feature OFF across processes, drain jobs, stop the collector and
   remove bindings. Revert UI, API and worker as needed. Verify silence across
   reboot before reverting the agent.
4. Restore changed grants from snapshot. Preserve settings and revisions,
   retain history TTL and require disposal approval before dropping data.
