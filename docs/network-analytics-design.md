# Network Analytics expansion (P2-2a)

Design for baseline `4b88c796`. Pending Hermes review.

## Current behavior

- In `backend/models/analytics/{deviceStats,applicationStats}.js`, both analytics DB models carry required org, optional device, UTC epoch time and free-form stats. Device rows also carry mixed tunnels and health. Application rows require an app identifier. Both TTL indexes use **createdAt**, with `analyticsStatsKeepTime` defaulting to 7,200 seconds in `backend/configs.js`. The storage interval defaults to 300 seconds (`analyticsUpdateTime`, see `backend/periodic/deviceStatus.js`). Actual index settings can differ.
- `backend/routes/deviceStats.js` fixes the lower bound at now minus 7,200 seconds for `/devicestats` and `/devicestats/:deviceId`. Both sum interface rates by time. `frontend/src/pages/dashboards/TrafficDashboard.jsx` polls the former every minute for the last two hours of combined RX and TX.
- `backend/api/openapi.yaml` lists `/devices/statistics` and `/devices/{id}/statistics`, `/devices/{id}/tunnelstats`, `/devices/{id}/health`. In `backend/services/DevicesService.js`, queryDeviceStats, queryDeviceTunnelStats and queryDeviceHealth support optional time bounds (inclusive end), interface or tunnel filtering where applicable, and health projection. Wider queries cannot restore expired samples.

## Proposed scope

Provide tenant-isolated, durable interval summaries for 24h, 7d and 30d views across organizations (one per request), devices, interfaces, tunnels, health and applications. P2-1 already has a [separate gated NetFlow design](netflow-design.md), settings, flow storage, collector library and UI. Exclude flow records, exporter or control-plane changes and production rollout. Everything below is proposed.

## Storage and reduction

Use the explicit analytics DB collection `networkAnalyticsRollups`. Store one metric per series per closed UTC bucket. For event seconds t and interval s, start = floor(t / s) × s. Include start and exclude end.

| interval (seconds) | input | maximum query span | retain after bucket end |
| --- | --- | --- | --- |
| 300 | raw samples | 24h | 8 days |
| 3600 | twelve possible 300s children | 30d (including 7d) | 35 days |

- Unique compound index and replacement key, in order, ascending: `{org, scope, device, subject, metric, interval, start}`. Use ObjectIds for org and device (explicit null device for org scope), enum strings for scope and metric, string subject (interface storage key, tunnel key, app identifier or empty string), integer seconds for interval and start. This index serves equality filters followed by the time range. Add `{org:1,interval:1,start:1}` for rebuilding hours across series.
- Require finite numeric sum, min, max, positive integer count, BSON Dates updatedAt and expiresAt. Set expiresAt from bucket end plus retention, never from write time. Single-field TTL index `{expiresAt:1}` with expireAfterSeconds 0. Filter expired rows on reads despite asynchronous deletion. Leave raw TTL unchanged.
- Deduplicate each source by org, device, time and (for applicationStats) app, taking greatest (updatedAt, _id). Reject missing identity or invalid time. At each timestamp extract finite rx_bps, tx_bps, rx_pps and tx_pps from deviceStats.stats per interface. Sum reporting interfaces for device and reporting devices for org **before** reducing over time. Keep tunnels separate using the same rates plus rtt and drop_rate from tunnels. Health uses numeric cpu, mem, disk and temp from health. For applicationStats emit proposed metric `reported` = 1 per observed app timestamp with a stats object. Its count measures reporting frequency, never traffic or uptime.
- For each series accumulate sum, count and extrema over valid timestamp values. Merge children by adding sums and counts and taking outer extrema. Return sample mean = sum/count. Never sum rates across time or average child means. Omit missing observations, count malformed values and leave empty buckets absent. Partial coverage can depress totals.

## Read contract

Propose `GET /api/network-analytics/series` behind a new default-off `networkAnalyticsEnabled` flag. Return 404 when off. Use existing JWT/app-key authentication (401), then `verifyPermission('devices', 'get')` (403 on denial). Require explicit org and confirm exact membership in `getAccessTokenOrgList(req.user, org, true)` including token org/group restrictions. Never substitute defaultOrg or take the first allowed org. Verify device by both org and _id. Return identical 404 for missing or inaccessible org/device. Fail closed on lookup errors. Bind every query and page to the verified org and full series key.

