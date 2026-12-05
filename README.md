# flexiManage — SD-WAN Management Platform

Self-hosted fork of [flexiWAN](https://flexiwan.com/)'s open-source SD-WAN management platform (`flexiManage`, package version `6.5.1`). It manages flexiEdge routers, organizations, users, IPSec/IKEv2 tunnels, policies, templates, and notifications through a Node.js/Express REST + WebSocket backend and a bundled React SPA.

## Architecture

```text
backend/    Node.js / Express backend (REST API, WebSocket broker, periodic workers)
frontend/   React 18 + React Router 7 + Bootstrap 5 SPA (Vite 8 build -> frontend/build/)
deploy/     Reference nginx reverse-proxy config and TLS deploy hook
tools/      Read-only deployment drift guard and repository hygiene checks
```

> Reference deployment files in `deploy/` ([deploy/fleximanage-nginx.conf](deploy/fleximanage-nginx.conf) and [deploy/fleximanage-tls-hook](deploy/fleximanage-tls-hook)) remain tracked in the public repository; SBOM outputs (`/sbom/`), archival audit reports (`/audits/`), and `/security-fixes.patch` are private/operator-maintained outside the public Git tip.

### Backend routing layers

Two routing layers coexist in [backend/expressserver.js](backend/expressserver.js):

1. **Classic Express routers** (`backend/routes/*.js`) mounted explicitly before the OpenAPI layer:
   - Unauthenticated: `/api/connect` (`connect.js`), `/api/users` (`users.js`), `/api/public` (`public.js`)
   - Authenticated (after `auth.verifyUserJWT`): `/api/devicestats` (`deviceStats.js`), `/api/portals` (`portals.js`), `interfaces-routing.js`, `/api/admin` (`admin.js`), `/api/tickets` (`tickets.js`)
2. **OpenAPI services** (`backend/services/*Service.js`), validated and dispatched via [backend/api/openapi.yaml](backend/api/openapi.yaml) and `backend/utils/openapiRouter.js`. Resource CRUD for devices, organizations, tunnels, notifications, tokens, members, templates, and policies lives here.

Classic routers are mounted before `openapiRouter`, so always verify mount order in [backend/expressserver.js](backend/expressserver.js) when tracing a route. Background workers, device sync, and WebSocket management live under `backend/periodic/`, `backend/deviceLogic/`, and `backend/websocket/`.

### Data model & security invariants

- **Multiple MongoDB databases**: `flexiwan` (main), `flexiwanAnalytics`, `flexibilling`, and `flexivpn` use separate Mongoose connections; do not pass a main-DB transaction session to analytics models.
- **Soft-deleted tunnels**: deleting a tunnel sets `isActive: false` and preserves the document so per-organization tunnel IDs can be reused (`tunnelids`). Always filter `isActive: true` when counting or listing active tunnels. See [SECURITY.md](SECURITY.md) and [backend/tools/purge-inactive-tunnels.js](backend/tools/purge-inactive-tunnels.js) for maintenance purge rules.
- **Device job queue**: Redis (`kue`, prefix `deviceq`) handles device jobs only; outbound email is sent directly by [backend/utils/mailer.js](backend/utils/mailer.js) (`smtp` or `wecom`).
- **Auth & hardening**: production enforces Cloudflare Turnstile CAPTCHA fail-closed (`CAPTCHA_KEY`, `CAPTCHA_SITE_KEY`), TOTP MFA + atomic one-time recovery codes, structured log redaction, and retires `/admindb` (`410 Gone`).

## General Setup vs. Staging Deployment

Upstream/general deployments and the staging deployment differ in several operational details:

| Area | Upstream / General Setup | Staging Deployment |
| --- | --- | --- |
| **Process supervision** | Run `node ./bin/www` under `systemd` or your supervisor of choice (`backend/ecosystem.config.js` is legacy/unused) | Managed directly by `systemd` (no PM2 in the active service path) |
| **TLS & reverse proxy** | Reverse proxy (recommended) or direct Node TLS via `backend/configs.js` environment overrides | Cloudflare proxies public HTTPS on port 443 to **nginx** on origin port 443 ([deploy/fleximanage-nginx.conf](deploy/fleximanage-nginx.conf)). nginx applies auth/signup rate limiting, uses query-free access logs, and proxies HTTP and WebSocket traffic to the loopback backend. |
| **Node.js runtime** | Node 22 LTS; `package.json` `engines` require `>=22.22.2 <23` (see `.nvmrc`) | Frontend tooling/builds use isolated Node `22.23.5`; the running backend service uses `/usr/bin/node` `22.22.1` (runtime alignment still open) |
| **MongoDB** | Replica set required when using multi-document transactions (`backend/configs.js` falls back to a 3-node URI template if `MONGO_*_URL` env vars are unset); always enable auth and loopback/private binding | Configured via service environment (`MONGO_*_URL`), authenticated and not exposed publicly (do not assume a 3-node cluster layout) |
| **Redis** | Redis 7.x configured via `REDIS_URL` (device job queue prefix `deviceq`) | Local authenticated/loopback Redis 7.x |
| **Frontend assets** | Built with Vite 8 into `frontend/build/` and served statically by the backend | Vite build embeds the commit short SHA (`Rev <short-sha>`, resolved by [frontend/vite.config.mjs](frontend/vite.config.mjs)); verify the live served bundle and deployed tree against the target release ref after each cutover |
| **Edge baseline** | Target baseline is flexiWAN `6.5.x` (`flexiagent` `v6.5.19`; upstream public docs still lag on `6.4.x` — see [DEVELOPMENT_BASELINE.md](DEVELOPMENT_BASELINE.md)) | The signed component APT repository has been published. Component-release observation and dispatch, and automatic component installation, remain **OFF**. The existing whole-device `deviceSwVersions` / `upgrade-device-sw` flow remains independent. |

### Public endpoint and read-only checks

The UI and REST API use Cloudflare-proxied `https://manage.miwide.com` on
TCP 443. The configured public agent WebSocket endpoint uses WSS on
`manage.miwide.com:443`. nginx listens on public origin port 443 and separately
on `127.0.0.1:14443` for loopback HTTPS. Public port 3443 is closed.
Port 3443 remains the default HTTPS port for the local/internal Node.js
development backend.

Run these read-only checks from an external network with public DNS:

```bash
curl --fail --silent --show-error https://manage.miwide.com/api/version
dig +short manage.miwide.com A
dig +short manage.miwide.com AAAA
```

The first command validates TLS and checks the API version response over
HTTPS. The public DNS answers should resolve to Cloudflare addresses. Verify
existing agent WebSocket connections separately using live agent connection
status and remote peer information. DNS and API results cover fresh public
requests only. Assess long-term tunnel self-healing separately through
observed tunnel recovery over time.

### Quick local setup (general)

Prerequisites: Node.js 22 (`>=22.22.2 <23`), MongoDB (replica set if exercising transactions), Redis 7.x, and an SMTP or WeCom mail configuration.

```bash
# Run from the repository root
# Install dependencies
(cd backend && npm ci)
(cd frontend && npm ci)

# Build frontend static bundle (served from frontend/build/ by backend)
(cd frontend && npm run build)

# Start backend (configure backend/.env or environment variables; see backend/configs.js)
(cd backend && npm start)
```

Configuration is resolved by [backend/configs.js](backend/configs.js) from `backend/.env` and environment variables (`UPPER_SNAKE_CASE` overrides), with secrets redacted in startup logs. Keep `.env` files, TLS private keys, and recovery codes outside Git. For local password recovery, use [backend/tools/reset-user-password.js](backend/tools/reset-user-password.js).

## Trusted Release Workflow & Repository Hygiene

- **Release state & runtime verification**: each frontend build embeds the short Git SHA (`Rev <short-sha>`, resolved from `git rev-parse --short HEAD` or `BUILD_REV` in [frontend/vite.config.mjs](frontend/vite.config.mjs)), so live staging alignment is verified against the deployed `<git-ref>` at runtime rather than hard-coded in documentation. After deploying a release ref, verify the deployed tree, embedded frontend revision, and live service response:
  ```bash
  git rev-parse --short <git-ref>
  tools/check-deploy-tree.sh <deployed-dir> <git-ref>
  grep -oE 'Rev [0-9a-f]{7,}' <deployed-dir>/frontend/build/static/*.js
  ```
  Use `GET /api/version` to confirm service health and package `version` (plus device target/deadline, not the Git commit); prove deployed commit identity via the live served hashed JS bundle containing `Rev <short-sha>` and tracked source hash comparison against `<git-ref>`. See [Historical verification baseline (`ecd86174`)](#historical-verification-baseline-ecd86174) below for the prior verified staging baseline.
- **Deployment drift guard**: [tools/check-deploy-tree.sh](tools/check-deploy-tree.sh) compares a deployed tree against a Git ref in read-only mode, excluding only explicit runtime/build/dependency paths so stray scripts or artifacts fail the check:
  ```bash
  tools/check-deploy-tree.sh <deployed-dir> [git-ref]
  ```
- **Repository ignore & hygiene policy**: `.gitignore` uses narrowly scoped rules for `node_modules`, caches, local backups, build outputs, coverage, temporary files, generated audit reports, `.env` / `.env.*` files (with `!.env.example`), runtime TLS directories, and root-level internal artifact paths (`/audits/`, `/sbom/`, `/security-fixes.patch`; `deploy/` remains tracked) without broadly ignoring legitimate `scripts/`, `docs/`, or test files. Validate ignore rules and README links/fences/setup commands with [tools/check-repo-hygiene.sh](tools/check-repo-hygiene.sh).
- **Provenance & security docs**: see [PROVENANCE.md](PROVENANCE.md), [SECURITY.md](SECURITY.md), and [DEVELOPMENT_BASELINE.md](DEVELOPMENT_BASELINE.md) (CycloneDX SBOMs and archival audit snapshots are private/operator-maintained outside the public Git tip).

## Verified Progress & Open Gates

### Historical verification baseline (`ecd86174`)

The checks below record the historical staging baseline verified at commit `ecd86174` prior to subsequent repository-hygiene and release cutovers; live staging revision and tracked file counts after later deployments must be verified against the active release ref at runtime.

- **Historical source & asset alignment (`ecd86174`)**: at baseline commit `ecd86174`, `Aikonlee/fleximanage` `main` and `release/staging-unified` matched `ecd86174`, staging tracked source matched the 511 tracked files in `ecd86174`, and the deployed frontend asset reported `Rev ecd86174`.
- **Frontend dependency lock alignment**: `cross-spawn` `7.1.2` matched `frontend/package-lock.json`.
- **Automated upgrade & downgrade safeguards**: at `ecd86174`, automated device install/upgrade paths failed closed and no signed APT repository had been verified. Manual and periodic upgrade paths enforced downgrade safeguards.
- **Targeted automated test verification (at `ecd86174`)**:
  - HA tunnel status unit tests: **34** passing.
  - Integrated backend targeted tests: **193/193** passing.
  - Frontend test suite (Vitest): **93/93** passing.

### Open gates (NOT verified / NOT production-ready)

- **Full backend Jest suite**: **not** green/verified end-to-end; do not treat targeted runs as full-suite sign-off.
- **Multi-node HA**: **not** yet verified in a real multi-node environment.
- **ISO production readiness not verified**.
- **Component-release observation and dispatch, and automatic component installation**, remain **OFF** pending separate release review of APT signature and target-version verification. The existing whole-device `deviceSwVersions` / `upgrade-device-sw` flow remains independent.
- **Staging Node.js service version**: `/usr/bin/node` on staging is `22.22.1`, whereas frontend tooling uses isolated Node `22.23.5` and `package.json` `engines` specify `>=22.22.2 <23`.

## Documented Test & Verification Commands

### Frontend (`frontend/`)

```bash
cd frontend
npm run lint -- --max-warnings=0
npm test
npm run build
npm audit --audit-level=moderate
```

Opt-in browser/API e2e fixtures (without an attached physical router) are documented in [frontend/e2e/README.md](frontend/e2e/README.md).

### Backend (`backend/`)

```bash
cd backend
npm run test:regression
npm run test:models
npm run test:historical
node scripts/verify-psk-key-generation.js
```

Targeted suites (run with `--runInBand` as needed, matching CI in `.github/workflows/ci.yml` / `.gitlab-ci.yml`):

```bash
cd backend
npx jest periodic/tests/deviceStatus.test.js --runInBand
npx jest deviceLogic/tests/applyUpgrade.test.js deviceLogic/tests/DevSwVersionUpdateManager.test.js periodic/tests/deviceperiodicUpgrade.test.js periodic/tests/deviceperiodicUpgradeSafety.test.js --runInBand
```

Backend dependency audit check:

```bash
cd backend
npm audit --omit=dev --json > audit-production.json || true
node tools/check-audit.cjs audit-production.json
```

> Note: full `cd backend && npm test` is **not** currently green/verified. CI also runs isolated Redis and MongoDB integration checks (see `.github/workflows/ci.yml`).

### Repository hygiene & deployment drift

```bash
tools/check-repo-hygiene.sh
tools/check-deploy-tree.sh <deployed-dir> [git-ref]
```

## License & References

- License: GNU AGPLv3 — see [LICENSE](LICENSE) and [OPENSOURCE.md](OPENSOURCE.md).
- Upstream documentation (note `6.4.x` documentation lag noted in [DEVELOPMENT_BASELINE.md](DEVELOPMENT_BASELINE.md)):
  - [flexiManage API docs](https://docs.flexiwan.com/management/management-login.html)
  - [flexiEdge docs](https://docs.flexiwan.com/)
  - [Community forum](https://community.flexiwan.com/)
