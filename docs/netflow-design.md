# P2-1 NetFlow export and query contract

## 1. Status and scope

Design only. This package adds no runtime code. All names and behavior below are proposed unless identified as existing conventions.

Mirror `brokerPreDispatchFenceEnabled` in `backend/configs.js` with
`netflowEnabled: process.env.NETFLOW_ENABLED === 'true'`. Default **OFF**.
After JWT verification, OFF returns 404 for every NetFlow route, hides navigation,
opens no collector socket and starts no reconciliation. Workers recheck before
every send, including retries. Never fall back to generic device sync.

ON permits management staging. Until P2-1d passes lab acceptance, ship an empty
compiled allowlist of accepted (agent build, VPP build, wire version) tuples.
No flag alone can authorize enablement, dispatch, lease renewal or ingestion.
Reject missing evidence. A disconnected exporter may finish an existing lease
within 120 seconds. Use confirmed disable before planned shutdown.

## 2. Goals and non-goals

Configure one IPv4 UDP destination per device for NetFlow v5, v9 or IPFIX
(wire version 10). Show recent unidirectional IPv4 flow counters and distinguish
saved intent from observed device state. Exclude packet contents, IPv6, sampling,
billing-grade accounting, historical rollups, arbitrary Internet destinations,
third-party collector queries and changes to unrelated broker behavior.

## 3. Architecture and isolation

1. **flexiEdge/VPP** exports ingress flows over a protected, anti-spoofed
   network. All device behavior is **UNVERIFIED** in the separate flexiEdge repo.
2. **flexiManage** runs a dedicated collector process outside Express. Each
   process binds one local IPv4/port. Require an operator-managed JSON array
   at `NETFLOW_BINDINGS_FILE` with string `orgId`, `deviceId`, `sourceIp`,
   `collectorIp` and integer `collectorPort` per entry. Share the manifest
   with management. Reject duplicate devices or ambiguous source/destination
   tuples at startup. Require exact destination match on enable. UDP provides
   no identity guarantee. Without enforced per-device source isolation, keep OFF.
3. Resolve sender by binding, verify current ownership, enabled revision and
   unexpired accepted read-back before storing each batch. Never trust tenant
   identifiers in packets. Decode fixed v5 records and v9/IPFIX templates
   keyed by binding, version, domain/source ID and template ID. Expire templates
   after 10 minutes, flush on restart or exporter reset, drop unknown templates,
   malformed data and unsupported records. Require template refresh every minute.
4. **flexiManage** writes normalized records to MongoDB. Its authenticated query
   API feeds React. UDP loss and duplicates are possible. A saved setting,
   successful dispatch and received traffic are three separate observations.

## 4. Data model draft

Follow `backend/models/linkMonitors.js` with Mongoose Schema, ObjectId string
getter, `timestamps: true`, explicit validators and schema indexes. Register both
models via `require('../mongoConns.js')().getMainDB().model(name, schema)`.
Pin collection names below. Main DB for bounded telemetry is a proposal subject
to capacity testing. Both collections require `org` (Schema.Types.ObjectId,
ref `organizations`) and `device` (Schema.Types.ObjectId). All fields required
without defaults unless specified. Numbers are safe integers.

| Collection | Fields and defaults | Indexes |
|---|---|---|
| netflowSettings | enabled Boolean false, collectorIp String, collectorPort Number 2055, version Number 9, revision Number 1, state String pending, appliedRevision Number 0, optional checkedAt and leaseUntil Date, optional errorCode String | unique ascending (org, device), no TTL |
| netflowFlows | version Number, srcIp and dstIp String, srcPort, dstPort and protocol Number, bytes and packets String, receivedAt and expiresAt Date | (org 1, device 1, receivedAt -1, _id -1), separate expiresAt ascending TTL with expireAfterSeconds 0 |

Use canonical IPv4 strings, ports 0–65535 (zero for portless flows), protocol
0–255 and unsigned 64-bit decimal counter strings without leading zeros except
"0". Stamp receivedAt at ingestion. Add `NETFLOW_RETENTION_DAYS` (integer 1–30,
default 7, invalid stops collector startup) to compute expiresAt in UTC.
Changes affect new rows only. Filter expired rows immediately despite TTL lag.
Purge both collections on device removal or transfer and revoke its binding first.

## 5. HTTP contract

Mount `/api/netflow` in `backend/expressserver.js` after `auth.verifyUserJWT`.
Use a case-sensitive router factory like `backend/routes/componentCandidates.js`,
with scoped permission middleware in place of its verifyAdmin. Global
verifyPermission is commented out. Follow `backend/controllers/LinkMonitorsController.js`
by injecting Service and awaiting Controller.handleRequest with request,
response and the matching service method.

