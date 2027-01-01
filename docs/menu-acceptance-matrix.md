# Menu acceptance matrix — flexiManage 6.6.0 (dev @ fe0aeacb)

Static source audit of the served/management menu and the flexiEdge local UI menu.
No browser session, no device action and no runtime claim is made by this document:
it maps every menu entry and device tab to its source, permission key, feature state
and the evidence recorded in `DEVELOPMENT-TRACKER.md` / `FEATURE-STATUS.md`.

Commit audited: `fe0aeacb2823a7e72d0ae802519fc4a1b58d6a38` (`dev`, == `origin/dev`).
Sources: `frontend/src/components/Sidebar.jsx` (menu taxonomy, lines 356–460),
`frontend/src/App.jsx` (routes, lines 111–166), `frontend/src/pages/DeviceInfo.jsx`
(tabs 759–800, sub-tab render blocks 803–1360),
`frontend/src/pages/DeviceUpgrade.jsx` (Host OS Upgrade action),
`frontend/src/pages/NetworkHealing.jsx`, `frontend/src/pages/Jobs.jsx`,
`frontend/src/pages/Tokens.jsx`, and the archived flexiEdge UI overview
(`docs.flexiwan.com/flexiEdgeUI/overview.html`, Wayback snapshot 2026-07-22).

State vocabulary (same as `FEATURE-STATUS.md`):

- `shipped` — model/API + UI + job/agent handler + read-back and acceptance evidence exist for the documented scope.
- `partial` — menu exists, but a backend/agent path, read-back, or acceptance loop is missing or unverified.
- `placeholder` — the menu entry exists but the capability is not implemented in this build, with an explicit message.

A menu rendering alone never implies `shipped`.

## 1. Management sidebar (Sidebar.jsx)

Taxonomy: Home / Account / Users / Inventory / Traffic Optimization / App Store /
Security / Dashboards / Troubleshoot / Admin / About (Sidebar.jsx:356 comment).
Group visibility: `adminOnly` for Admin; permission keys via `hasViewPermission`;
probe-gated entries (`appDiversions`, `vrfs`, `netflow`, `networkAnalytics`) are
hidden until their probe succeeds (Sidebar.jsx:514–530).

