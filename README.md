# Private NuGet feed

This repository contains the read-only Cloudflare Worker for the private NuGet feed, a Sleet R2 source configuration, a coordinated retention planner, and a migration-copy utility that is no longer used. The Worker serves only authenticated GET and HEAD requests: NuGet v3 client paths and, when the feed has one, Sleet's package gallery page. It has no upload or delete route.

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

`src/index.ts` enforces HTTPS, GET/HEAD-only access, read authentication, the resource allowlist, and safe R2 response handling. Reader secrets are represented by `READ_VERIFIERS`, a JSON object mapping reader IDs to SHA-256 digests of `id:password`. Logs contain only the fields listed in the design, plus `auth`, which says which sign-in was used, and never include request headers, query strings, tokens, cookies or email addresses.

NuGet clients sign in with Basic. People using the [package gallery](#package-gallery) in a browser can instead sign in with Cloudflare Access. This is on once the owner sets the Worker secrets `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. `src/access.ts` reads the Access token from the `Cf-Access-Jwt-Assertion` header, or else the `CF_Authorization` cookie. It accepts only RS256 tokens signed by a key from the team's `/cdn-cgi/access/certs`, with the exact issuer, the configured audience, and current `exp` and `nbf` claims. A valid token gives the same GET and HEAD access as Basic, and nothing more. With both settings unset, Access sign-in is off. With only one set, or a malformed value, every token is refused and the log records `access-config`. Basic keeps working in both cases. If the keys cannot be fetched, the token is refused with 503; Basic never depends on that fetch. See [`docs/setup.md`](docs/setup.md#gallery-sign-in-with-cloudflare-access).

Every response, including 401, 404 and 304 responses, sends `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin` and a `Content-Security-Policy` with `frame-ancestors 'none'`. Every response except the gallery page also gets `default-src 'none'; base-uri 'none'; form-action 'none'` and `sandbox` in that policy, so a feed file opened directly in a browser, such as a `.nuspec` stored as `application/xml`, cannot run script or submit a form on the feed's origin. All authenticated responses, including package downloads and 304 responses, use `Cache-Control: private, no-store`. This prevents a client or intermediary from reusing a fresh package response after that reader's credential is revoked; conditional ETag requests still work because the Worker authenticates and evaluates them on every request. Flat-container paths use normalized NuGet versions, which omit SemVer `+` build metadata; paths containing `+` are rejected. Package IDs may contain underscores, including a leading underscore.

The feed source is `https://nuget.jamesconsulting.biz/index.json`. `cloudflare.config.ts` sets its custom domain; `eng/sleet.json` uses the same base URI and resolves `$CLOUDFLARE_ACCOUNT_ID$` from the environment at runtime. The owner deploys through Cloudflare Workers Builds on `main`, not GitHub Actions. Sleet credentials are supplied through `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, never stored in the config. See [`docs/setup.md`](docs/setup.md) for owner setup.

## Package gallery

Sleet 8.1.0 can write a package gallery, a single `index.html` page at the feed root that lists the packages, filters them by ID, and shows each version's details, dependencies, readme and `.nuspec`. The feed was created with the gallery off. The Worker serves the page at `/` and `/index.html` only to signed-in readers, with the same GET/HEAD-only rule as every other path. Without a valid sign-in, those two paths return 401. While Cloudflare Access sign-in is off, that 401 carries the Basic challenge. While Access is on, it does not, so the browser shows Access's login page there instead of a Basic dialog. The page builds its links from its own address and uses `#` routes, so it works at `/` without a redirect.

The page reads only files the Worker already serves to NuGet clients (`registration/{id}/index.json` and the flat container's `icon`, `readme`, `.nuspec` and `.nupkg` files), plus `sleet.packageindex.json`, the list of package IDs and versions. The Worker serves `sleet.packageindex.json` only while R2 holds `index.html`, so on a feed without the gallery it stays closed. `sleet.settings.json`, `sleet.symbols.packageindex.json`, the lock file, catalog, badge and symbol files, and every other path stay closed. Browsers send the reader's saved Basic credential, or the Access `CF_Authorization` cookie, with the page's own requests after one sign-in; the page holds no credential. When an Access session expires, the page's requests get 401 without a Basic challenge. The page then shows its own error instead of a Basic dialog. NuGet clients still get the challenge. Browsers also send the credential with requests that other sites make to this host. Those sites cannot read or embed the responses: the Worker sends no CORS headers, and `Cross-Origin-Resource-Policy: same-origin` is on every response.

The page is sent as `text/html; charset=utf-8`. The Worker's header policy only adds `frame-ancestors 'none'`, which a `<meta>` policy cannot set, and browsers apply both policies. The page also gets `Cross-Origin-Opener-Policy: same-origin`.

When it serves the page, the Worker adds one small style block after Sleet's own, and adds that block's hash, and nothing else, to the page's `<meta>` content security policy. The policy gets no `unsafe-inline` and no new source. In dark mode the block makes all text white instead of gray, and darkens the missing-version note's background by one shade so its text reaches 12:1. In both themes it gives links at least 4.5:1 contrast, also on hover, and underlines links inside readme text, so they do not rely on colour alone. It also shows the `·` and `›` separators, the disabled pager buttons and the filter's placeholder at full strength instead of faded. Finally, it keeps the page's icons and logo visible in forced colors. Layout and sizes stay Sleet's; a disabled pager button is now told apart by normal weight instead of fading. The page in R2 stays as Sleet wrote it, and no other response changes. The styled page gets its own length and ETag, the stored ETag with a suffix taken from the block's hash, so HEAD and `If-None-Match`/`If-Match` stay correct. `If-Modified-Since` and `If-Unmodified-Since` are ignored for it, because it has no modification date of its own. If a later Sleet page does not have the expected shape, the Worker serves it exactly as stored, without the block. The expected shape is one `<meta>` policy in the head, in plain ASCII without character references, whose `style-src` uses hashes, then Sleet's style block. A compressed page, or one larger than 1 MiB, is also served as stored.

To turn the gallery on, run `dotnet sleet gallery update` against the feed; to turn it off, run `dotnet sleet gallery remove`. No Worker change or redeploy is needed for either: without `index.html`, `/`, `/index.html` and `sleet.packageindex.json` return 404 to signed-in readers. The engine repository's feed checks must accept the gallery's `PackageDetailsUriTemplate/5.1.0` resource before the gallery is turned on, because that resource's URL contains `#`. See [`docs/setup.md`](docs/setup.md#package-gallery) for the owner steps.

Sleet's page has other known accessibility gaps, which the style block does not fix. They are listed in [`docs/setup.md`](docs/setup.md#package-gallery).

## Retention and migration

`scripts/prune-package-versions.py` accepts a JSON inventory shaped as `{"packages":{"A":["1.0.0"]}}` and requires `--pin` read from the current engine mirror. Apply mode also requires `--expected-ids <file>`, an independently maintained JSON array of package IDs; inventory IDs must match it exactly, case-insensitively. A dry run without the file warns that its release set is unverified. See [`docs/setup.md`](docs/setup.md) for how to maintain the list. The newest stable complete release (if present) and Desktop pin are protected and count toward the five-version limit. Keep slots are filled only by versions present for every expected ID. Partial versions newer than the newest complete version are retained and listed in `partial_kept` as potentially in-progress publishes; all other partial versions may be deleted. It fails closed for a missing or incomplete pin, case-equivalent package IDs, ambiguous version ordering, an unsafe delete count, or an invalid NuGet version. It warns when the pin is outside the newest four complete versions. It prints a plan by default; `--apply` invokes `dotnet sleet delete` for each planned package/version. Use `--source` to select the Sleet source when the config has multiple feeds. Restore the pinned tool manifest with `dotnet tool restore` before local apply operations.

The plan to copy the packages over from BaGetter, the server used before this feed, was dropped. The feed was filled by a fresh publish from the engine instead, BaGetter is retired, and nothing runs `scripts/migrate-feed.py` except its tests. The script is still here: it verifies every `.nupkg` in a BaGetter export against `manifest.json`. With `--apply`, it compares existing destination packages through the authenticated Worker, skips only matching bytes, pushes missing packages without `--skip-existing` or `--force`, validates with Sleet, and rechecks every destination hash before reporting success. Set `NUGET_FEED_USERNAME` and `NUGET_FEED_PASSWORD` in the environment and ensure the selected Sleet source's `baseURI` points to the Worker for the same bucket. Freeze other writers throughout migration and verification. The staging filesystem must support hard links. It only validates locally by default; `--staging-dir` selects an existing directory with enough free space. Neither script runs in pull-request CI.

## CI

Pull requests and pushes to `develop` or `main` run typecheck, lint, and Worker/script tests on GitHub-hosted `ubuntu-24.04` runners with read-only repository permissions and no secrets. This repository is public; no workflow may use home self-hosted runners. Any future job requiring secrets must run only on a push to `develop` or `main` or manual dispatch, behind a protected environment, never on a pull request. CI never deploys the Worker or prunes the feed. Apply-mode retention must be integrated into the `anonymize` publish/prune workflow's shared `nuget-feed-write` concurrency group; this repository intentionally has no independent prune workflow because GitHub concurrency groups do not coordinate across repositories.

Workers Builds installs with `npm ci --ignore-scripts` and deploys `main` with `npx cf deploy`. The owner's rule of 2026-12-23 allows Cloudflare Previews for branches other than `main`. Each preview is built with `npx cf previews deploy`, once the owner has finished the steps in [`docs/setup.md`](docs/setup.md#previews). Previews are public addresses and this repository is public. So `cloudflare.config.ts` gives a preview only:

- its own host, `*.nuget-preview.jamesconsulting.biz`;
- its own bucket, `nuget-feed-preview`, holding a few made-up packages that `scripts/make-sample-feed.py` builds and `eng/sleet.preview.json` uploads;
- its own Access sign-in.

A preview has no production bucket or secret, and `test/config.test.ts` checks this. A preview missing its bucket or sign-in settings fails closed. Version URLs and `workers.dev` stay off, because Version URLs run against production bindings. Builds from forks get no preview.

Runtime verifier hashes belong in the Worker dashboard, not GitHub. The Sleet bucket-scoped R2 write token is separate from the Builds deployment token. On Workers Free, use reader passwords with at least 128 bits of entropy; an optional Free per-IP rate rule is subject to the hostname-filter limitation in [`docs/setup.md`](docs/setup.md).

## Owner setup

All infrastructure, credentials, deployment, repository settings, cutover, and machine setup remain owner/coordinator actions. Track them in [`docs/setup.md`](docs/setup.md); no owner-only step has been performed as part of this implementation.
