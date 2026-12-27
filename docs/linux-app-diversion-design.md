# Linux application diversion (P2-4)

Design for baseline `ed7ac20a`. Pending Hermes review.

Design only. This package changes no runtime code, configuration, schema, route, UI or test. Everything after Current behavior is proposed. No lab or live acceptance is claimed.

## Current behavior

| Management surface | Evidence |
| --- | --- |
| Catalog and purchases | `backend/models/applicationStore.js:61–64,102–115` requires a unique identifier and versions with components. `backend/models/applications.js:29–62` stores appStoreApp, org, installedVersion, purchasedDate, pendingToUpgrade and configuration. |
| Device installation | `backend/models/devices.js:680–699,1223` embeds applications with app, identifier, status and configuration. An org purchase alone proves no device installation. |
| Remote VPN | `backend/applicationLogic/apps/com.flexiwan.remotevpn.js:55–58,165–169,190–207,318–353` checks VPN and device schemas, agent version and subnet overlap. Install queues add-app-install then add-app-config. Reconfiguration uses add-app-config and uninstall uses remove-app-install. |
| NTOP-NG | `backend/applicationLogic/apps/com.flexiwan.monitorntop.js:36–61,101–120` (commit `d36e38bf`) validates configuration, serverPort and device interface selections. getTasks combines operation parameters with getParams for the same install, config and removal messages. Interface selection for monitoring establishes no egress choice. |
| Application service | `backend/services/ApplicationsService.js:65–73,137–145,302–330,357–404,429–479,547–578` strips exposed secrets, scopes purchases by allowed orgs, selects a catalog version, dispatches uninstall before deletion, filters and validates configuration for installed devices and requests upgrades. |
| HTTP | `backend/api/openapi.yaml:10012–10014,10067–10069,10120–10127,10191–10193,10244–10245,10301–10302,10348–10350,10400–10402` defines GET /appstore, POST /appstore/purchase/{id}, GET /appstore/purchased, GET/PUT/DELETE /appstore/purchased/{id}, GET /appstore/purchased/{id}/status and POST /appstore/purchased/{id}/action. |
| App Store page | `frontend/src/pages/AppStore.jsx:19–24,37–42,50–54,74–78` loads catalog and purchases, renders purchased entries and submits purchase and removal requests. |
| Interfaces and routing | `backend/models/devices.js:46–84,236–241,315,398–441,1090,1101,1135,1180` records devId, VLAN parentDevId and vlanTag, assignment, routing and interface ospf. staticroutesSchema includes destination, gateway, ifname, metric and redistribution flags. Device bgp and ospf are separate. |
| Tunnels and policies | `backend/models/tunnels.js:304–319,395` pairs deviceA/interfaceA with deviceB/interfaceB and uniquely indexes (num,org). `backend/models/devices.js:1104–1125` holds multilink, firewall and qos references. `backend/models/firewallPolicies.js:72` uniquely indexes (org,name). |
| Gates | `backend/routes/netflow.js:16–35` checks authentication, availability and GET/PUT bits. `backend/routes/networkAnalytics.js:15–31` returns 404 when disabled and checks devices read permission. See `docs/netflow-design.md` §1 for the default-OFF convention. |

The reviewed repository exposes no device-local per-application traffic-steering selector, diversion policy binding or dispatch path. The keyword scan finds no Linux application diversion or associated capture implementation in the searched code. It cannot establish what monitoring software captures on a device. flexiEdge, Linux and container behavior is outside this repository and **UNVERIFIED**.

## Proposed goals and exclusions

Steer locally originated IPv4 traffic from an App Store installation or a named Linux process or network namespace on one flexiEdge appliance. Select source and destination prefixes, protocol and destination ports independently of default SD-WAN route selection. Send matches through one named tunnel endpoint, assigned interface or explicit global underlay. Leave forwarded traffic, other applications and unmatched flows unchanged.

Exclude agent implementation, production rollout, dynamic routing, firewall/QoS parity and container orchestration. With no diversion policies, existing device configuration and application behavior must remain byte-identical. Add no defaults to legacy documents or tasks.

## Proposed data model

Use a separate main DB collection `appDiversions`, one document per policy. Require all fields except those marked optional. Reject unknown fields.

