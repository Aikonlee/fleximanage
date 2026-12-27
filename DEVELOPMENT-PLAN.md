# flexiManage development plan

**Status** ACTIVE

**Baseline** flexiManage dev `08a2d00b` plus accepted local commits `1c4dd592` (Jobs), `32c2b2b9` (Host OS Upgrade UI) and `08f9329f` (Network Healing status). The feature-status package is pending acceptance.

## Phase 0 — Truthfulness and menu closure

- Jobs and Host OS Upgrade UI are source complete. Live Kue verification for Jobs and live verification of the upgrade UI remain pending.
- Network Healing status is source complete. Packet Trace now has an accurate placeholder.
- Link Monitors wording reflects current behavior. End-to-end verification of live probes is pending.
- Maintain the [feature status registry](FEATURE-STATUS.md) and complete the menu acceptance matrix.

## Phase 1 — Parity

- Verify Device Templates apply and rollback end to end. Implementation is already on dev.
- Complete the onboarding wizard and VLAN, LTE, WiFi and PPPoE interfaces.
- Cover lifecycle operations for App Store, Remote Worker VPN and ntopng.
- Close gaps in QBR/DIA, HA/VRRP, BGP, NAT traversal and QoS.

## Phase 2 — Differentiation

Add NetFlow, network analytics, VRF segmentation, Linux application diversion and healing automation. Improve platform scalability.

## Per-package workflow

An external agent works in a detached worktree. Hermes reviews the changes. Run targeted tests, lint and build before `fleximanage-dev` commits locally. Publish only to an authorized existing ref. No production deployment.

## Acceptance gate

Record evidence for the model/API, UI, job/agent handling, read-back, persistence across restarts, upgrade and rollback, negative tests, RBAC and tenant isolation, telemetry and documentation.
