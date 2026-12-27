# flexiManage development plan

**Status** ACTIVE

**Baseline** flexiManage `origin/dev` at `fc8480e5`. It includes `d954d3aa` (VLAN sub-interface UI) and `d36e38bf` (NTOP-NG application handler). Phase 0 packages, Axios audit remediation, the Getting Started checklist and the NTOP-NG backend handler have been accepted.

Execution queue and per-package status: [DEVELOPMENT-TRACKER.md](DEVELOPMENT-TRACKER.md).

## Phase 0 — Truthfulness and menu closure

- Jobs and Host OS Upgrade UI are source complete. Live Kue verification for Jobs and live verification of the upgrade UI remain pending.
- Network Healing status is source complete. Packet Trace now has an accurate placeholder.
- Link Monitors wording reflects current behavior. End-to-end verification of live probes is pending.
- Maintain the [feature status registry](FEATURE-STATUS.md) and complete the menu acceptance matrix.

## Phase 1 — Parity

- Verify Device Templates apply and rollback end to end. Implementation is already on dev.
- The Getting Started checklist page exists. Full onboarding orchestration and end-to-end device enrollment verification remain pending.
- VLAN sub-interface add/delete UI is implemented (`d954d3aa`) against the existing device PUT contract; device apply and read-back remain lab-only. LTE, WiFi and PPPoE UIs remain open.
- App Store ntopng backend handler is implemented (`d36e38bf`): configuration validation, interface mapping and install/config/uninstall tasks. ntopng configuration UI and live device lifecycle verification remain pending.
- Close gaps in QBR/DIA, HA/VRRP, BGP, NAT traversal and QoS.

## Phase 2 — Differentiation

Add NetFlow, network analytics, VRF segmentation, Linux application diversion and healing automation. Improve platform scalability.

- NetFlow design contract accepted (`docs/netflow-design.md`, `f94ac492`): data model, `/api/netflow` HTTP contract, agent contract (device side UNVERIFIED, separate flexiEdge repo), retention, upgrade/rollback and a phased split P2-1a..P2-1d.
- P2-1a accepted (`5314fdec`): default-OFF `netflowEnabled` gate, `netflowSettings` model, gated GET/PUT settings API with permission bits, authoritative org/group lookup and idempotent permissions backfill migration. Enabling export returns 409 EXPORT_UNAVAILABLE until the P2-1d accepted capability allowlist exists; no collector, `/flows`, dispatch or UI yet. Feature stays default OFF and every route returns 404 while OFF.
- P2-1b accepted (`3486be2a`): `netflowFlows` model with retention TTL index, bindings manifest validation, v5/v9/IPFIX decoder with 10-minute bounded template store, library-only UDP collector (not started by any server bootstrap; acceptance resolver injected, defaults to reject), and paginated `GET /api/netflow/devices/:deviceId/flows` behind the default-OFF gate and read permission bit. 65 targeted tests pass, eslint 0 errors. No reconcile worker, agent dispatch or UI yet; feature stays default OFF.
- P2-1c accepted (`1b6dd1e7`): NetFlow dashboard UI — `Netflow.jsx` page, `frontend/src/api/netflow.js` helpers, `/dashboards/netflow` route and Dashboards sidebar entry gated on the netflow GET permission plus a settings probe (404 gate-off hides the entry), read-only viewer form, revision-conflict reload and EXPORT_UNAVAILABLE warning, flows table with 24h range validation, auto-load and cursor pagination. 15 targeted tests / 155 full frontend tests pass, eslint clean, vite build ok. Feature remains default OFF; no reconcile/agent/dispatch.
- P2-2a accepted (`1c89e048`): [Network Analytics design](docs/network-analytics-design.md).
- P2-2b accepted (`5db46acd`): analytics-DB `networkAnalyticsRollups` schema (unique series key, org/interval/start index, `expiresAt` TTL 0 and bucket-end + retention equality validation), default-OFF `networkAnalyticsEnabled` gate, and signed-cursor `GET /api/network-analytics/series` read API with exact org membership via `getAccessTokenOrgList(user, org, true)`, identical 404 for inaccessible org/device, selector/alignment/span/retention validation, expired-row filtering and pagination. OpenAPI entry added. 50 targeted tests + 65 NetFlow regression tests pass, eslint 0 errors, YAML parse ok; disposable Mongo 8.0.15 listed the three indexes, rejected a duplicate with 11000, and used the unique compound index (IXSCAN) for the series query and `org_1_interval_1_start_1` for hour rebuilds. Legacy `/api/devicestats` routes untouched; feature stays default OFF; no worker, UI, agent dispatch or lab acceptance yet. Next is P2-3 VRF segmentation design; the P2-2d UI/lab package, P2-1d NetFlow reconcile/agent/lab and the P2-2c worker scheduling/enablement remain `needs_human_or_lab` / unapproved.

