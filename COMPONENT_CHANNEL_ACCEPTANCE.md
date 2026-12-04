# Component channel acceptance (development only)

## Gate 1 — read-only signed APT verifier: live verification passes

The self-owned component contract is committed on flexiEdge `main` at `2a3411846ef85eed792c9875b81dc119b32b8a25`. The signed APT verifier passes against the live repository from this tree after the User-Agent patch `658ccf7dfcbcd74706fe1b0bf45e3e35884276cb`. All 13 offline Python verifier tests passed.

`backend/deviceLogic/component-release/verify_component.py` pins the repository, package, architecture, component revision, SHA-256 and signing fingerprint. The independently supplied public keyring is at `backend/deviceLogic/component-release/pinned-release-key.gpg`. The Node adapter validates exact output and bounds the subprocess.

## Gate 2 — admin control plane: source deployed, production acceptance pending

The candidate has its own Mongoose collection on the application's main DB connection. Registration requires the pinned signed candidate and an explicit UUID allowlist; it starts paused. Scheduling, status changes and a single compare-and-set lease append audit entries. A lease returns `dispatchAllowed: false`. The new admin-only API is mounted after JWT authentication; there is no dispatch or lease endpoint. The existing whole-device target, upgrade scheduler and execution path remain unchanged.

Isolated checks against disposable Mongo at **127.0.0.1:27981** passed one real Mongo lease-race test and eight HTTP dispatch-level tests, including one admin HTTP→service→real Mongo persistence test. The HTTP tests mock the JWT identity and use the existing `verifyAdmin` middleware. The persistence test uses a fixed verifier stub. Separately, 53 route/service/adapter Jest unit tests passed. New JavaScript files passed ESLint, and `git diff --check` passed. The temporary Mongo container was stopped after tests.

The admin control-plane source is deployed at `365627e5`. Component polling, component scheduler execution and component job dispatch are inactive. No production data changes were made.

At `365627e5`, the local regression run passed all 98 suites and all 1,482 tests. GitHub Validation succeeded for that commit.

**Unclosed gates.** Exercise real authentication and GPG-backed signed release verification together through the admin HTTP API in an isolated environment. Define release rotation and re-pinning, durable audit retention, and API error and rate-limit policy. Gate 2 is not permission to dispatch.

## Gate 3 — device-side executor: simulated process-exit recovery tested offline

An offline activation/rollback prototype is committed on flexiEdge `main` as `debian13/scripts/component-activation.py` with `test-component-activation.py`; `debian13/scripts/build-agent-deb.py` is the path authority. It is not wired to any device.

Implemented and tested against synthetic packages in disposable `/tmp` roots: hard refusal of any root other than a private `/tmp/<work>/<root>`; exact pinned package SHA-256 and control/component identity; a required external signature attestation (the prototype does **not** implement device-side GPG verification); strict `.deb`/tar parsing with duplicate, traversal, symlink and unexpected-entry rejection; staging of only the builder's allowlist; per-file atomic replacement with hash verification; snapshot of bytes, mode, ownership and timestamps; automatic restore on injected failure; executable rollback with backup-hash checks and baseline verification; idempotent re-activation/rollback; refusal of incomplete or tampered transaction state.

Recovery from the `applying` and `restoring` states is committed on flexiEdge `main` at `0ceb5cdcf1ddcda4cbc4f600d89b91a2c1a499a9`. Recovery tests simulated interruption by process exit in disposable `/tmp` roots. Durability across reboot or power loss remains untested. Of 21 tests, 20 passed and 1 skipped (the default-ACL regression requires `setfacl`). Rollback preflight no longer applies an aggregate size cap, and inherited default-ACL xattrs are stripped from replacement inodes.

Device-side GPG verification and keyring handling, real-package installation on a device, service stop/start and health verification, and actual rollback on a device remain outstanding. Gate 3 provides no install permission.

## Gate 4 — rollback and failure-case acceptance: pending

Canaries X-1, X-2 and X-3 passed the short smoke tests. Later, all three tunnels went down transiently and recovered without intervention. A long soak and an exercised rollback are still pending.

Run a separately authorized canary rollback→baseline hash/state→reapply sequence, then mixed-version, offline, expired signature and duplicate-job tests.

## Gate 5 — automatic dispatch: disabled

`automaticDeviceUpgradeEnabled` remains forced off in the deployed configuration. Do not enable installation, automatic dispatch, `production_ready=true`, or change the whole-device target without explicit scoped approval.
