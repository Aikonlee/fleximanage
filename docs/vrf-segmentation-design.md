# VRF segmentation (P2-3)

Design for baseline `9f5affb7`. Pending Hermes review.

Design only. This package changes no runtime code, configuration, schema, route, UI or test. Everything after Current behavior is proposed. No lab or live acceptance is claimed.

## Current behavior

| Management surface | Evidence |
| --- | --- |
| Interfaces | `backend/models/devices.js` embeds `interfacesSchema` in `deviceSchema.interfaces`. It records name, devId, isAssigned, type, routing and ospf. VLAN children have parentDevId and string vlanTag (empty default, tags 1–4094). |
| Routing | In the same file, `staticroutesSchema` stores IPv4 destination, gateway, optional ifname (devId), metric and default-false redistributeViaOSPF/redistributeViaBGP. Device ospf and bgp are alongside interfaces. `BGPNeighborSchema` includes ip and remoteASN. |
| Dispatch | `backend/deviceLogic/routingHandler.js` applyRoutingConfig/removeRoutingConfig queue OSPF interface and BGP network changes by devId. `backend/deviceLogic/staticroutes.js:48–82` queues add-route/remove-route through deviceQueues.addJob. |
| Site-to-site and HA | `backend/models/tunnels.js` tunnelSchema pairs deviceA/interfaceA with deviceB/interfaceB and uniquely indexes num with org. `backend/models/vrrp.js:28–33,78,118` associates device/interface entries with an org. |
| Policy | `backend/models/firewallPolicies.js` firewallPolicySchema and `backend/models/qosPolicies.js` qosPolicySchema uniquely index (org, name). `backend/models/devices.js:1101–1125` holds device policy references. |
| Assembly | `frontend/src/pages/DeviceInfo.jsx:744–822` distinguishes WAN, LAN and TRUNK. In `backend/deviceLogic/interfaces.js:33–49,99,137–138,181–207`, buildInterfaces skips unmanaged, unassigned and untyped interfaces, handles WAN separately and omits VLAN MTU. validateOperations checks LTE/Wi-Fi operations. |
| Gates | `backend/configs.js:295–298` uses literal 'true' for netflowEnabled and networkAnalyticsEnabled. `backend/routes/netflow.js:16–35` checks availability and a method bit. `backend/routes/networkAnalytics.js:15–31` gates GET, checks devices permission and passes getAccessTokenOrgList to the service. |

The schemas and dispatch paths above expose no per-interface VRF/table selector, route-leak operation or per-VRF policy binding. A static route monitor can reference via.tunnelId (`backend/models/devices.js:448–475`), which conveys no table choice. Linux VRF, VPP and flexiEdge behavior is outside this repository and **UNVERIFIED**.

## Proposed goals and exclusions

Support isolated IPv4 routing domains on one device, including overlapping prefixes, named interface and VLAN bindings, static routes and explicit one-way leaks. Reserve bindings for eligible tunnel endpoints and policies subject to separate capability gates.

Exclude production rollout, cross-device tenant orchestration, agent implementation, dynamic routing inside VRFs and firewall/QoS parity. An unbound interface uses the global table. Its logical VRF is null. Preserve absent fields and existing nulls without rewriting device documents. With no VRFs, legacy configuration must remain byte-identical.

## Proposed data model

Use a separate main DB `vrfs` policy collection, one document per device-local domain. This keeps all bindings and routes under one revision and avoids dual writes to embedded device interfaces. Never infer membership from a name shared across devices.