| Field | Constraint |
| --- | --- |
| _id, org, device | Frozen ObjectIds. Generate _id server-side. Require device ownership by org. |
| name, enabled | Trim and lowercase name, require `^[a-z][a-z0-9_-]{0,31}$`. Boolean enabled defaults false. Disabled rows carry no forwarding intent. |
| subject | Freeze on creation. For kind app require application (applications._id) and identifier (resolved appStoreApp.identifier). Match org and require one device applications element with the same app, identifier and status installed. Reject pendingToUpgrade. |
| subject alternatives | For kind process or namespace require only kind and name, a case-sensitive inventory key matching `^[A-Za-z0-9_.-]{1,64}$`. Require unique authenticated device inventory resolution. Reject these variants until separately qualified. Never accept raw PIDs, paths or commands. |
| match.source, match.destination | Require at least one canonical IPv4 network CIDR, prefix length 0–32, zero host bits. Omission matches any IPv4 address on that axis. |
| match.protocol, match.ports | Require tcp or udp and inclusive destination range {from,to} with integers 1 ≤ from ≤ to ≤ 65535. Combine all predicates with AND. |
| match.interfaceMark | Optional integer 1–4294967295. Require exact equality with an inventory-approved interface mark. Omission matches any mark. Reject reserved or ambiguous marks. |
| egress | Exactly one of {kind:"tunnel",tunnel,side}, {kind:"interface",key,devId} or {kind:"underlay"}. Resolve tunnel ObjectId in org and require side A or B on this device with a valid local interface. Verify interface devId against key. Underlay explicitly selects the global path. |
| revision, createdAt, updatedAt | Server-managed positive safe integer starting at 1, increment on each replacement. UTC dates. Unique ascending (org,device,name). Ascending (org,_id) and (org,device,_id) serve paging and assembly. |

Follow the DevicesService convention in `docs/network-analytics-design.md`, Read contract. Normalize interface.storageName by replacing every dot with a colon. Treat key as a literal 1–128 byte UTF-8 string without controls. Pin assigned, managed devId and any parentDevId and vlanTag in the device snapshot. Reject missing, ambiguous, reused or stale mappings. Recheck before dispatch.

Serialize changes through a durable (org,device) record in the same transaction. Increment its generation for each changed effective set. Retain the last verified snapshot, observations and dispatch history separately. Reduce enabled rows in ascending _id order. Reject overlapping predicates for the same resolved workload, including aliases, when protocol, both prefixes, ports and marks intersect. Reject uncertain identity, unavailable targets and management path conflicts. Block dependent uninstall, upgrade, transfer or inventory changes until verified detachment. Never copy configuration or credentials.

Example document and exact 200 detail or 201 create response, with ObjectIds and dates serialized as strings.

```json
{"_id":"000000000000000000000001","org":"000000000000000000000002","device":"000000000000000000000003",
 "name":"monitor-https","enabled":true,
 "subject":{"kind":"app","application":"000000000000000000000004","identifier":"com.flexiwan.monitorntop"},
 "match":{"source":"192.0.2.0/24","destination":"198.51.100.0/24","protocol":"tcp","ports":{"from":443,"to":443}},
 "egress":{"kind":"interface","key":"wan0:20","devId":"wan0.20"},"revision":1,
 "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}
```

## Proposed gates and HTTP contract

Set `linuxAppDiversionEnabled: process.env.LINUX_APP_DIVERSION_ENABLED === 'true'`, default OFF. After authentication OFF returns 404 on every diversion path, hides diversion navigation and blocks all diversion sends including retries, reads, removal and generic sync. Fence ordinary sync against overwriting managed state. Recheck gate and org opt-in at dispatch. OFF alone cannot restore a device.

Follow `backend/api/openapi.yaml:10120–10127,10191–10193,10348–10350` for operationId, org query and status paths. Propose tag AppDiversions and components AppDiversion, AppDiversionWrite, AppDiversionPage, AppDiversionStatus and AppDiversionError. All paths start at `/api/app-diversions` and require exactly one org query. IDs are 24 hexadecimal digits.

| Method and suffix | Bit | Input beyond org | Success |
| --- | --- | --- | --- |
| GET / | 1 | Optional device, limit 1–100 (default 50), cursor | 200 summary page |
| GET /{id} | 1 | None | 200 detail above |
| POST / | 2 | JSON detail except _id, org, revision and timestamps | 201 saved detail |
| PUT /{id} | 4 | Full POST body plus current revision, frozen fields unchanged | 200 replaced detail |
| DELETE /{id} | 8 | Required revision query | 204 empty after confirmed detachment |
| GET /devices/{deviceId}/status | 1 | None | 200 saved and observed snapshots |

Atomically match org, _id and revision on PUT and DELETE. PUT enabled false requests detachment. Require disabled intent, no outstanding work and current authenticated proof of absence if ever dispatched, including lost acknowledgements. Never send a never-managed empty set. Return 409 REVISION_CONFLICT, NAME_CONFLICT, MATCH_CONFLICT, TARGET_UNAVAILABLE or IN_USE as applicable.

