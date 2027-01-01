# Roadmap audit — flexiEdge / flexiManage (2027-01-01)

Static audit against the archived roadmap plus the current menu/code and the
acceptance evidence already executed. **No fresh end-to-end run was performed
for this document**; every device claim below is quoted from an existing,
timestamped run note. This is a gap matrix and verdict, not a feature test
result.

## 1. Sources and baseline

- Archived roadmap: Wayback snapshot `20260218221453` (2026-02-18T22:14:53Z)
  of `docs.flexiwan.com` 6.6, “Features Overview and Roadmap”. It carries a
  44-row Feature Summary (all `✅`) and an **On-Going** list of nine items
  (see §3). The document says schedules/content may change; the TOC label is
  not a version guarantee.
- Current source: trusted worktree `/home/ubuntu/fleximanage-trusted-feature`,
  `dev` @ `1a4bd19333c008a9084b64ae5b8f9137fd1f5c9d`, clean, equal to
  `origin/dev`. Backend deployed at `/opt/fleximanage-stage` @ `1b4d5c4d`
  (`git diff 1b4d5c4d HEAD -- backend/ frontend/` empty). Served frontend
  `Rev 4770a06d` (docs-only commit after `106427cc`, which contains all
  `frontend/src` changes; no source delta since).
- Menu matrix: `docs/menu-acceptance-matrix.md` @ `fe0aeacb` — 34 sidebar
  entries + 14 non-sidebar routes + 21 DeviceInfo sub-tabs + 4 flexiEdge UI
  sections = **73 entries**, result **0 `shipped` / 72 `partial` / 1
  `placeholder`** (Packet Traces).
- Management DB (read-only, 2027-01-01 ~10:10Z): 4/4 devices
  `isConnected=true`, `status=running`, `sync.state=synced` (X-1/X-2 carry
  non-empty sync hashes `9bcd21c3…`/`ab0e9723…`; X-3/X-4 empty, recorded as an
  observation); 7 tunnel docs — 6 `up`, 0 `isPending`, 1 inactive stale doc
  `6b36e5a6d8d6ec07f00209e3` (num 8, X-1↔X-2, `down`, both conf false,
  updatedAt 2026-12-31T23:55:31Z, unreferenced in every other collection);
  0 QoS policies, 0 VRRP groups, no NetFlow settings doc.
- Lab (read-only, ~10:12Z): jump host reachable; all four appliances ping UP;
  jump host `enp4s0` DOWN/carrier 0; one usable WAN per device
  (`vpp1` on DPDK-bound `enp2s0`); all WANs report `PublicIP
  158.101.149.157`, Full Cone, distinct ports. No second uplink and no second
  NAT path.
- CI: last verified run `53116321218` **success** on `bbcb3a53` (2027-01-01
  08:59Z). The GitHub API credential in `~/.git-credentials` now returns
  `401 Bad credentials`, so no run could be queried for `1a4bd193`; that commit
  is a tracker/status docs-only commit after `bbcb3a53`, with no backend,
  frontend or test change.

## 2. Verdicts

1. **Core data-plane / production baseline: PASS for the exact accepted lab
   fleet/image evidence.** 4/4 devices connected/running/synced; 6/6 active
   tunnels `up` with both conf flags and 0 pending; X-1 on the sealed final22
   image; QoS inbound policer and HQoS enforcement measured on final20/final22
   (`P1-6-QOS-F20`/`F22`); QBR link-quality selection measured on final21 with
   the label defect fixed and re-canaried (`P1-5-LABEL-DEFECT`, final22);
   VPP-only VRF and app-diversion steering canaries with rollback/replay on
   final19 (`P2-5c-final19`, `P2-4c-steering-f19`); BGP sessions and VRRP
   election/multi-VIP verified in lab. This is **lab evidence, not a
   production claim**: no production fleet, no production device image and no
   production enablement were touched.
2. **Full roadmap / menu acceptance: PARTIAL / NOT PASS.** 0 of 73 menu/route/
   tab entries and 0 of 9 On-Going roadmap items meet the “shipped” gate.
   Every On-Going item has at least one unverified layer or an open
   enablement/topology gap. No On-Going item has a complete acceptance loop
   for its full documented scope. The audit is static plus existing evidence,
   not a fresh E2E run.

## 3. On-Going roadmap mapping