| Field | Constraint |
| --- | --- |
| _id, org, device | ObjectIds. Require device ownership by org. Freeze org and device on creation. |
| name, description | Trim and lowercase name, require `^[a-z][a-z0-9_-]{0,31}$`, reserve global and default. Description up to 256 characters, default empty. |
| vrfId | Caller selects integer 1000–65535, unique per device. Reserve 0 for logical global only, 1–999 for system use, reject all others outside range. Reject occupied tables even inside range. Freeze on first dispatch to cover lost acknowledgements, including after first apply. |
| interfaces, subInterfaces | Arrays of canonical keys for assigned, managed LAN ports and VLAN children respectively. Verify child parentDevId and tag against inventory. No inheritance from parent. |
| routes | Array of canonical IPv4 destination CIDR, gateway, interface key and integer metric 0–65535. Require a bound egress and reachable on-link gateway. Reject duplicate destinations within a domain and redistribution. |
| exports | Optional array of {to, prefix}, default empty. Target another VRF _id on this device. Derive imports from exports. |
| tunnels, policies | Arrays of {tunnel, side} (A or B) and {kind, policy} (firewall or qos), with ObjectId references. Require local endpoint ownership and unambiguous policy scope. Reject nonempty arrays until separately qualified. |
| revision, createdAt, updatedAt | Positive integer starting at 1, increment on replacement. Server-managed UTC dates. Unique indexes (org,name) and (org,device,vrfId), ascending (org,_id) for paging and (org,device) for assembly. |

Use the DevicesService key convention described in `docs/network-analytics-design.md`, Read contract. Resolve `interface.storageName` as a literal 1–128 byte UTF-8 key without controls, replacing every dot with a colon. Reject missing, ambiguous or stale resolutions. Pin resolved devId and VLAN identity at validation and recheck before sending. Never silently rebind a reused key.

Serialize mutations per org/device through a shared generation record in the same transaction. Validate the complete resulting graph, including concurrent inventory edits. An interface may occur once across both arrays and all VRFs. Reject cross-org references, WAN/management links, bridges, VRRP, dynamic routing and conflicting legacy routes or policies. Block dependent changes until safe detachment.

Allow only exact, locally originated connected or static prefixes. Reject default, global, self, cyclic, transitive and overlapping target imports. Preserve source lookup for the next hop. Require independent authorization of any return prefix. Withdraw imports when their source disappears.

Example document, with ObjectIds and dates serialized as strings. Use the same representation for detail responses.

```json
{"_id":"000000000000000000000001","org":"000000000000000000000002","device":"000000000000000000000003",
 "name":"blue","description":"Lab LAN","vrfId":1001,"interfaces":[],"subInterfaces":["lan0:20"],
 "routes":[{"destination":"192.0.2.0/24","gateway":"10.0.0.2","interface":"lan0:20","metric":10}],
 "exports":[],"tunnels":[],"policies":[],"revision":1,
 "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"}
```

## Proposed gates and HTTP contract

Set `vrfEnabled: process.env.VRF_ENABLED === 'true'`, default OFF. OFF returns 404 on every VRF path, hides navigation and blocks all VRF sends including retries, removal and generic sync. Prevent ordinary sync from overwriting managed bindings while disabled. Recheck at dispatch. OFF alone cannot restore a device.

Follow `backend/api/openapi.yaml:10912–10931,10972–10999` for operationId, required org query and JSON schemas. Propose tag VRFs and shared detail, status and error components. All paths below start at `/api/vrfs` and require exactly one org query. IDs are 24 hexadecimal digits.

| Method and suffix | Bit | Input beyond org | Success |
| --- | --- | --- | --- |
| GET / | 1 | Optional device, limit 1–100 (default 50), cursor | 200 summary page |
| GET /{id} | 1 | None | 200 detail above |
| POST / | 2 | Detail fields except _id, org, revision and timestamps | 201 saved detail |
| PUT /{id} | 4 | Same body plus current revision, unchanged device | 200 replaced detail |
| DELETE /{id} | 8 | Required revision query | 204 empty after confirmed detachment |
| GET /devices/{deviceId}/status | 1 | None | 200 saved and observed snapshots |