Require a Bearer JWT (missing or invalid 401). Resolve the authenticated
default account and default organization server-side. Require that organization
to belong to the account and use its authoritative group for membership lookup.
Missing context, non-member or insufficient bit returns 403. Reject tenant
overrides. Validate deviceId as 24 hexadecimal characters (400). Look up
device within that org before any operation. Unknown and cross-org IDs both
return 404. Include org and device in every read, write, job and acknowledgement.

Add `netflow` to Permissions (Number 0–15) and every preDefinedPermissions
entry in `backend/models/membership.js`. Check the method bit after
getUserPermissions takes the maximum applicable stored mask. Missing grants zero.

| Roles | setPermission(get, post, put, del) | Mask |
|---|---|---|
| none | (0,0,0,0) | 0 |
| account_owner, account_manager, group_manager, organization_manager | (1,0,1,0) | 5 |
| account_viewer, group_viewer, organization_viewer | (1,0,0,0) | 1 |

All paths below append to `/api/netflow/devices/{deviceId}`. GET takes no
body. Reject unknown fields, repeated parameters, malformed JSON and wrong
types with 400. Responses are JSON. Application errors use
`{"code":"INVALID_PORT","field":"collectorPort"}` with field null for
non-field errors. Use uppercase snake case HTTP reason names for other errors
unless specified below. Unexpected storage failure returns 503.

**GET /settings** (bit 1, no query) returns 200 with the following shape.
Before creation return the same defaults with collectorIp null, revision 0,
state "unconfigured" and enabled false.

```json
{"enabled":false,"collectorIp":"192.0.2.10","collectorPort":2055,"version":9,
 "revision":1,"state":"pending","appliedRevision":0,"checkedAt":null,
 "leaseUntil":null,"errorCode":null}
```

**PUT /settings** (bit 4, no query) requires application/json (otherwise
415) and exactly these fields.

```json
{"enabled":true,"collectorIp":"192.0.2.10","collectorPort":2055,"version":9,"revision":1}
```

Require Boolean enabled, canonical unicast IPv4 literal, integer port 1–65535
(0 or 65536 returns 400 INVALID_PORT), integer version 5, 9 or 10 (other
versions return 400 UNSUPPORTED_VERSION), nonnegative safe integer revision.
Enabling requires a binding and accepted current capability (409 EXPORT_UNAVAILABLE).
Allow disabled drafts without either. Atomically match revision, increment by
one and set pending, clearing error and lease, retaining prior observation.
Revision zero creates only. Stale or duplicate create returns 409 REVISION_CONFLICT.
Return 200 with the saved GET representation. Pending can persist while
dispatch is gated. No synchronous application guarantee.

**GET /flows** (bit 1) requires from and to as UTC ISO timestamps with
milliseconds and Z, selecting receivedAt in [from,to), positive span at most
24 hours. Optional limit is decimal 1–500 (default 100). Optional cursor is
base64url JSON containing the last returned receivedAt and id. Validate both
as above, reject invalid ranges or cursors with 400. Sort descending by
(receivedAt,_id), resume strictly below that pair within the original filters
and authorized scope. Fetch one extra row to detect continuation. Return 200,
including empty items, with nextCursor null at end.

```json
{"items":[{"id":"000000000000000000000001","receivedAt":"2026-01-01T00:00:00.000Z",
 "version":9,"srcIp":"192.0.2.1","dstIp":"198.51.100.2","srcPort":50000,
 "dstPort":443,"protocol":6,"bytes":"4096","packets":"4"}],"nextCursor":null}
```

## 6. Agent and device contract

**Proposed, UNVERIFIED, separate flexiEdge repository.** Require authenticated
session advertisement `{"netflow":{"contract":1,"versions":[5,9,10],"agentBuild":"a","vppBuild":"b"}}`.
For enable, match exact accepted builds and requested version. Invalidate on disconnect.
Unknown contract majors fail closed. Queue job `netflow.reconcile` with only
orgId, deviceId and revision. Serialize per device, reload intent and discard
stale work. Send task `netflow.configure` with this body.

```json
{"contract":1,"revision":2,"enabled":true,"collectorIp":"192.0.2.10",
 "collectorPort":2055,"version":9,"leaseUntil":"2026-01-01T00:02:00.000Z"}
```

Disable requires an accepted build pair and contract but bypasses destination
and requested-version checks. It sends enabled false and null lease, stopping all export regardless
of previous destination. Persist highest revision and configuration. Reject
older revisions or same revision with changed configuration. Allow identical
replay and later lease renewal. Require synchronized clocks for enable, reject expired
or over-120-second leases and stop on clock loss, expiry or reboot until renewed.

