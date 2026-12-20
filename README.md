# Private NuGet feed

This repository contains the read-only Cloudflare Worker for the private NuGet feed, a Sleet R2 source configuration, a coordinated retention planner, and a migration-copy utility. The Worker serves only authenticated NuGet v3 GET and HEAD requests. It has no upload or delete route.

## Local checks

Requirements: Node.js 24, npm, Python 3.11+, and the Workers-compatible test runtime dependencies in `package-lock.json`.

```sh
npm ci
npm run typecheck
npm run lint
npm test
python3 test/scripts.test.py
```

Worker tests run in Cloudflare's Workers pool and seed an isolated local R2 bucket from test fixtures. `test/fixtures/feed/index.json` is a hand-written stand-in, not a Sleet-generated feed; its resource list still requires validation against Sleet 8.1.0. Credentials in tests are disposable fixtures; do not put real passwords, verifier values, or cloud credentials in this repository.

## Feed behavior

`src/index.ts` enforces HTTPS, GET/HEAD-only access, read authentication, the resource allowlist, and safe R2 response handling. Reader secrets are represented by `READ_VERIFIERS`, a JSON object mapping reader IDs to SHA-256 digests of `id:password`. Logs contain only the fields listed in the design and never include request headers or query strings.

All authenticated responses, including package downloads and 304 responses, use `Cache-Control: private, no-store`. This prevents a client or intermediary from reusing a fresh package response after that reader's credential is revoked; conditional ETag requests still work because the Worker authenticates and evaluates them on every request. Flat-container paths use normalized NuGet versions, which omit SemVer `+` build metadata; paths containing `+` are rejected. Package IDs may contain underscores, including a leading underscore.

The feed source is `https://nuget.jamesconsulting.biz/index.json`. `cloudflare.config.ts` sets its custom domain; `eng/sleet.json` uses the same base URI and resolves `$CLOUDFLARE_ACCOUNT_ID$` from the environment at runtime. The owner deploys through Cloudflare Workers Builds on `main`, not GitHub Actions. Sleet credentials are supplied through `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, never stored in the config. See [`docs/setup.md`](docs/setup.md) for owner setup.

## Retention and migration

`scripts/prune-package-versions.py` accepts a JSON inventory shaped as `{"packages":{"A":["1.0.0"]}}` and requires `--pin` read from the current engine mirror. Apply mode also requires `--expected-ids <file>`, an independently maintained JSON array of package IDs; inventory IDs must match it exactly, case-insensitively. A dry run without the file warns that its release set is unverified. See [`docs/setup.md`](docs/setup.md) for how to maintain the list. The newest stable complete release (if present) and Desktop pin are protected and count toward the five-version limit. Keep slots are filled only by versions present for every expected ID. Partial versions newer than the newest complete version are retained and listed in `partial_kept` as potentially in-progress publishes; all other partial versions may be deleted. It fails closed for a missing or incomplete pin, case-equivalent package IDs, ambiguous version ordering, an unsafe delete count, or an invalid NuGet version. It warns when the pin is outside the newest four complete versions. It prints a plan by default; `--apply` invokes `dotnet sleet delete` for each planned package/version. Use `--source` to select the Sleet source when the config has multiple feeds. Restore the pinned tool manifest with `dotnet tool restore` before local apply operations.

`scripts/migrate-feed.py` verifies every `.nupkg` in a BaGetter export against `manifest.json`. With `--apply`, it compares existing destination packages through the authenticated Worker, skips only matching bytes, pushes missing packages without `--skip-existing` or `--force`, validates with Sleet, and rechecks every destination hash before reporting success. Set `NUGET_FEED_USERNAME` and `NUGET_FEED_PASSWORD` in the environment and ensure the selected Sleet source's `baseURI` points to the Worker for the same bucket. Freeze other writers throughout migration and verification. The staging filesystem must support hard links. It only validates locally by default; `--staging-dir` selects an existing directory with enough free space. Neither script runs in pull-request CI.

## CI

Pull requests and pushes to `develop` or `main` run typecheck, lint, and Worker/script tests on GitHub-hosted `ubuntu-24.04` runners with read-only repository permissions and no secrets. This repository is public; no workflow may use home self-hosted runners. Any future job requiring secrets must run only on a push to `develop` or `main` or manual dispatch, behind a protected environment, never on a pull request. CI never deploys the Worker or prunes the feed. Apply-mode retention must be integrated into the `anonymize` publish/prune workflow's shared `nuget-feed-write` concurrency group; this repository intentionally has no independent prune workflow because GitHub concurrency groups do not coordinate across repositories.

Workers Builds installs with `npm ci --ignore-scripts` and deploys with `npx cf deploy`; disable preview and non-production builds because public preview URLs or unreviewed code with production bindings could expose the feed. Runtime verifier hashes belong in the Worker dashboard, not GitHub. The Sleet bucket-scoped R2 write token is separate from the Builds deployment token. On Workers Free, use reader passwords with at least 128 bits of entropy; an optional Free per-IP rate rule is subject to the hostname-filter limitation in [`docs/setup.md`](docs/setup.md).

## Owner setup

All infrastructure, credentials, deployment, repository settings, migration execution, cutover, and machine setup remain owner/coordinator actions. Track them in [`docs/setup.md`](docs/setup.md); no owner-only step has been performed as part of this implementation.