Match org, id and revision atomically for changes. Return 409 for stale revision, duplicate keys, conflicting bindings or in-use deletion. Require empty bindings, routes and inbound/outbound leaks, no pending work and proof of table removal if ever dispatched. PUT of an empty domain requests retirement. Never dispatch empty drafts.

Order by ascending _id, fetch limit + 1. Sign an opaque 15-minute cursor binding caller, org, device filter, limit and last id. Reauthorize each page and seek strictly after last id. Reject unknown/repeated fields, invalid types, bad keys and tampered, expired or mismatched cursors with 400.

Exact list, pending status, matched status and conflict responses, one JSON object per line. Generation covers the whole device. Saved entries identify detail revisions. Observed entries summarize the last authenticated read, retained separately even on mismatch.

```jsonl
{"items":[{"_id":"000000000000000000000001","device":"000000000000000000000003","name":"blue","vrfId":1001,"revision":1}],"nextCursor":null}
{"device":"000000000000000000000003","generation":7,"saved":[{"vrfId":1001,"revision":1}],"observed":null,"state":"pending","errorCode":null}
{"device":"000000000000000000000003","generation":7,"saved":[{"vrfId":1001,"revision":1}],"observed":{"generation":7,"tables":[1001],"checkedAt":"2026-01-01T00:01:00.000Z"},"state":"applied","errorCode":null}
{"code":"REVISION_CONFLICT","field":"revision"}
```

## Proposed tenant isolation and RBAC

Require JWT or app-key authentication (401). Verify exact membership in `getAccessTokenOrgList(user, org, true)` including token/group restrictions. Never substitute defaultOrg or the first result. Scope every lookup, write, job and acknowledgement to verified org and applicable device. Missing or inaccessible org, object or nested reference returns identical 404 `{"code":"NOT_FOUND","field":null}`. Lookup failure returns 503 and stops work. Denied method returns 403.

Add a dedicated `vrfs` section to isolate routing authority, following `backend/models/membership.js:24–43,70,102–270` permissionMasks, setPermission and netflow entries. Propose mask 15 for account owner and account/group/organization managers, 1 for predefined viewers, 0 for none, missing or custom grants. Check the method bit server-side.

Propose idempotent `backend/migrations/vrfPermissions.js` following the backfill plan in `docs/netflow-design.md` §§7,9. Snapshot grants, fill only absent masks for verified predefined roles, leave unknowns denied, preserve explicit zero and record changed rows for reversal.

Probe availability per org with read permission before showing the Sidebar entry and DeviceInfo Configuration tab (hooks in `frontend/src/components/Sidebar.jsx:126–142,412,490` and `frontend/src/pages/DeviceInfo.jsx:702–744`). Clear on org switch. Show saved and observed state separately, restrict actions by bit and reload on conflict.

## Proposed flexiEdge wire contract — UNVERIFIED

Separate flexiEdge repository proposal only. No handler for this new contract exists in the reviewed management paths. Agent support and device artifact isolation remain unverified. Require authenticated capability negotiation and an explicitly lab-approved agent/Linux/VPP/contract tuple. Start with no approved tuples.

Serialize per device, reload ownership and generation, discard stale jobs and resolve keys against the same interface snapshot. Proposed `vrf.replace` configuration fragment for the example follows. Each domain names its member devIds and uses devId for route egress. Resolve export targets to table IDs.

```json
{"contract":1,"generation":7,"vrfs":[{"name":"blue","vrfId":1001,"revision":1,
 "members":[{"devId":"lan0.20","parentDevId":"lan0","vlanTag":"20"}],
 "routes":[{"destination":"192.0.2.0/24","gateway":"10.0.0.2","devId":"lan0.20","metric":10}],
 "exports":[],"tunnels":[],"policies":[]}]}
```

