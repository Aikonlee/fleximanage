# flexiManage feature status

This file is the single source of menu and feature status. Update it with each accepted package, including the revision, evidence and remaining gaps. See the [active development plan](DEVELOPMENT-PLAN.md). This baseline makes no production deployment claim.

## Baseline and acceptance

- flexiManage remote `origin/dev` includes `d36e38bf` (NTOP-NG application handler) and `d954d3aa` (VLAN sub-interface UI). Earlier accepted packages include `9e51f52f` (Getting Started checklist), `1c4dd592` (Jobs), `32c2b2b9` (Host OS Upgrade UI) and `08f9329f` (Network Healing status).
- Canonical flexiEdge main `e979c5c` / final13. Core final13 fleet acceptance is recorded for that baseline. It does not establish end-to-end acceptance for each menu.

| State | Meaning |
| --- | --- |
| `shipped` | Menu, API/backend path and supporting tests or acceptance evidence meet the gate below. |
| `partial` | At least one layer is missing or unverified, including any unverified end-to-end path. |
| `placeholder` | The UI explicitly says the feature is unavailable or coming soon. |
| `roadmap` | The feature is planned and unimplemented. |

Before marking a feature `shipped`, record evidence for the model/API, UI, job/agent handler, read-back, restart and persistence, upgrade and rollback, negative tests, role-based access control (RBAC) and tenant isolation tests, telemetry and documentation. Document why any inapplicable step can be excluded. Menu rendering alone is insufficient.

## Menu and device features

Grouped entries share the same status. The evidence column identifies known coverage and what still needs verification. Test references indicate source coverage only.

