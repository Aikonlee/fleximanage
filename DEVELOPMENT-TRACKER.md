# flexiManage development tracker

Updated: 2026-12-27 (UTC)
Baseline: `origin/dev` at `5db46acd`

This file is the execution queue for the autonomous development loop. Each run must read this file first, pick the first `todo` package, and update status/commit/evidence after acceptance. The feature truth source remains [FEATURE-STATUS.md](FEATURE-STATUS.md); the plan remains [DEVELOPMENT-PLAN.md](DEVELOPMENT-PLAN.md).

Status keys: `done` | `in_progress` | `todo` | `needs_human_or_lab` | `blocked`.

| ID | Package | Status | Commit / evidence | Next action |
| --- | --- | --- | --- | --- |
| P0-1 | Jobs page | done | `1c4dd592`; 6 frontend tests; run `52093008200` CI success after dependency fix | Live Kue/job verification remains lab-only |
| P0-2 | Host OS Upgrade UI | done | `32c2b2b9`; 4 frontend tests | Live OS upgrade remains lab-only |
| P0-3 | Network Healing status page | done | `08f9329f`; 4 frontend tests | Observed state only; no AI policy controls |
| P0-4 | Feature status and truthful wording | done | `1cc5edeb`; docs + build checks | Keep updated after every package |
| P0-5 | Axios audit remediation | done | `5e0032b1`; backend/frontend audit 0; CI `52093008200` success | None |
| P1-1 | Getting Started checklist | done | `9e51f52f`; 6 frontend tests; docs `5b8e9ee9`; CI jobs success | Full enrollment E2E remains lab-only |
| P1-2 | VLAN 802.1Q sub-interface UI | done | `d954d3aa`; Add/Delete VLAN UI in DeviceInfo + VlanSubinterfaceDialog; 13 tests in DeviceInfo.interfaces.test.jsx (4 new), full frontend 146 passed, lint/build clean | Device apply/read-back remains lab-only; LTE/WiFi/PPPoE UIs still open |
| P1-3 | Link Monitors end-to-end probe acceptance | needs_human_or_lab | Management UI and agent handlers exist; live probe evidence missing | Requires isolated lab device verification; do not fake |
| P1-4 | App Store ntopng lifecycle | done | `d36e38bf`; backend `com.flexiwan.monitorntop` handler (config validation, interface mapping, install/config/uninstall tasks, secret stripping); 22 new tests, 31 targeted tests pass, eslint clean | Config UI for ntopng fields and live install/config/remove lifecycle remain open/lab-only |
| P1-5 | QBR/DIA measurement acceptance | needs_human_or_lab | Link-quality policy exists; no QBR/DIA lab evidence | Evidence capture on lab topology |
| P1-6 | HA/VRRP, BGP, NAT traversal, QoS acceptance | needs_human_or_lab | Code exists; lab evidence missing | Requires isolated lab tests; no production mutation |
| P2-1a | NetFlow settings model + gated GET/PUT API | done | `5314fdec`; default-OFF `netflowEnabled` gate (every route 404 while OFF), `netflowSettings` model, `/api/netflow/devices/:deviceId/settings` GET/PUT with JWT/permission bits (get=1, put=4), authoritative org/group lookup, netflow permission masks (viewers 1, managers 5), idempotent `1796100000000-add_netflow_permissions.js` backfill; 23 targeted tests pass, neighboring authz/routing/migration suites 19 pass, eslint clean; enabling returns 409 EXPORT_UNAVAILABLE (accepted capability allowlist empty until P2-1d) — note controller/router mount returns `[router, handleParseError]` so malformed JSON maps to 400 JSON before the global handler | Next: P2-1b flows model + collector/bindings/decoder |
| P2-1b | NetFlow flows storage + collector + decoder | done | `3486be2a`; `netflowFlows` model with retention TTL index, `netflow/bindings.js` manifest validation, `netflow/decoder.js` v5/v9/IPFIX decoder + 10-min bounded template store, `netflow/collector.js` library-only UDP collector with injected acceptance check (not wired into startup), paginated `GET /api/netflow/devices/:deviceId/flows` (from/to/limit/cursor, 24h max span, expiresAt filter, permission bit 1, gate OFF 404); 65 targeted tests pass (42 new + 23 existing updated), eslint 0 errors (3 pre-existing configs.js warnings); enabling still 409 EXPORT_UNAVAILABLE, no reconcile/agent/UI | Next: P2-1c NetFlow dashboard UI |
| P2-1c | NetFlow dashboard UI | done | `1b6dd1e7`; `Netflow.jsx` dashboard (device select, settings summary + read-only viewer form, Save with revision and 409 REVISION_CONFLICT reload/EXPORT_UNAVAILABLE warning, 404 gate-off info state, flows table with 24h range validation, auto-load and cursor pagination), `API helpers src/api/netflow.js`, `/dashboards/netflow` route behind permKey `netflow`, Sidebar entry gated by netflow GET permission + settings probe, api.js domain map `netflow`; 15 targeted tests (9 new + scrollbar) and full frontend 155 passed, eslint clean, vite build ok | Remaining NetFlow layers: P2-1d reconcile/agent/lab (needs_human_or_lab); next todo package P2-2 |
| P2-1d | NetFlow reconcile + agent contract + lab acceptance | needs_human_or_lab | Requires separate flexiEdge agent repo and lab packet captures; accepted-build allowlist stays empty | Reconcile worker, acceptedBuilds, runbook, lab E2E |
| P2-2a | Network Analytics design | done | `1c89e048`; docs/network-analytics-design.md design contract accepted; no runtime changes | Next: P2-2b schema + read API |
| P2-2b | Network Analytics schema + read API | done | `5db46acd`; analytics-DB `networkAnalyticsRollups` model (unique series key, org/interval/start, TTL `expiresAt` 0; expiresAt must equal bucket end + retention), default-OFF `networkAnalyticsEnabled` gate (404 while OFF), signed-cursor `GET /api/network-analytics/series` (401, devices-get 403, exact org membership via `getAccessTokenOrgList(user,org,true)`, org/device 404, selectors/alignment/span/retention validation, expiry filter, pagination), OpenAPI entry; 50 new tests + 65 netflow regression tests pass, eslint 0 errors, YAML parse ok; disposable Mongo 8.0.15 verification: indexes listed, duplicate key 11000, series query IXSCAN on unique compound index, rebuild query uses `org_1_interval_1_start_1`; legacy `/api/devicestats` untouched | Next: P2-2c worker + backfill library (no bootstrap), or P2-3 design if P2-2c is split |
| P2-2c | Network Analytics rollup worker + backfill library | todo | [Design contract](docs/network-analytics-design.md) | Library-only reducer/backfill with injected clock/storage and real-Mongo replay evidence; no startup registration |
| P2-2d | Network Analytics UI + lab acceptance | needs_human_or_lab | Design contract only | Lab screenshots/request traces, live data comparison, tenant denial and rollback |
| P2-3 | VRF segmentation | todo | Not implemented | Architecture/design package first |
| P2-4 | Linux application diversion | todo | App Store/Remote VPN foundation only | Define runtime contract; bounded spike |
| P0-6 | Live Jobs/Host OS/Device Templates E2E acceptance | needs_human_or_lab | Source and mocked tests only | Execute only in isolated lab/maintenance window |

## Loop rules

- One bounded package per run; prefer `todo` over `needs_human_or_lab`.
- Write order file; external agent edits isolated detached worktree; Hermes reviews and tests.
- Commit with `fleximanage-dev`; push to existing `dev` only; no branches, no production deploy, no production data changes.
- Mark `done` only after tests/lint/build and CI/receipt; otherwise leave `in_progress`/`blocked` with exact reason.
- If the first `todo` is blocked, record the blocker and move to the next independent `todo`; do not claim completion.