Order by ascending _id and fetch limit + 1. Sign an opaque cursor of at most 2048 bytes binding caller, org, normalized device filter, limit and last returned _id. Expire after 15 minutes. Reauthorize each page and seek strictly after that id. Return 400 BAD_REQUEST for invalid fields, types, ranges, repeated parameters or tampered, expired or mismatched cursors.

Exact list, pending, applied, 409, 401, 403, 404 and 503 responses follow in order. Saved lists enabled revisions. Observed summarizes the last authenticated read, retained on divergence. A successful write alone leaves changed intent pending.

```jsonl
{"items":[{"_id":"000000000000000000000001","device":"000000000000000000000003","name":"monitor-https","enabled":true,"revision":1}],"nextCursor":null}
{"device":"000000000000000000000003","generation":7,"saved":[{"id":"000000000000000000000001","revision":1}],"observed":null,"state":"pending","errorCode":null}
{"device":"000000000000000000000003","generation":7,"saved":[{"id":"000000000000000000000001","revision":1}],"observed":{"generation":7,"policies":[{"id":"000000000000000000000001","revision":1}],"checkedAt":"2026-01-01T00:01:00.000Z"},"state":"applied","errorCode":null}
{"code":"REVISION_CONFLICT","field":"revision"}
{"code":"UNAUTHORIZED","field":null}
{"code":"FORBIDDEN","field":null}
{"code":"NOT_FOUND","field":null}
{"code":"SERVICE_UNAVAILABLE","field":null}
```

## Proposed tenant isolation and RBAC

Require JWT or app-key authentication (401). The P2-4a implementation requires exactly one `org` query parameter for access-key requests and validates it through `getAccessTokenOrgList(user, org, true)`, including token org and group restrictions. UI JWT requests use the signed `defaultOrg` when `org` is omitted. An explicit `org` must match it. Validate UI membership through `getAccessTokenOrgList(user, null, true)`. In both cases, require the returned list to include the resolved org and resolve permissions against that org and its authoritative group. Scope every query, mutation, job and acknowledgement to verified org and applicable device. Return identical 404 for missing or inaccessible org, object or nested reference. Stop on lookup failure with 503. Denied method returns 403.

`backend/models/membership.js:25–43,66,70,97–102,121–126,145–150,169–174,193–198,217–222,241–246,265–270` defines permissionMasks, setPermission and predefined applications and netflow grants. Keep applications unchanged. Add dedicated `appDiversions` with GET 1, POST 2, PUT 4 and DELETE 8. Check the bit server-side. Assign 15 to account_owner, account_manager, group_manager and organization_manager, 1 to account_viewer, group_viewer and organization_viewer, and 0 to none, unknown, missing or unverified custom grants.

Propose idempotent `backend/migrations/appDiversionPermissions.js` following `docs/netflow-design.md` §§7,9. Snapshot grants, populate only absent masks on verified predefined memberships, preserve explicit zero and record affected rows. Reverse only unchanged migration writes. Flag subsequent edits for review.

Probe GET / with org and limit 1 for App Store and add device for DeviceInfo. Require read permission and 200 before showing diversion entries. Clear cached results on org or device change and discard late responses. Restrict controls by bit, separate saved and observed state and reload on 409.

## Proposed flexiEdge wire contract — UNVERIFIED

No management handler exists for this contract. A separate flexiEdge repository change is required. Negotiate authenticated session capability `appDiversion` with contract, agentBuild, linuxBuild, vppBuild and identityKinds. Require exact lab-approved (agentBuild,linuxBuild,vppBuild,contract,identityKind) tuples for each subject. Start with an empty allowlist. Invalidate on disconnect. Require qualified removal support for previously installed kinds.

Serialize per device. Reload ownership, generation, installation and pinned inventory before sending `app-diversion.replace`. Resolve the application to its device-local installation by identifier. Process and namespace subjects use {kind,name} only after qualification. All workload matching is **UNVERIFIED**. Translate interface keys to devIds and tunnel references to {kind:"tunnel",num,side,devId} using the local endpoint. Preserve underlay explicitly.

```json
{"contract":1,"generation":7,"policies":[{"id":"000000000000000000000001","revision":1,
 "subject":{"kind":"app","identifier":"com.flexiwan.monitorntop"},
 "match":{"source":"192.0.2.0/24","destination":"198.51.100.0/24","protocol":"tcp","ports":{"from":443,"to":443}},
 "egress":{"kind":"interface","devId":"wan0.20"}}]}
```