1. Reject stale generations, changed same-generation payloads, unsupported features or table collisions before mutation. Permit identical replay. Snapshot last good configuration and fence concurrent interface, route and policy jobs.
2. Quiesce affected forwarding. Withdraw obsolete leaks then routes. Create Linux VRF and VPP IPv4 tables keyed by vrfId, bind ports after VLAN creation and before addresses, install scoped routes and policy protections, then approved leaks. Prevent global fallback. Remove unused tables last.
3. Require authenticated `vrf.read` with contract and generation. Return the full fragment reconstructed from effective state. The qualified VPP-only backend creates no Linux VRF device and returns `linuxTableId: null` and `vppTableId: vrfId` for each domain. Management requires both fields with exactly those values. Compare sorted membership, routes, policies and leaks, including absence of stale managed artifacts. Only a complete current match marks applied. Queue success alone proves nothing.
4. On timeout or mismatch mark error, keep affected paths blocked and restore the last verified snapshot under a higher generation. Read again before release. On reboot restore durable generation and bindings before forwarding, invalidate prior observation and reconcile on reconnect. Unknown state stays pending and isolated.
5. For final removal send an explicit higher-generation empty vrfs array only to previously managed devices. Restore original global memberships, addresses, routes and policies, verify both planes and remove the fragment from subsequent legacy sync.

## Proposed migration, rollout and rollback

1. Review this design with flags OFF. Add indexes, permission migration and API with dispatch disabled. Add gated UI next. No default VRF rows or legacy device backfill.
2. Implement the separate agent contract and qualify each build tuple in an isolated lab. Require recorded human review before per-org opt-in. Check both org eligibility and global flag on every operation. No production activation here.
3. Freeze edits, drain stale jobs and perform verified removal while gates still permit recovery. If unreachable, retain intent and fences and escalate. Only after read-back and traffic verification revoke opt-in, turn OFF, revert UI/API and restore changed grants from snapshot. Preserve generation history across downgrade.

## Proposed acceptance matrix

| Requirement | Evidence required in a later package |
| --- | --- |
| Model, validator and reducer | Unit fixtures and Mongo races for reserved IDs, immutable IDs, normalized collisions, overlapping isolated subnets, leak rejection, deterministic ordering, concurrent binding and byte-identical legacy output. |
| HTTP and migration | Route tests for OFF 404 on all paths, 400, 401, 403, org/object 404, revision races, in-use delete, pagination and cursor replay. Run backfill twice and reverse it. |
| Tenant denial | Swap org, token group, device, nested policy, tunnel, leak target and cursor. Simulate membership failure and device transfer before retry. Assert no disclosure or send. |
| UI | Mock gated menu and device tab, org change, viewer controls, invalid form, stale edit and saved/observed divergence. |
| Dispatch | Mock OFF during retry, stale generation, unsupported build, partial failure, mismatched read and reboot reconciliation. |

### Proposed lab gates — needs_human_or_lab

| Requirement | Human-reviewed evidence |
| --- | --- |
| Any live apply and version matrix | Record agent, Linux and VPP versions, before/after tables, wire round-trip and reboot persistence for every accepted tuple. |
| Packet isolation and leak | Two VRFs with the same subnet on separate VLANs. Capture bidirectional isolation including global, then allow a distinct exact prefix one way. Prove no reverse or broader leak and verify withdrawal. |
| ACL, performance and rollback | Compare ACL allow/deny captures and throughput against a pre-agreed baseline and budget. Inject interrupted apply, restore global state, reboot and confirm original traffic and no residual artifacts. |

## Proposed open decisions and risks

- Keep caller-selected IDs or allocate centrally if device reservations differ? Reject conflicts until inventory is authoritative.
- Can tunnel payloads be isolated independently of WAN transport? Keep endpoints excluded pending two-ended evidence.
- Can firewall zones and QoS classifiers distinguish overlapping addresses? Reject affected bindings until scoped matching is proven.
- Which VLAN and tunnel MTUs preserve forwarding? Keep inherited MTU and gate exceptions on fragmentation tests.
- Can VRRP failover preserve table membership? Exclude HA participants until failover and recovery pass.