| Area | Feature | State | Evidence and gaps |
| --- | --- | --- | --- |
| Home | Home | `partial` | Verify role-specific content and navigation. |
| Account | Profile, Organizations, Access Keys | `partial` | Verify saved changes, key revocation and organization boundaries. |
| Account | MFA | `partial` | MfaSettings and MfaChallenge source and tests exist. Deployed bundle verification is pending. |
| Account | Notifications, Billing | `partial` | Verify preference persistence, delivery and billing permissions. |
| Users | Users | `partial` | Verify membership changes and cross-tenant denial. |
| Inventory | Getting Started | `partial` | Guided checklist page with 6 tests. It links only to existing pages and does not create devices or tunnels automatically. End-to-end enrollment remains unverified. |
| Inventory | Devices, Tokens | `partial` | Core fleet acceptance exists. Enrollment, token lifecycle and access tests remain unverified as a complete workflow. |
| Traffic Optimization | Device Templates | `partial` | UI, API, frontend tests and backend tests exist on dev. Verify device apply, batch behavior and rollback end to end. |
| Traffic Optimization | Tunnels, Path Labels, Path Selection Policy | `partial` | Verify device read-back, path changes and failover under traffic. |
| Traffic Optimization | QoS, Application Identification | `partial` | Verify classification and queue behavior under load. |
| Traffic Optimization | Link Monitors | `partial` | Management CRUD (`linkMonitors` collection, `/api/linkmonitors`) existed without any device dispatch; lab verification on 2026-12-28 showed flexiEdge 6.6.7 logged `link monitor object is not found for True` every second because management sent boolean `monitorInternet: true`. P1-3b (`f6aa25ea`, `f7796e86`) adds interface `linkMonitor` ref, sends `monitorInternet` as the monitor id, registers an `add-link-monitor` sync handler (agent >= 6.4), adds/removes monitor tasks in modify-device jobs, propagates monitor updates to referencing devices, and returns 409 when deleting a referenced monitor; 17 tests pass, CI `52213299894`/`52214365353` green. Live lab on X-1 via management API: bind monitor to WAN enp2s0 → device stored `add-link-monitor-<id>` and `monitorInternet: <id>`, not-found log stopped; update propagated servers/timeout/attempts/threshold; delete-while-bound 409; unbind + delete 204 and device removed the request. Remaining: no UI control selects a link monitor for a WAN interface (P1-3c), probe statistics/observed values not read back, multi-device rollout not exercised. |
| Traffic Optimization | IPsec Peering | `partial` | Peering code exists. Lab negotiation and recovery evidence is missing. |
| App Store | Remote Worker VPN, ntopng | `partial` | Remote Worker VPN has a handler. ntopng has a flexiManage backend handler (`d36e38bf`: config validation, interface mapping, task generation, secret stripping; 22 tests) and P1-4b (`46088990`) adds the App Store Configure dialog (`AppStore.jsx`): serverPort (1–65535), affinity (>=0), optional adminPassword that is omitted when blank so the stored password is preserved, read-only `adminPasswordConfigured` indicator, `applications` put permission gating (viewers read-only), and a read-only device status table from `GET /appstore/purchased/:id/status`; 12 tests, full frontend 212 pass, eslint clean, build ok. Saving with changed values dispatches config jobs to devices per the backend `needToUpdatedDevices` path. No install-on-device/apply action UI because no device-level install/apply endpoint is exposed and `performApplicationAction` is unimplemented for ntopng. Live install/config/remove lifecycle verification remains pending. |
| Security | Firewall Policies | `partial` | Verify policy enforcement and rollback on devices. |
| Security | High Availability | `partial` | HA code exists. Lab VRRP failover and recovery remain unverified. |
| Security | Network Healing | `partial` | NetworkHealing.jsx and its test in `08f9329f` cover observed tunnel state only. No AI policy configuration is provided. |
| Dashboards | Network Connectivity, World Map, Traffic PPS/BPS | `partial` | Verify live data accuracy, freshness and tenant filtering. |
| Troubleshoot | Device Upgrade | `partial` | Verify the complete menu-driven upgrade and rollback cycle. |
| Troubleshoot | Host OS Upgrade | `partial` | DeviceUpgrade.jsx and its test in `32c2b2b9` cover the UI action. No live OS upgrade verified. |
| Troubleshoot | Jobs | `partial` | Jobs.jsx and its test in `1c4dd592` cover the page for `/api/jobs`. Live Kue/backend behavior remains unverified. |
| Troubleshoot | Notifications | `partial` | Verify event delivery and visibility across roles. |
| Device configuration | Interfaces (including VLAN sub-interfaces), Firewall and NAT, Static Routes, DHCP | `partial` | VLAN add/delete UI in `d954d3aa` uses the existing PUT `/devices/:id` contract (parent PCI/USB only, tag 1-4094, locked sub-interfaces not removable); 4 new component tests, full frontend 146 passed. P1-2b (`ddd9e428`) adds `InterfaceTypeDialog.jsx` for LTE (enable/APN/auth/user/password/PIN) and WiFi (2.4GHz/5GHz per-band SSID, security, mode, region, channel) configuration validated against the backend Joi schema, staged through the existing device PUT `configuration` field, with a read-only live status panel from the interface status endpoint and an LTE Reset Modem action (`POST .../action {op:'reset'}`); PPPoE rows show a `(PPPoE)` badge and lock Type, IPv4, Gateway and Metric inputs with a Linux-configuration note. 20 targeted / 200 full frontend tests pass, eslint clean, build ok. No WiFi start/stop or LTE PIN UI because the backend action map only implements `lte.reset`/`lte.pin`. Device apply, VPP/netplan read-back and persistence remain unverified. |
| Device configuration | OSPF, BGP, Routing Filters, Advanced Routing | `partial` | Configuration code exists. Lab evidence for convergence, filtering and recovery is missing. |
| Device troubleshooting | Command, Edge Setting, Logs, Recovery Info | `partial` | Verify command execution, settings read-back, log retrieval and recovery data against a live device. |
| Device troubleshooting | Packet Traces | `placeholder` | Capture is unimplemented. The panel directs users to Jobs and Device Logs. |
| Admin / About | All Organizations, About | `partial` | Verify admin scope restrictions and displayed build information. |

## Roadmap On-Going mapping