After configure send `netflow.read` with contract and revision. Both return
`{"contract":1,"revision":2,"ok":true,"errorCode":null,"actual":null}`.
Read success replaces actual with the effective configure body from device
state. For disable compare only contract, revision, enabled and null lease.
Only matching read-back advances appliedRevision and sets state applied,
checkedAt and leaseUntil. Guard updates by current revision. Failure sets
state error with UNSUPPORTED, INVALID_CONFIG, APPLY_FAILED, TIMEOUT or
MISMATCH and clears lease. Use 10-second task timeout. Reconcile pending,
failed and enabled settings every 60 seconds including after restart.
Treat elapsed enabled leases as pending until reconfirmed.

## 7. Persistence, upgrade and rollback

MongoDB retains intent, observations and unexpired history across restarts.
Rebuild work from settings and wait for fresh sessions. Never infer live
export from persisted state alone.

- Upgrade OFF. Create collections and indexes, snapshot membership grants,
  then idempotently populate missing netflow masks for verified predefined
  memberships. Leave custom grants at zero. No legacy flow import.
- Before downgrade disable each exporter, confirm read-back and packet silence,
  or wait out leases. Turn OFF across processes, drain stale jobs, stop the
  collector and remove bindings. Revert UI, API and worker independently.
  Revert agent after confirming export stays stopped on reboot.
- Restore changed grants from snapshot. Keep settings for re-upgrade and
  retain TTL until history expires. Drop dedicated collections and indexes
  only after approved disposal. Never reset revisions while agents retain them.

## 8. Acceptance matrix

| Category | Concrete check | Environment |
|---|---|---|
| Model/API | Race revision-zero PUTs, verify one winner and GET defaults | Offline, local Mongo |
| UI | Hide gated menu, enforce read-only viewer and reload after conflict | Offline, mocked |
| Job/agent handler | Replay stale job, reject unknown build, capture each advertised wire format | Offline mocks + lab |
| Read-back | Inject mismatched destination, verify error, compare live VPP state | Offline + lab |
| Restart persistence | Restart services, verify history, reboot edge and observe lease enforcement | Local Mongo + lab |
| Upgrade/rollback | Run backfill twice, restore grants, verify downgrade silence | Offline + lab |
| Negative tests | Exercise invalid ports, version 8, malformed templates and OFF retries | Offline |
| RBAC | Assert 401, non-member 403, viewer PUT 403 and manager success | Offline |
| Multi-tenant isolation | Swap device IDs and cursors, spoof source across protected paths | Offline + lab |
| Telemetry | Count accepted records and drops by reason, verify TTL and load limits without logging flow contents | Local Mongo + lab |
| Docs | Replay examples against fixtures and rehearse disable procedure | Offline + lab |

## 9. Bounded implementation packages

Proposed files relative to each repository. Each package includes its matrix checks.

- **P2-1a** — backend/configs.js, backend/expressserver.js, backend/models/{membership,netflowSettings}.js,
  backend/routes/netflow.js, backend/controllers/NetflowController.js,
  backend/services/NetflowService.js, backend/migrations/netflowPermissions.js,
  backend/tests/netflowSettings.test.js. Done when gated GET/PUT, migration,
  conflicts and isolation pass with zero dispatch.
- **P2-1b** — backend/models/netflowFlows.js, backend/netflow/{collector,bindings,decoder}.js,
  backend/tests/netflowFlows.test.js and extend the same config/router/controller/service.
  Done when fixtures cover all versions, TTL, binding rejection and pagination.
  Production acceptance list remains empty.
- **P2-1c** — frontend/src/components/{Sidebar,Netflow,Netflow.test}.jsx and
  frontend/src/api/netflow.js. Register /dashboards/netflow beside Traffic PPS/BPS
  in Dashboards with permKey netflow. Probe settings for the selected device
  before showing navigation. Done when settings, observed status, time filtering,
  pagination and error states pass mocked checks.
- **P2-1d** — backend/netflow/{reconcile,acceptedBuilds}.js,
  backend/tests/netflowReconcile.test.js, separate flexiEdge proposed
  netflow/{handler,exporter}.py and tests/test_netflow.py, docs/netflow-runbook.md.
  Wire startup and session hooks. Done only with recorded lab packet captures,
  read-back, isolation, expiry, restart and downgrade results per accepted tuple.
  Keep default OFF.

## 10. Open questions

- Which agent/VPP builds support each format, durable revisions and lease enforcement?
- Which deployment paths guarantee source isolation and synchronized clocks?
- What ingest rate and retention can the main database sustain under normal management load?
- Where are the frontend route registry, worker startup, device lifecycle and agent task registration hooks?
- How can existing custom memberships be distinguished from predefined grants during migration?