| Roadmap item (archived) | Current implementation / evidence | Residual | State |
| --- | --- | --- | --- |
| Device templating | Model/apply/rollback API; X-1 E2E apply of static route 198.51.100.0/24 via 192.168.100.1, device config + host route + VPP FIB, DELETE rollback, template delete (`5f76f2c2`). | Multi-device/batch apply and full template scopes beyond one static route unverified. | `partial` |
| Wizards and Installation simplification | Getting Started checklist page (`9e51f52f`, 6 tests); links only to existing pages, creates nothing. | No onboarding orchestration / automatic enrollment; E2E enrollment unverified. | `partial` |
| Diversion to Linux applications | Model + gated CRUD + UI (`90c00a42`, `d46c217a`), management generation fence + reconcile lib (`019a0e57`), scheduler wiring (`1dd87ddc`), agent contract-1 (`0ce5fbea`), Linux steering backend (`34ce490c`), `installed_app_cgroups` hook (`e40a1b4e`), final19 steering canary with clean VPP FIB + tuple `7f053427`. | Feature flag `linuxAppDiversionEnabled` remains OFF as a separate enablement gate; no management dispatch in this run. Implementation and canary are otherwise complete. | `partial` (enablement gate) |
| QBR Measurement Improvement | fwabf port to 26.02 (`398b85f5`), final21 two-labelled-path canary (DIA/tunnel labels, quality ordering/degradation/recovery, 0 dropped), label add/remove fixed in flexiagent `d0d60153` and re-canaried on final22. | Multi-WAN DIA breakout/failover needs a second uplink (lab topology); outbound per-queue shaping rate not measurable on the lab path. | `partial` |
| Netflow support | Management model/API/reconcile/scheduler (`5314fdec`, `3486be2a`, `1b6dd1e7`, `c8a45a98`, `21e8fa2c`, `6653eba2`, `e5f8c513`), agent contract + VPP IPFIX backend (`e258067c`, `a994b61e`, `bf422c4e`, `4b881648`, `60fac453`, `73992a01`), final16/final18 packet captures and lease/reboot evidence, tuple `{6.6.7, 26.02-rc0, 10}` promoted. | Feature flag OFF; enabling requires a collector destination and org-wide settings (not authorized). No live management dispatch. | `partial` (enablement gate) |
| Network Analytics | Design (`1c89e048`), schema/read API (`5db46acd`), library worker/backfill (`87077b27`), UI (`e2e618f6`), scheduler wiring (`7ed26809`), live staging canary with 600 rollups + 2 checkpoints served by the public API (`d09012f0`). | Dashboard browser render/screenshot not captured (unattended run); flag OFF; no worker enablement. | `partial` |
| Segmentation (VRF) | Model + gated CRUD + UI (`7fb453bc`, `e39fb65b`), management generation fence/reconcile (`8c620e3e`), scheduler wiring (`85f1696c`), agent contract-1 (`5d556373`), VPP-only enforcement backend (`dee7528c`), route/read-back fixes (`567d1e79`), final19 apply/read-back/rollback/replay, tuple `d8743cda`. | VRF exports fail closed (not implemented); flag OFF; no management dispatch. Reboot durability verified for the enforced table, not for exports. | `partial` (enablement gate + exports) |
| Additional applications and application framework | ntopng backend handler (`d36e38bf`), management install/uninstall API + UI (`3a38093f`/`545519cf`/`46088990`), live management HTTP install/uninstall canary on X-1 (jobs 1811/1812), org query-param/null fixes (`6cb45592`, `1a0e4ad4`); Remote Worker VPN handler exists; app-diversion agent backend separate. | App framework completeness beyond ntopng/Remote Worker not enumerated or verified; no management dispatch for other apps. | `partial` |
| More enhancements based on customer input and priorities | Ongoing backlog; no discrete roadmap item. | Backlog priority decisions are product/management decisions, not code. | `roadmap` (continuous) |

## 4. Menu/route matrix summary and documentation drift

- 73 entries: 34 sidebar + 14 routes + 21 DeviceInfo sub-tabs + 4 flexiEdge UI
  sections. 0 `shipped`, 72 `partial`, 1 `placeholder` (Packet Traces:
  `DeviceTroubleshootingPanels.jsx:35`, explicit “not available in this
  build”).
- Interface Agreement mismatches already recorded: NAT is nested under
  “Firewall and NAT” with no top-level NAT entry; “Notifications” appears
  under both Account and Troubleshoot; Host OS Upgrade is an action on
  `/device-upgrade`, not a separate menu entry; five editor routes have no
  sidebar entry; probe-gated entries hide on 404/401.
