# Lab topology execution runbook — P1-6-NAT and P1-5 multi-WAN DIA

Status: preparation only. This document records how to construct the two missing lab
topologies and what evidence makes them pass. It is not a record of an executed test.
As of 2027-01-01 14:50Z no device, interface, tunnel or management configuration was
changed for this document, and no acceptance is claimed.

Current blocker: every appliance has exactly one usable WAN (`enp2s0`, DPDK-bound) and
one LAN (`enp3s0`); `enp1s0`/`enp4s0` are DOWN with carrier 0. All four devices share
one public address (`158.101.149.157`, Full Cone, distinct STUN ports) on one flat
`192.168.100.0/24`. There is no second uplink and no second NAT path. A physical
cable/second uplink or a second upstream with a distinct public address is required;
the management VM and jump host cannot create one remotely.

## 1. Fleet and baseline facts

| Device | management `_id` | WAN | LAN |
| --- | --- | --- | --- |
| X-1 | `6b0e512008fefa2565923d72` | `192.168.100.157/24` (enp2s0) | `192.168.1.1/24` |
| X-2 | `6b0e65debde0db0dd0c8154e` | `192.168.100.113/24` (enp2s0) | `192.168.2.1/24` |
| X-3 | `6b10239bf4dd2de177ff718e` | `192.168.100.175/24` (enp2s0) | `192.168.3.1/24` |
| X-4 | `6b14e96ec35aa982976a4c0b` | `192.168.100.171/24` (enp2s0) | `192.168.4.1/24` |

All run agent `6.6.7` / VPP `26.02-rc0`. Baseline: 4/4 devices connected/running/synced,
6 active tunnels in a full mesh (num 2 X-1↔X-2, num 3 X-2↔X-3, num 4 X-3↔X-4,
num 5 X-1↔X-3, num 6 X-2↔X-4, num 7 X-1↔X-4), 0 pending, plus one inactive stale
document num 8 (X-1↔X-2, `down`, not pending, zero references in all collections).
All WAN `PublicIP` values are `158.101.149.157` with distinct STUN ports, so
`shouldUsePrivateTunnelIps` selects private endpoints for every tunnel.

Jump host: `boler@100.96.0.16` (`boler-RESCUER-R720-15IKBN`), Wi-Fi
`192.168.100.163/24`, `enp4s0` DOWN, `/dev/ttyUSB0` attached (X-1 serial console).
Serial/console access is required for any destructive reinstall; confirm the target
identity (`fwagent_conf.yaml` UUID == management `machineId`) before it.

## 2. Validity gate (read before any test)

A NAT-traversal or multi-WAN result is only a PASS when the new path presents a
**distinct STUN `PublicIP`** and, for a two-NAT test, a **distinct NAT layer/mapping**
that the agent actually observes. If the second WAN still reports the same
`158.101.149.157`, or the "second NAT" is the same upstream, the topology does not
exercise public-endpoint selection or NAT traversal:

- record the result as **INVALID**, not PASS, and do not count it toward P1-6-NAT or
  P1-5;
- do not use a per-tunnel `usePrivateEndpoints` override to force a public path while
  `PublicIP` values are equal — the current selector returns private (fail-closed) and
  forcing would test an unverified path.

With distinct `PublicIP` values the default selection is public; no forcing flag is
needed. The per-tunnel `advancedOptions.usePrivateEndpoints` opt-in exists only for the
opposite direction (private endpoints when PublicIPs differ, with same-LAN
verification) and has an in-place reprovision plus rollback path.

## 3. Preflight snapshot (read-only, before any change)

1. From the jump host: ping all four WANs; record `vppctl show interface` for `vpp1`
   and `vxlan_tunnel*`, `vtysh -c 'show ip ospf neighbor'` counts, and VPP MainPID.
2. From management: read the device list with `_id`, WAN/LAN `ip`/`mask`/`devId`,
   `PublicIP`/`PublicPort`, and every tunnel's `num`, `deviceA`, `deviceB`,
   `deviceAconf`/`deviceBconf`, `status`, `isPending`, `updatedAt`.
3. Record a per-device config snapshot (agent configuration or a management-side
   exported config) and the current tunnel list so rollback can restore it.
4. Confirm 4/4 connected and 6/6 tunnels up before starting. If the baseline is not
   intact, stop and repair it first.

## 4. P1-6-NAT — two-NAT / public-endpoint traversal

### 4.1 Construct the path (requires physical work)

Preferred: give one device (e.g. X-2) a second WAN (`enp1s0`) connected to an upstream
that presents a **different public address** (second ISP link, VPS router, or separate
NAT with its own public IP). Assign WAN2 static address/gateway/DNS through management
so the device interface is the source of truth; do not modify the existing WAN1.

Alternative: cable X-2 to a second device acting as upstream NAT. This creates a second
NAT hop, but it only counts when the upstream presents a distinct public address for
X-2's STUN probe. If it does not, the test is INVALID (section 2).