| Query | Rules |
| --- | --- |
| org, scope, metric | Required. IDs are 24 hex digits. Select one scope and one metric from the mapping above. |
| device, interface, tunnel, app | org scope forbids all selectors. All other scopes require device. device and health take no further selectors. interface, tunnel and application each require only their corresponding extra selector. Use literal keys of 1–128 UTF-8 bytes without controls, normalizing interface dots to colons as in DevicesService. |
| from, to, interval | Required integer UTC seconds, 0 ≤ from < to ≤ now. Both bounds must align to interval 300 or 3600. Enforce table span and retention (from + interval + retention > now). Use [from,to). |
| limit, cursor | Integer limit 1–500, default 200. Optional opaque signed cursor ≤ 2048 bytes binds normalized filters, bounds, caller and last start, expires after 15 minutes. Reauthorize and seek strictly after last start in ascending order. Fetch limit + 1 to detect another page. |

Return 400 for invalid combinations, unknown or repeated parameters, bad ranges and invalid, expired or mismatched cursors. Return 200 with empty points for authorized series without data. Example with one observed bucket and a gap follows.

```json
{"org":"0123456789abcdef01234567","scope":"org","device":null,"subject":"","metric":"rx_bps",
 "from":1800000000,"to":1800000600,"interval":300,
 "points":[{"start":1800000000,"mean":120,"min":120,"max":120,"count":1}],"nextCursor":null}
```

Echo normalized series fields and bounds. nextCursor is a string or null. Pages are live and corrections may require a refetch. The new route reads only rollups. Existing /devicestats and OpenAPI routes keep their response arrays, time semantics and permissions.

## Worker and backfill

P2-2c delivers **library functions only** with injected clock and storage. No bootstrap, timer, queue registration or automatic backfill. A later separately approved gate would invoke the following schedule.

1. Every five minutes, lease one org exclusively with fencing against stale writers. Replay the last 30 minutes of closed five-minute buckets plus unprocessed buckets since the durable org checkpoint. Scan both raw models by exact org and time ≥ start, time < end. Require query-plan evidence for proposed source indexes `{org:1,time:1,_id:1}` before scheduling.
2. Recompute complete buckets, replace by unique key with upsert and remove obsolete keys only after a successful complete scan. Rebuild affected closed hours from retained children, including the previous hour at rollover. Advance checkpoint only after both levels succeed. Retry partial writes by replaying the same range. Never increment stored totals on retry.
3. Allow explicit org and aligned range backfill through the same lease and reducer. Beyond automatic overlap, accept corrections only with complete source coverage. Check actual TTL and ingestion history first. Skip and report uncertain or expired ranges, preserving prior summaries. Rebuild hours independently while children remain. Initial history grows from available data.
4. Stream 500 rows per batch, cap writes at 500 per bulk and concurrency at two orgs. Pause reads while writes drain. Abort oversized buckets at a configurable memory cap and alert. Retry transient failures three times with exponential backoff and jitter, then release lease and retain checkpoint for replay. Record lag, duration, scanned, rejected, replaced, missing ranges and retries. Alert on failure or lag over 30 minutes before raw expiry.

## Acceptance and tests

| Phase | Required evidence before acceptance |
| --- | --- |
| P2-2a design | Hermes reviews this contract and the three tracking updates, verifies a documentation-only diff and clean whitespace check, then records the accepted commit. |
| P2-2b schema + read API | Attach OpenAPI diff, passing schema and HTTP suites, Mongo index listing and explain plan. Verify duplicate rejection, TTL dates and expiry filtering, both range limits and one bucket over, alignment, invalid selectors, empty results, cursor tampering/replay, pagination, gate off, 401/403/404, cross-org device and app-key group denial, and unchanged legacy responses. |
| P2-2c worker + backfill | Supply deterministic fixtures and Mongo replay results for exact UTC edges, unequal counts, duplicate and late corrections, gaps, raw expiry, tenant separation, lease loss, bounded batches and crash recovery. Compare keys and aggregates after two runs. Show startup registers no worker. |
| P2-2d UI + lab | Attach lab-only screenshots and request traces for all three windows and six scopes, gap/error states and gate-off fallback. Compare plotted values to seeded totals, capture latency and storage measurements, and demonstrate tenant denial and rollback with legacy traffic intact. |

## Risks and open questions

Confirm scalar health shapes, tunnel units and app-specific numeric fields against lab payloads before exposing unverified metrics. Measure series cardinality, index cost and TTL deletion load before fixing deployment budgets. Determine how to prove source completeness during outages and whether raw retention needs a separate increase. Decide how historical access should handle moved devices and reused interface keys. No phase here authorizes production activation.