- P2-2c accepted (`87077b27`): library-only Network Analytics rollup reducer, worker and backfill with injected clock/storage and durable org checkpoint lease (fencing owner+fence, lease busy/takeover/stale-writer loss, closed-window replay, 300s upsert replacement with obsolete-key cleanup only after a complete scan, hourly rebuild from retained children without averaging means, raw-retention expiry guard preserving prior summaries on both automatic replay and backfill, 500-row pages / 500-op bulks / concurrency 2 / memory cap / 3-attempt backoff retry / error+LAG_HIGH alerts), source index declarations `{org:1,time:1,_id:1}` on both raw models and fail-closed `SOURCE_INDEX_MISSING`. Nothing is registered at startup and the feature gate stays default OFF. 25 new tests + 50 existing analytics tests pass, eslint 0 errors; disposable Mongo 8.0.15 replay confirmed the indexes, `org_1_time_1__id_1` explain plan, seeded org/interface aggregates, byte-identical second run, and lease/fencing behavior.
- P2-3 accepted (`37b8ff19`): [VRF segmentation design](docs/vrf-segmentation-design.md). Design only, no runtime code. Proposes an org-scoped `vrfs` collection with device-local interface/VLAN/route bindings, caller-selected `vrfId` (1000–65535, frozen after first dispatch), a default-OFF `vrfEnabled` gate returning 404 while OFF, an `/api/vrfs` CRUD + device status contract with permission bits 1/2/4/8 and a dedicated `vrfs` permission section (idempotent backfill plan), tenant-isolation rules, an UNVERIFIED flexiEdge wire contract (`vrf.replace`/`vrf.read`, generation fencing, authenticated read-back) and a lab gate list (packet isolation with overlapping subnets, leak/withdrawal, reboot persistence, rollback, MTU, HA/VRRP). Every implementation layer (model+API, UI, agent contract, lab) remains unstarted and gated.
- P2-4 accepted (`0a6c238c`): [Linux application diversion design](docs/linux-app-diversion-design.md). Design only, no runtime code. Proposes a main-DB `appDiversions` collection (subject frozen on creation for an installed App Store application or, gated, a named process/namespace; source/destination CIDR, TCP/UDP port range and optional interface mark; one tunnel/interface/underlay egress; revision and unique indexes), a default-OFF `linuxAppDiversionEnabled` gate returning 404 while OFF, an `/api/app-diversions` CRUD + device status contract with permission bits 1/2/4/8 and a dedicated `appDiversions` permission section (idempotent backfill plan), exact-org tenant isolation, an UNVERIFIED flexiEdge wire contract (`app-diversion.replace`/`app-diversion.read`, generation fencing, empty capability-tuple allowlist) and lab gates (per-app steering capture and restoration, reboot persistence, concurrent change, upgrade/rollback, HA/VRRP, throughput). Every implementation layer remains unstarted and gated; next queued package P2-4a (model + gated CRUD API).
- P2-4a accepted (`90c00a42`): `appDiversions` policy model (installed-app subject, canonical IPv4 CIDR source/destination, TCP/UDP port range, optional interface mark, one tunnel/interface/underlay egress, revision, unique (org,device,name) plus org/device paging indexes), default-OFF `linuxAppDiversionEnabled` gate (404 on every diversion path while OFF), gated `/api/app-diversions` CRUD + `/devices/:deviceId/status` with bits 1/2/4/8, access-key org query and UI-JWT defaultOrg membership validation through `getAccessTokenOrgList`, dedicated `appDiversions` permissions (managers 15, viewers 1, none 0) and idempotent `1796200000000-add_appdiversions_permissions.js`; 61 targeted tests + 73 netflow/analytics regression tests pass, eslint 0 errors; no dispatch, reconcile worker, UI or agent contract. Status generation/observed are stubs until P2-4d. Next queued package P2-4b (gated UI).

## Per-package workflow

An external agent works in a detached worktree. Hermes reviews the changes. Run targeted tests, lint and build before `fleximanage-dev` commits locally. Publish only to an authorized existing ref. No production deployment.

## Acceptance gate

Record evidence for the model/API, UI, job/agent handling, read-back, persistence across restarts, upgrade and rollback, negative tests, RBAC and tenant isolation, telemetry and documentation.