| Initiative | State | Remaining work |
| --- | --- | --- |
| Device templating | `partial` | Verify Device Templates apply and rollback on devices. |
| Wizards | `partial` | The Getting Started checklist page exists. End-to-end onboarding remains unverified. |
| Linux app diversion | `partial` | Design contract only: [docs/linux-app-diversion-design.md](docs/linux-app-diversion-design.md) (`0a6c238c`) proposes an `appDiversions` collection, default-OFF `linuxAppDiversionEnabled` gate, `/api/app-diversions` CRUD + status contract with permission bits 1/2/4/8, dedicated permission section, UNVERIFIED flexiEdge `app-diversion.replace`/`read` contract and lab gates. App Store/Remote VPN handlers exist; no UI or Linux capture yet. P2-4a (`90c00a42`) adds the `appDiversions` model, default-OFF `linuxAppDiversionEnabled` gate (404 on every `/api/app-diversions` path while OFF), gated CRUD + device status endpoints with permission bits 1/2/4/8, dedicated `appDiversions` permission section and idempotent permissions backfill migration (61 tests); status `generation`/`observed` are stubs until the reconcile package. P2-4b (`d46c217a`) adds the gated App Diversion UI page (`/app-diversions`, Traffic Optimization menu entry shown only after a successful `/app-diversions?limit=1` probe, viewer read-only, 409 conflict reload, device status panel; 11 targeted tests, full frontend 166 pass, build ok). Still no reconcile worker, agent dispatch or lab evidence. |
| QBR measurement | `partial` | Record lab measurements and resulting path selection. |
| NetFlow | `partial` | P2-1a (`5314fdec`), P2-1b (`3486be2a`) and P2-1c (`1b6dd1e7`) accepted: gated settings model/GET/PUT, permissions backfill migration, `netflowFlows` model with retention TTL, bindings manifest validation, v5/v9/IPFIX decoder with bounded template store, library-only UDP collector (not started by server bootstrap) and paginated `/flows` query, all behind default-OFF `netflowEnabled` (routes 404 while OFF). P2-1c adds the NetFlow dashboard (`/dashboards/netflow`, Dashboards menu entry shown only with netflow GET permission and a successful settings probe), settings form (read-only for viewers, revision conflict reload, EXPORT_UNAVAILABLE warning) and flows table with time-range validation and cursor pagination; 155 frontend tests pass, eslint clean, build ok. No reconcile worker, agent dispatch, real packet capture or live device acceptance yet; enabling export still returns 409 EXPORT_UNAVAILABLE. P2-1d remains lab-only. |
| Network Analytics | `partial` | Existing short-retention statistics and two-hour traffic dashboard. P2-2a [design contract](docs/network-analytics-design.md) accepted; P2-2b (`5db46acd`) adds the analytics-DB `networkAnalyticsRollups` schema/indexes/TTL invariant and a signed-cursor `GET /api/network-analytics/series` read API behind default-OFF `networkAnalyticsEnabled` (404 while OFF, JWT 401, devices-get 403, exact org membership, 404 for inaccessible org/device; 50 tests, disposable-Mongo index/explain evidence). P2-2c (`87077b27`) adds the library-only rollup reducer/worker/backfill and org checkpoint lease (injected clock/storage, no startup registration, default-OFF gate still 404). No UI, no live data or lab acceptance yet; worker not scheduled. |
| VRF segmentation | `partial` | [docs/vrf-segmentation-design.md](docs/vrf-segmentation-design.md) (`37b8ff19`). P2-5a (`7fb453bc`) adds the `vrfs` model (device-local name unique per org+device, unique `vrfId` 1000–65535 per device, canonical IPv4 route CIDR, export leak graph checks, reserved empty tunnels/policies), default-OFF `vrfEnabled` gate (404 on every `/api/vrfs` path while OFF), gated `/api/vrfs` CRUD + `/devices/:deviceId/status` with permission bits 1/2/4/8, bindings validated against assigned LAN/TRUNK inventory and VLAN children, dedicated `vrfs` permission section and idempotent permissions backfill migration (85 tests). P2-5b (`e39fb65b`) adds the gated VRF UI (`/vrfs` page, Traffic Optimization menu entry and DeviceInfo Configuration `VRF` subtab shown only after a probe, viewer read-only, 409 reload, saved-vs-observed status; 21 targeted tests, full frontend 193 pass, build ok). Status `generation`/`observed` are stubs; no shared generation transaction, reconcile worker, agent contract (`vrf.replace`/`vrf.read`) or lab isolation evidence yet. |
| Additional app framework | `partial` | Complete handler coverage and verify app lifecycle operations. |

Customer input is an ongoing process. Track requests in the active plan and update the corresponding feature here when a package is accepted.