1. Persist the highest generation. Reject stale generations, changed same-generation payloads, unsupported identities and collisions before mutation. Permit identical replay. Snapshot last good state and fence concurrent app, interface, tunnel and policy jobs.
2. Quiesce affected flows. Bind verified local workload identities, install egress routes and selectors, then withdraw superseded artifacts. Preserve unrelated forwarding and security controls. Block matches if the selected target fails. Never fall back implicitly.
3. Require authenticated `app-diversion.read` with `{"contract":1,"generation":7}`. Return the full replace fragment reconstructed from effective workload bindings, filters and routes. Compare every field and verify absence of stale artifacts. Only a complete current match marks applied and releases traffic. Queue success proves nothing.
4. On timeout, failed apply or mismatch mark error with TIMEOUT, APPLY_FAILED or MISMATCH. Keep affected traffic blocked. Restore the last verified snapshot under a higher generation and read again before release. Retain failed intent separately from recovery observations. On reboot restore the durable fence before forwarding, invalidate stale observations and reconcile on reconnect.
5. For final removal send `{"contract":1,"generation":8,"policies":[]}` after generation 7 only to previously managed devices. Restore original routing and filtering. Verify empty read-back and restored traffic before releasing dependencies. Omit the fragment from subsequent legacy sync.

## Proposed migration, rollout and rollback

1. Keep flags OFF. Add indexes, snapshot and backfill permissions, then stage the API without dispatch. Add gated UI next. Create no default rows and rewrite no legacy device or application records.
2. Implement the separate agent contract and qualify each tuple in an isolated lab. Require human approval before lab org opt-in. Check global gate and org eligibility on every operation. No production activation.
3. Freeze edits, drain stale work and perform verified removal while gates permit recovery. Retain intent and fences for unreachable devices and escalate. Only after read-back and traffic verification revoke opt-in, turn OFF, revert UI/API and restore changed grants. Preserve generation history across downgrade.

## Proposed acceptance matrix

| Requirement | Evidence required in a later package |
| --- | --- |
| Model, validator and reducer | Unit fixtures and Mongo races for frozen fields, installation identity, CIDR and port boundaries, overlapping marks and prefixes, VLAN key reuse, endpoint side, deterministic order and byte-identical legacy output. |
| HTTP and migration | Cover OFF 404 on all six operations, 400/401/403/404/409/503, exact success bodies, cursor expiry and replay, concurrent replacements and deletion after lost acknowledgement. Run backfill twice and reverse it. |
| Tenant denial | Swap org, group, device, purchase, identifier, tunnel and cursor. Inject membership failure and transfer before retry. Assert no disclosure or send. |
| UI | Mock both probes, org switches, stale responses, viewer controls, invalid selectors, conflict reload and saved/observed divergence. |
| Dispatch | Mock empty allowlist, OFF during retries, removal and generic sync, stale generations, partial apply, mismatched reads, reboot and verified recovery. |

### Proposed lab gates — needs_human_or_lab

| Requirement | Human-reviewed evidence |
| --- | --- |
| Per-app steering and restoration | Record builds and identity mapping. Compare before, during and after `ip route`, `ip rule`, `nft list ruleset` and container network namespace inspection. Capture each target and default path for matching traffic, adjacent ports, another app and forwarded controls. Verify return traffic and complete restoration after removal. |
| Reboot persistence | Reboot during apply and after removal. Capture startup traffic, generation and authenticated reads. Prove no transient fallback or resurrected rule. |
| Concurrent change | Race policy replacement, interface edits and tunnel loss. Replay an older job and verify only the authorized final generation forwards. |
| Upgrade and rollback | Interrupt app and agent upgrades. Verify dependency fences, recovery snapshot, empty replacement and legacy behavior after downgrade. |
| HA/VRRP | Capture failover and failback on both peers. Exclude HA until identity ownership and absence of duplicate or bypass traffic are proven. |
| Throughput | Compare throughput, latency, loss and CPU with diversion absent, active and removed under identical load against pre-agreed budgets. |

## Proposed open decisions and risks

- Which stable identity survives process restart or namespace reuse? Reject ambiguous workload mappings.
- Does matching occur before or after IPsec encapsulation? Exclude encrypted paths until captures establish ordering.
- Can firewall and QoS retain classification on every target? Block conflicting bindings pending evidence.
- Can an upgrade preserve installation identity? Require verified detachment before upgrade or uninstall for now.
- Can a policy-managed tunnel change transport safely? Exclude moving endpoints until path changes are fenced.
- Which interface marks remain stable across reboots and other policy writers? Reject unreserved allocations.