| Menu entry | Route | Permission | State | Basis / residual |
| --- | --- | --- | --- | --- |
| Home | `/home` | — | `partial` | Dashboard; role-specific content and navigation not verified (`FEATURE-STATUS` Home row). |
| Account → Profile | `/account/profile` | `accounts` | `partial` | Save/read-back and org boundary not verified as a workflow. |
| Account → Organizations | `/organizations` | `organizations` | `partial` | Membership changes and cross-tenant denial not verified as a workflow. |
| Account → Access Keys | `/account/access-keys` | `accesstokens` | `partial` | Key creation/revocation and org boundaries not verified as a workflow. |
| Account → Notifications | `/account/notifications` | `notifications` | `partial` | Preference persistence and delivery not verified. |
| Account → Billing | `/account/billing` | `billing` | `partial` | Invoice links from flexibilling; billing permissions/coupon path not verified. |
| Users | `/users` | `members` | `partial` | Membership changes and cross-tenant denial not verified. |
| Inventory → Devices | `/devices` | `devices` | `partial` | Core fleet acceptance exists (4/4 connected/running/synced, 6/6 tunnels up at last read); enrollment and full token/device lifecycle as one workflow remain unverified. |
| Inventory → Tokens | `/tokens` | `tokens` | `partial` | Create/delete implemented; update is not implemented (explicit source comment, `Tokens.jsx:14`) — truthful limitation, not a hidden gap. |
| Inventory → Getting Started | `/getting-started` | `devices` | `partial` | Guided checklist with 6 tests; links only to existing pages, creates nothing; end-to-end enrollment unverified (`P1-1`). |
| Traffic Optimization → Tunnels | `/tunnels` | `tunnels` | `partial` | CRUD and full-mesh graph verified on lab (6/6 tunnels up, both conf flags); new-tunnel UI edges/rollback not re-exercised. |
| Traffic Optimization → Path Labels | `/path-labels` | `pathlabels` | `partial` | Label CRUD and in-place modify fixed (`1b4d5c4d`, `d0d60153`) and re-canaried on final22; multi-path label with tunnel deletion (deltunnels OSPF) not separately re-tested. |
| Traffic Optimization → Path Selection Policy | `/path-selection-policy` (+ editor `/path-selection-policy/:id`, not a sidebar entry) | `mlpolicies` | `partial` | Single-WAN `link-quality` selection/degradation/recovery accepted on final21 (`P1-5-QBR-F21`); multi-WAN DIA failover needs a second uplink (hardware-blocked). |
| Traffic Optimization → Quality of Service | `/qos` (+ editor `/qos/:id`) | `qospolicies` | `partial` | Inbound policer + HQoS/classifier accepted on final20/final22 (`P1-6-QOS-F20`/`F22`); residual: outbound per-queue scheduler rate unmeasured, live UI render not captured. |
| Traffic Optimization → Link Monitors | `/link-monitors` | `linkmonitors` | `partial` | CRUD, dispatch, probe statistics UI and backend exposure accepted (`P1-3b/c/d/e`); multi-device monitor rollout and live browser render not captured. |
| Traffic Optimization → Device Templates | `/device-templates` | `devicetemplates` | `partial` | Lab E2E apply/rollback of a static route accepted (`P0-6`); multi-device/batch apply and full template scopes unverified. |
| Traffic Optimization → Application Identification | `/application-identification` | `appidentifications` | `partial` | UI/CRUD exists; classification under load and QoS app integration unverified. |
| Traffic Optimization → App Diversion | `/app-diversions` (probe-gated) | `appDiversions` | `partial` | Model/API/UI/reconcile/tuple promotion accepted; steering canary passed on final19 (`P2-4c-steering-f19`). Feature flag stays default OFF as a separate enablement gate. |
| Traffic Optimization → VRF Segmentation | `/vrfs` (probe-gated) | `vrfs` | `partial` | Model/API/UI/reconcile/tuple promotion accepted; VPP-only enforcement lab canary passed on final19 (`P2-5c-final19`). Feature flag stays default OFF. |
| Traffic Optimization → IPsec Peering | `/ipsec-peering` (+ editor `/ipsec-peering/:id`) | `peers` | `partial` | CRUD exists; lab negotiation/recovery evidence is missing (`FEATURE-STATUS`). |
| App Store | `/app-store` | `applications` | `partial` | ntopng management install/uninstall live-verified (`P1-4c`); Remote Worker VPN handler exists but its lifecycle/stats display is open. |
| Security → Firewall Policies | `/firewall-policies` (+ editor `/firewall-policies/:id`) | `firewallpolicies` | `partial` | Policy CRUD; enforcement/rollback on devices not verified. |
| Security → High Availability | `/high-availability` (+ editor `/high-availability/:id`) | `vrrp` | `partial` | Multi-VIP/multi-group stress accepted (`P1-6-VRRP-MULTI`); residual: no 3-router quorum/partition test; flexiEdge pin `f34b215` is superseded by the final22 manifest. |
| Security → Network Healing | `/ai-network-healing` | `devices` | `partial` | Observed tunnel status page only; no AI policy controls (`P0-3`). |
| Dashboards → Network Connectivity | `/dashboards/network` | `devices` | `partial` | Live data accuracy/freshness/tenant filtering not verified. |
| Dashboards → World Map | `/dashboards/world-map` | `devices` | `partial` | Same residual. |
| Dashboards → Traffic PPS/BPS | `/dashboards/traffic` | `devices` | `partial` | Same residual. |
| Dashboards → NetFlow | `/dashboards/netflow` (probe-gated) | `netflow` | `partial` | Full stack accepted: gate, flows, collector/decoder, UI, reconcile/scheduler, tuple promotion (`P2-1d-g`); staging canary with seeded rollups passed. Remaining: live device enablement/collector destination and authenticated browser render. Flag default OFF. |
| Dashboards → Network Analytics | `/dashboards/network-analytics` (probe-gated) | `devices` | `partial` | Schema/API/worker/UI accepted; staging canary with 23,184 seeded rollups passed. Remaining: live worker enablement and browser render. Flag default OFF. |
| Troubleshoot → Device Upgrade | `/device-upgrade` | `devices` | `partial` | UI + schedule actions; the full upgrade/rollback cycle is not executed (destructive on the lab fleet). This page also hosts the Host OS Upgrade action — there is no separate "Host OS Upgrade" menu entry. |
| Troubleshoot → Jobs | `/troubleshoot/jobs` | `jobs` | `partial` | Live Kue jobs verified on stage (`P0-1`); authenticated browser render not exercised. |
| Troubleshoot → Notifications | `/troubleshoot/notifications` | `notifications` | `partial` | Event delivery/visibility across roles not verified (different page from Account → Notifications). |
| Admin → All Organizations | `/admin/organizations` | admin only | `partial` | Admin scope restrictions not verified. |
| About | `/about` | — | `partial` | Displayed build/revision information not verified at runtime. |

Counts: 34 entries; 0 `shipped`; 34 `partial`; 0 `placeholder`.
The all-`partial` result is the honest reading: the management UI is broad, but the
recorded acceptance loops are per-feature lab canaries, not a complete menu E2E.

