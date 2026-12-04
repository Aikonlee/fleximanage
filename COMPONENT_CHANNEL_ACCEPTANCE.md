# Component channel acceptance (development only)

## Gate 1 — read-only signed APT verifier: prototype pass

`backend/deviceLogic/component-release/verify_component.py` pins the repository, package, architecture, component revision, SHA-256 and signing fingerprint. The independently supplied public keyring is at `backend/deviceLogic/component-release/pinned-release-key.gpg`. Offline Python verifier tests: 12 passed. The Node adapter validates exact output and bounds the subprocess. No production polling has been deployed.

## Gate 2 — isolated control plane: development tests pass, production acceptance pending

The candidate has its own Mongoose collection on the application's main DB connection. Registration requires the pinned signed candidate and an explicit UUID allowlist; it starts paused. Scheduling, status changes and a single compare-and-set lease append audit entries. A lease returns `dispatchAllowed: false`. The new admin-only API is mounted after JWT authentication; there is no dispatch or lease endpoint. The existing whole-device target, upgrade scheduler and execution path remain unchanged.

Isolated checks performed against disposable Mongo at **127.0.0.1:27981** (never the deployed Mongo listener): one real Mongo lease-race test passed; eight HTTP dispatch-level tests passed, including one admin HTTP→service→real Mongo persistence test. The JWT identity in HTTP tests is mocked; the existing `verifyAdmin` middleware is real. The HTTP persistence test uses a fixed verifier stub, **not** a real GPG/APT invocation. Separately, 53 route/service/adapter Jest unit tests and 12 Python verifier offline tests passed. New JavaScript files passed ESLint; `git diff --check` passed. The temporary Mongo container was stopped after tests.

The trusted `dev` checkout started from `88e924ce`; before this change, all 344 tracked backend files existed in the deployed tree, and 343 were byte-identical. `backend/expressserver.js` differs solely due to this uncommitted development patch; the new candidate files have not been copied to the deployed tree. No production service, Mongo/Redis data, device jobs, or version target was changed. No branch, commit, push or deployment has been made.

**Unclosed gates:** review the final complete diff and run baseline-aware full regression; exercise real authentication and signed release verification together in an isolated integration environment; define release rotation/re-pinning, durable audit retention, and API error/rate-limit policy. Gate 2 is not permission to dispatch.

## Gate 3 — device-side executor: offline prototype only

An offline activation/rollback prototype is committed on flexiEdge `main` as `debian13/scripts/component-activation.py` with `test-component-activation.py`; `debian13/scripts/build-agent-deb.py` is the path authority. A working copy is kept at `/home/ubuntu/flexiedge-component-activation/`. It is not wired to any device.

Implemented and tested against synthetic packages in disposable `/tmp` roots: hard refusal of any root other than a private `/tmp/<work>/<root>`; exact pinned package SHA-256 and control/component identity; a required external signature attestation (the prototype does **not** implement device-side GPG verification); strict `.deb`/tar parsing with duplicate, traversal, symlink and unexpected-entry rejection; staging of only the builder's allowlist; per-file atomic replacement with hash verification; snapshot of bytes, mode, ownership and timestamps; automatic restore on injected failure; executable rollback with backup-hash checks and baseline verification; idempotent re-activation/rollback; refusal of incomplete or tampered transaction state.

Tests: 11 passed, 1 skipped (default-ACL regression needs `setfacl`, absent on this host). Two review findings were fixed with regressions: rollback preflight no longer applies an aggregate size cap, and inherited default-ACL xattrs are stripped from replacement inodes.

Not implemented, and required before any appliance use: device-side signature verification and keyring handling; crash/reboot recovery from `applying`/`restoring` states; a real service stop/start and health-gate protocol (the prototype deliberately never restarts services); real-package activation on a device; and rollback rehearsal on the actual package. Do not treat this as install permission.

## Gate 4 — rollback and failure-case acceptance: pending

Run a separately authorized canary rollback→baseline hash/state→reapply sequence, then mixed-version, offline, expired signature and duplicate-job tests. Prior short smoke tests do not prove rollback or long-term soak.

## Gate 5 — automatic dispatch: disabled

`automaticDeviceUpgradeEnabled` remains forced off in the deployed configuration. Do not enable installation, automatic dispatch, `production_ready=true`, or change the whole-device target without explicit scoped approval.
