# Frontend release and copyright revision

The footer, login, and register copyright lines display `Rev <BUILD_REV>` from
`frontend/src/components/Footer.jsx`. `BUILD_REV` is compiled into the bundle by
`frontend/vite.config.mjs` from `__BUILD_REV__`.

## Invariant

For every production build, `BUILD_REV` must equal the short SHA of the exact
git commit that produced the deployed source:

```text
BUILD_REV = git rev-parse --short=8 <release-ref>
```

The footer is part of the bundle, not a runtime API value. A correct deployment
therefore requires both:

1. building from the release commit, not an arbitrary working tree; and
2. verifying the served hashed asset after the build swap.

## Canonical release command

Run as root on the deployment host:

```bash
sudo -n bash tools/deploy-frontend.sh HEAD
```

The script:

- refuses a dirty tracked worktree;
- exports `frontend` from the requested git ref with `git archive`;
- builds with the live `frontend/node_modules` and `BUILD_REV=<short-sha>`;
- verifies the bundle contains the revision and the copyright revision string;
- snapshots the previous `frontend/build` under `/var/lib/fleximanage/`;
- swaps the build and verifies the **served** hashed JS asset against disk;
- restores the snapshot automatically if post-deploy verification fails.

It does not restart the backend; the frontend is served from `frontend/build`.

## Verification only

For a post-deploy check or monitoring probe:

```bash
bash tools/deploy-frontend.sh --verify-only
```

This fetches the public HTML, extracts the hashed JS asset, compares its
SHA-256 with the deployed file, and checks that the asset embeds the current
`HEAD` short SHA. It fails if the served build is stale or points at another
commit.

## Rules

- Do not use `npm run build` directly for production; it can leave the footer
  revision unverified.
- Do not set `BUILD_REV` manually to a value different from the release ref.
- After every deploy, the served asset hash and embedded revision are the
  evidence; `/api/version` only reports the package version and is not a git
  revision.
- If the verification fails, the script restores the previous build. Confirm
  `--verify-only` passes before declaring the release complete.