## 2. Routes in App.jsx that are not sidebar entries

| Route | Component | Permission | Note |
| --- | --- | --- | --- |
| `/` | `<Navigate to="/home">` | — | Redirect |
| `/account` | `<Navigate to="/account/profile">` | — | Redirect |
| `/account/members` | `<Navigate to="/users">` | — | Redirect to Users |
| `/organizations/add`, `/organizations/edit/:id` | `AddOrganization`, `EditOrganization` | `organizations` (post/put) | Reached from the Organizations list, not the sidebar |
| `/path-selection-policy/:id`, `/qos/:id`, `/ipsec-peering/:id`, `/firewall-policies/:id`, `/high-availability/:id` | `*Editor` pages | `mlpolicies`/`qospolicies`/`peers`/`firewallpolicies`/`vrrp` (editor) | Row actions open the editors; no sidebar entry |
| `/users/profile` | `UserProfile` | — | Account profile route |
| `/reset-password`, `/verify-account`, `/register` | `ResetPassword`, `VerifyAccount`, `Register` | — | Auth flows outside the authed sidebar |
| `/devices/:deviceId` | `DeviceInfo` | `devices` | Device detail; tabs in section 3 |

These are row-action and auth routes, not missing menu entries; the matrix covers them
so a future sidebar addition cannot orphan a route.

## 3. DeviceInfo tabs and sub-tabs (DeviceInfo.jsx:759–1360)

Action bar (not tabs): Update Device, Start, Stop, Sync, Hardware Configuration
(`DeviceInfo.jsx:752–768`). All are `devices` PUT/POST gated; Start/Stop/Sync also
require the device to be online/running.

| Tab | Sub-tab | State | Basis / residual |
| --- | --- | --- | --- |
| General | — (device name/description/approval/location) | `partial` | Edit/read-back exercised in device-update canaries; full field matrix and persistence across restart not re-verified here. |
| Configuration | Interfaces | `partial` | VLAN add/delete (`P1-2`), LTE/WiFi/PPPoE (`P1-2b`), link-monitor binding (`P1-3c`), QoS binding (`P1-6a`); device apply/read-back is lab-only. |
| Configuration | VRF (conditional on `showVrfs`) | `partial` | UI + status panel (`P2-5b`); enforcement evidence is agent-level (`P2-5c-final19`), not a management-UI-to-device E2E. |
| Configuration | Firewall and NAT | `partial` | Policy/rule UI and device apply; enforcement on device not verified. |
| Configuration | Static Routes | `partial` | Route UI; Device Templates lab applied a static route (`P0-6`), generic multi-route apply not re-exercised. |
| Configuration | DHCP Server | `partial` | DHCP dialog and device apply; server behaviour/read-back not verified. |
| Configuration | OSPF | `partial` | Neighbor Full observed on lab devices; area/network read-back not exhaustively verified. |
| Configuration | BGP | `partial` | Save fix (`6881692c`), status panel (`106427cc`), live X-1↔X-2 Established session canary; instance disable cleanup verified. |
| Configuration | Routing Filters | `partial` | Filter UI/apply; enforcement on device not verified. |
| Configuration | Advanced Routing | `partial` | Advanced routing UI/apply; read-back not exhaustively verified. |
| Status | APPS | `partial` | Application status read; ntopng installed-state observed in `P1-4c`. |
| Status | BGP NEIGHBORS | `partial` | Live `status.peers` panel (`106427cc`) with a live Established session canary; flexiagent periodic stats omit `bgp`, so cached view stays empty. |
| Status | POLICIES | `partial` | Policy status read; enumeration/rollback not exhaustively verified. |
| Status | ROUTING TABLE | `partial` | Routing table read; FIB cross-check against device not exhaustive. |
| Status | STATISTICS | `partial` | Interface/tunnel statistics read; freshness under load not verified. |
| Status | VRRP | `partial` | VRRP status read; multi-VIP stress accepted (`P1-6-VRRP-MULTI`) at the management API/device level. |
| Troubleshooting | COMMAND | `partial` | Device command/Jobs integration (`P0-1`); live command execution matrix not exhaustively verified. |
| Troubleshooting | EDGE SETTING | `partial` | Edge loopback/settings read and apply; read-back not exhaustive. |
| Troubleshooting | LOGS | `partial` | Log retrieval; retention/redaction behaviour not exhaustively verified. |
| Troubleshooting | PACKET TRACES | `placeholder` | Explicit: "Packet trace capture is not available in this build. Use Jobs to inspect queued device commands, or Device Logs for diagnostics." (`DeviceTroubleshootingPanels.jsx:35`). |
| Troubleshooting | RECOVERY INFO | `partial` | Recovery/replacement data read; restore drill not run. |