### 4.2 Verify the new path

- Management shows X-2 with two WAN interfaces, the new one assigned, with the expected
  IP/mask/gateway.
- STUN/agent probe reports `PublicIP` for WAN2 different from WAN1 and from the other
  three devices; record the NAT type and mapping port.
- Underlay reachability to the peer WAN and to the new upstream; no existing tunnel
  disturbed.

### 4.3 Create or reprovision one tunnel

Use one pair only (e.g. X-1↔X-2). With distinct PublicIPs the default endpoint
selection is public; create the tunnel or use the authorized per-tunnel endpoint
reprovision with an explicit target guard (`num`, `deviceA`, `deviceB`,
`interfaceA`, `interfaceB`) so only that tunnel moves. The reprovision preserves the
original `_id`, `num`, device/interface order and PSK keys; use the rollback endpoint
if it does not converge.

Do not delete/recreate a tunnel to force endpoints: deletion clears keys and slot reuse
may change identity.

### 4.4 Dataplane and NAT evidence

At two times, record deltas (not cumulative counters):

- both device conf flags true, management `status: up` with nonzero RTT from an
  independent read (management API/Mongo), not a UI screenshot;
- OSPF Full on the expected neighbors, bidirectional protected `/31` ping both ways;
- VPP VXLAN/GRE up and in the right bridge domain, ESP encrypt/decrypt and VXLAN
  encap/decap deltas on both endpoints;
- NAT-specific: outbound-initiated flow through the tunnel, inbound-initiated flow
  after endpoint mapping, mapping change/blocked probe, and asymmetric behavior if the
  upstream is symmetric; record which NAT type STUN reports;
- management tunnel `status` from the agent RTT, not from OSPF alone.

### 4.5 Rollback

Use the per-tunnel endpoint reprovision rollback, remove the test tunnel/interface
changes, restore any stale pending flags only after the device is synced, re-dispatch
tunnels if a partial state remains, and re-verify 4/4 connected / 6/6 up with both
conf flags and 0 pending. Keep the pre-change snapshot as the rollback handle.

## 5. P1-5 — multi-WAN DIA / QBR path selection

Single-path QBR selection is already accepted on X-1 (final21/final22, `fwabf` labels
and link-quality groups). The missing acceptance is **multi-WAN DIA failover/breakout**.

1. Preflight as section 3.
2. Add a second uplink/WAN to one device with a distinct path (section 4.1), or a
   second labelled path on an existing WAN/tunnel if the test only needs two paths of
   different quality.
3. Create two path labels (e.g. DIA label on WAN1, tunnel label on a labelled tunnel)
   and an ML policy with `link-quality` action groups plus a DIA breakout policy for a
   test prefix (for example `198.51.100.0/24`).
4. Verify initial selection (group 0), then degrade one path through the agent's own
   `fwabf quality` or blocked probe probes: traffic must move to the other group with
   0 drops; degrade the other path and verify return; restore both and verify recovery
   to group 0. Repeat for DIA traffic to the test prefix.
5. Multi-WAN DIA breakout: verify traffic to the DIA network uses the selected path and
   that failover moves it without a management stop/start; record per-path counters and
   OSPF continuity (no VPP restart; MainPID unchanged).
6. Rollback: delete the test policy/labels, restore interface config, clear any stale
   pending flags after sync, and re-verify baseline. If a label-only change is used,
   remember the fixed agent behaviour: `modify-interface` must update labels in place
   (no remove/add split, no VPP restart).

## 6. Acceptance criteria and evidence

| Result | Required evidence |
| --- | --- |
| PASS | distinct PublicIP/NAT layer observed; in-place or new tunnel up with both conf flags; nonzero RTT; OSPF Full; bidirectional pings; counter deltas consistent; management status read independently; rollback restores baseline |
| INVALID | second WAN/NAT not distinct (same PublicIP or same upstream); no underlay path; test did not exercise the intended path — record and do not count |
| FAIL | tunnel down despite distinct paths, one-sided NAT failure, OSPF flap, VPP restart, or unexpected delete/recreate; roll back and record the exact fault |

Every run must record: timestamp, device UUIDs, WAN2 IP/PublicIP/port/STUN NAT type,
tunnel `num`/endpoints, both conf flags, status/RTT, OSPF neighbor counts, VPP PID
before/after, counter deltas, the exact API/job IDs, and the rollback result. A green
mock/unit test is not acceptance; only device-side and management read-back evidence counts.

## 7. Safety

- One pair/one device at a time; keep the other tunnels untouched.
- Use in-place endpoint reprovision with a target guard and its rollback; never
  delete/recreate a tunnel to change endpoints.
- Snapshot every touched interface/route/tunnel before the change; keep the snapshot as
  the rollback handle.
- Stop and restore if OSPF flaps, VPP restarts unexpectedly, or a device drops from
  management; do not stack a second change on top of an unstable baseline.
- Destructive reinstall requires the out-of-band console identity check and a verified
  power/recovery path first.