- Documentation drift: the public Feature Summary marks 44 items `✅`, while
  this fork has 0 shipped at menu level and several items `partial` with an
  explicit open residual (multi-device template apply, onboarding E2E, NAT
  traversal, multi-WAN DIA). The public list can outrun this fork; the menu
  matrix and tracker rows are the source of truth. The archived sidebar may
  label an older release as “Latest version”; do not trust the TOC label.
- Source vs deployed build: backend deployed @ `1b4d5c4d` equals HEAD for
  `backend/`; served frontend `Rev 4770a06d` contains all frontend source
  changes (no `frontend/src` delta since). No build skew.

## 5. Phased proposal (not a wish list)

**Phase 0 — truthfulness and closure (no hardware, no production data).**
Keep `FEATURE-STATUS.md` as the single status source and re-run the menu
matrix on any menu/route/tab change. Decide the one placeholder explicitly:
either implement Packet Trace capture or keep the explicit “not available in
this build” and record it as a roadmap gap. Close the stale-doc purge only as
a separately approved data change: full-document backup, delete, verify active
tunnel 2 and read-back, then restore the 4/4 + 6/6 baseline. Treat feature
enablement as its own gate (NetFlow collector/org settings; VRF/app-diversion
and analytics flags), never folded into a feature commit.

**Phase 1 — 6.5.1 parity (mostly code-complete; verification remains).**
Device Templates: add multi-device/batch and full template-scope coverage.
Onboarding: implement the central wizard/orchestration and a real enrollment
E2E (the checklist alone is not a wizard). VLAN/LTE/WiFi/PPPoE UIs: finish
device apply/read-back on the lab fleet. App Store: complete the app-framework
inventory beyond ntopng/Remote Worker and re-run the management install/
uninstall lifecycle. QBR/DIA: keep the single-path canary; add the second path
only when hardware exists. HA/BGP/QoS: accepted in lab; NAT waits for a second
NAT path. Done for each feature = model/OpenAPI + UI + job/agent handler +
read-back + restart/persistence + upgrade/rollback + negative/RBAC/tenant
tests + telemetry/docs.

**Phase 2 — differentiation (implementation mostly done; enablement and two
real gaps).** NetFlow: enable with a named collector and org settings, then
flows UI/live read-back. Network Analytics: enable with a retention/scope
decision and capture the dashboard render. VRF: implement exports (currently
fail-closed) and management drift re-check for `applied` rows, then enable.
Linux app diversion: enable after an explicit policy/allowlist decision; the
final19 steering canary is already evidence. AI healing: decide the product
scope (observed-state page exists; no policy controls). Scale/platform: a
separate package with its own acceptance criteria.

Every package gate: CI green on the exact commit, review of the diff, targeted
+ default tests, lint/build, commit as `fleximanage-dev`, push existing `dev`,
read back the remote SHA, and — for deployment — pre-change backup, rollback
plan, health checks and live read-back. Lab/deployment evidence stays separate
from static findings.

## 6. Open decisions (not actions taken)

1. **Stale tunnel doc purge** — explicit data-change approval, full-document
   backup, active tunnel 2/read-back verification. Not performed.
2. **Feature enablement** — NetFlow collector destination + org settings;
   VRF/appDiversion/analytics flags. Not authorized in this run.
3. **VRF exports** — implement as a new package or keep the fail-closed
   residual documented. Not started.
4. **Packet Traces** — implement or retain the explicit placeholder. Not
   started.
5. **flexiEdge pin `f34b215`** — superseded by the final22 manifest
   (flexiagent `d0d60153`); no action.

## 7. Evidence ledger

- Commit audited: `1a4bd193` (tracker/status only); functional backend
  `1b4d5c4d`; frontend served `Rev 4770a06d`; matrix commit `fe0aeacb`.
- Last CI green: run `53116321218` on `bbcb3a53`; API token now `401`, so
  `1a4bd193` has no queryable run (docs-only delta).
- DB (2027-01-01 ~10:10Z): 4/4 connected/running/synced; 7 tunnels (6 up,
  0 pending, 1 stale num 8); 0 QoS/VRRP/netflow settings.
- Lab (~10:12Z): 4/4 ping UP; `enp4s0` DOWN; one WAN/device; shared
  `PublicIP 158.101.149.157`; no second WAN/NAT path.
- Prior acceptance evidence: `P1-6-QOS-F20`/`F22`, `P1-5-LABEL-DEFECT` +
  final22 canary, `P2-5c-final19`, `P2-4c-steering-f19`, `P1-6-BGP-STATUS`,
  `P1-6-VRRP-MULTI`, `P1-4c` install/uninstall canary.