Counts: 1 General + 9 Configuration sub-tabs (one conditional) + 6 Status sub-tabs +
5 Troubleshooting sub-tabs = 21 sub-tab entries; 0 `shipped`; 20 `partial`;
1 `placeholder` (Packet Traces).

## 4. flexiEdge local UI (archived overview, snapshot 2026-07-22)

| Menu/section | Content | State |
| --- | --- | --- |
| Running system checker | Pre-flight/system checks and fix guidance | `partial` | Documented procedure; not exercised on the lab fleet by this audit |
| Network interfaces configuration | Interface assignment, PPPoE configuration, adding the onboarding token | `partial` | Onboarding/token flow is management-side (`P1-1` checklist) and device-side; end-to-end enrollment not re-run here |
| Troubleshooting & advanced options | Viewing logs, grabbing all logs, advanced settings | `partial` | Log retrieval/advanced settings; retention/redaction not exhaustively verified |
| Restricting access / disabling the UI | UI access control and `systemctl disable/stop flexiwan-router-ui` | `partial` | Administrative operation; not exercised here |

The flexiEdge UI is a separate appliance UI, not the flexiManage onboarding wizard;
the two must not be conflated.

## 5. Information-architecture mismatches and truthfulness notes

1. **NAT is nested, not top-level.** "Firewall and NAT" is one DeviceInfo sub-tab; the
   roadmap/NAT discussion treats NAT as its own function. There is no top-level NAT
   menu entry. Report the IA mismatch rather than inventing a NAT tab.
2. **"Notifications" appears twice** with the same permission key:
   Account → Notifications (`/account/notifications`, preferences) and
   Troubleshoot → Notifications (`/troubleshoot/notifications`, device/tunnel events).
   Both are real pages; the shared label is an IA inconsistency worth renaming in a
   later UX pass.
3. **"Host OS Upgrade" is an action, not a menu entry.** It lives on
   `/device-upgrade` (`DeviceUpgrade.jsx` `handleHostOsUpgrade`). `FEATURE-STATUS`
   lists it as a Troubleshoot row; the matrix records it as an action so the menu
   count stays truthful.
4. **Editor routes have no sidebar entries** (five `*Editor` pages plus add/edit
   organization). They are row actions; if any is ever linked from the sidebar it
   must be added here in the same commit.
5. **Probe-gated entries hide on 404/401** (`appDiversions`, `vrfs`, `netflow`,
   `networkAnalytics`). With all gates OFF, Traffic Optimization shows App Diversion
   and VRF Segmentation only if their probes succeed; Dashboards shows NetFlow only
   with a successful settings probe. That is intentional and is why a menu snapshot
   with gates OFF can differ from the source list.
6. **Placeholder must stay explicit.** Packet Traces shows a build-limitation message;
   it must not be replaced by a generic "coming soon" or a dead form.
7. **Permission keys are not feature permissions.** `Getting Started` and
   `Network Healing` use `devices`; `Network Analytics` uses `devices` with a probe;
   `NetFlow` uses `netflow`. A missing permission hides the entry but does not prove
   the backend route is absent.

## 6. Acceptance-loop summary

- Menu coverage: 34 sidebar entries + 14 non-sidebar routes + 21 DeviceInfo sub-tabs
  + 4 flexiEdge UI sections.
- `placeholder`: 1 (Packet Traces) — explicit build limitation, no fake completion.
- `partial`: 72 entries — broad UI, per-feature lab canaries, no complete menu-wide E2E.
- `shipped`: 0 at this audit revision. This is a statement about acceptance evidence,
  not about UI existence: several entries have strong single-feature lab evidence
  (Link Monitors, QoS, VRRP, NetFlow/Analytics staging canaries) while their workflow
  remains unverified end to end.
- Overall roadmap acceptance remains `PARTIAL / NOT PASS`; the only remaining
  non-`done` tracker rows are `P1-5`, `P1-6-NAT` and the `P1-6` aggregate, all
  hardware-blocked (one usable WAN per device, shared `PublicIP 158.101.149.157`,
  no second NAT path). The stale inactive tunnel document
  `6b36e5a6d8d6ec07f00209e3` (num 8, X-1↔X-2, both conf false, not pending) is held
  for an explicit live-DB data-change approval; deleting it is not a menu action.

## 7. Maintenance rule

Any change that adds, removes, renames or re-permissions a menu entry, route or
DeviceInfo sub-tab must update this file in the same commit, and the tracker row must
record the matrix delta. A new menu entry cannot be accepted as `shipped` without
the model/API, handler, read-back and evidence named in `FEATURE-STATUS.md`.
