# Owner and coordinator checklist

This is a checklist only. No infrastructure, account, repository, secret, deployment, feed migration, or consumer configuration action has been performed.

## Configuration values and open owner decisions

The Worker and Sleet configs expose undecided infrastructure as configuration, not credentials:

| Design question | Implemented default/config value | Owner action |
|---|---|---|
| Feed hostname and zone (Q4) | `nuget.jamesconsulting.biz` in the James Consulting LLC Cloudflare account | Deploy the custom domain only after provisioning is approved; the NuGet source is `https://nuget.jamesconsulting.biz/index.json`. |
| Bucket name (O1) | `nuget-feed` (lowercase, no dots) | Confirm or replace before creating the bucket. |
| R2 account ID | `eng/sleet.json` uses Sleet's `$CLOUDFLARE_ACCOUNT_ID$` token | Provide `CLOUDFLARE_ACCOUNT_ID` to Sleet and, if needed, as a Workers Builds variable. Do not commit the account ID. |
| Desktop pin source (Q3) | No default; `--pin` must be read from the current engine mirror | Decide whether to add a cross-repository CI equality check or retain manual sync. The planner fails closed if the pin is missing or absent on the feed. |
| Facets (Q2) | Stays on Azure Artifacts in phase 1 | Revisit only if its separate publisher can be safely moved. |
| Environment protection (Q5) | Use a protected `nuget-feed` environment | Confirm availability and branch restrictions. The design's repository-secret fallback does not satisfy the public-repository owner decision; do not use it for jobs in this repo. |
| Workers plan (Q6) | Workers Free, 10 ms CPU and 100,000 requests/day | Monitor usage and CPU. The 401-specific WAF rule in O4 is not available on a Free WAF plan; see the plan assessment below. |
| Invocation logs (Q7) | Disabled pending verification | Verify Cloudflare does not record `Authorization` before considering enabling invocation logs. Application logs exclude credentials and request URLs. |
| BaGetter rollback window (Q8) | 14 days | Confirm before retirement. |
| macOS credential storage (Q9) | User-level NuGet config with mode `0600` | Follow the macOS steps below on each machine. |
| Release retention question (Q1) | Keep newest stable release and Desktop pin within five coordinated versions | Read the pin from the current engine mirror for every prune. |
| Package gallery | Off: the feed was initialized with `galleryenabled:false`. The Worker serves Sleet's page to signed-in readers only once the feed has `index.html` | Decide whether to turn it on; first make the engine changes in [Package gallery](#package-gallery). |

Bucket provisioning and the remaining owner-only actions still require approval.

## Plan assessment

The Worker uses streaming R2 reads, no KV, and relies on the Free Workers default 10 ms CPU limit without configuring an explicit limit; Free allows 100,000 Worker requests per day. This design does not require **Workers Paid**, provided measured traffic and CPU remain within those limits. The R2 Standard free tier includes 10 GB-month, 1 million Class A and 10 million Class B operations per month; the design estimates roughly 3–3.6 GB-month. R2 requires activation with a payment method and can incur charges above its free allowance. Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

**Free-plan rate-limit fallback:**

- Generate each `new-credential` password with a cryptographically secure random generator and at least 128 bits of entropy (the design specifies 32 random bytes, or 256 bits). This makes online brute-force guessing infeasible; the generator is not implemented yet (see implementation gaps).
- Optionally add the Free plan's single rate-limiting rule for `nuget.jamesconsulting.biz`, counted by IP, **if hostname filtering is available**. Cloudflare currently lists only Path and Verified Bot filters on Free; do not assume Host filtering is available. If it is not, consider a path/IP rule only after assessing its effect on every hostname in the zone. It counts successful restores too and can block legitimate clients; select a threshold accordingly.
- A rule counting only 401 responses is optional on a paid WAF plan supporting response-code counting (Cloudflare lists Business and above); it is not required by the Worker. [WAF features by plan](https://developers.cloudflare.com/waf/rate-limiting-rules/#availability).

## Deploy with Workers Builds

Owner-only dashboard setup in the James Consulting LLC Cloudflare account:

1. In **Workers & Pages**, select the Worker named **`nuget-feed`**. Under **Settings > Builds**, choose **Connect**, connect GitHub, and select `jamesconsultingllc/nuget-feed`. The dashboard Worker name must exactly match `worker.name` in `cloudflare.config.ts`.
2. In **Settings > Build > Branch control**, set the production branch to **`main`** and uncheck **Enable Preview Builds**. Disable any other non-production branch builds. Only `main` should trigger a Workers build or deploy.
3. In **Settings > Build**, set the root directory to the repository root (`/`), **Build command** to `npm ci --ignore-scripts`, and **Deploy command** to `npx cf deploy`. Under **Build variables and secrets**, set `SKIP_DEPENDENCY_INSTALL=1` so the explicit install is the only dependency install, and set `NODE_VERSION=24`. If account selection requires it, set `CLOUDFLARE_ACCOUNT_ID` to the James Consulting LLC account ID there, never in the repository.
4. Confirm the production custom domain is **`nuget.jamesconsulting.biz`**, the `FEED` binding targets the owner's private R2 bucket, and `workers.dev` and version URLs remain disabled. Set the runtime **secret** `READ_VERIFIERS` under **Settings > Variables and Secrets** to the JSON of credential hashes. Do not commit it, put it in GitHub, or set it as a build variable. Verify the secret remains configured after deployment.
5. Workers Builds uses a build API token configured in Cloudflare, not a GitHub secret. Cloudflare can generate a user token automatically; review its permissions and restrict them to those needed for this Worker and its bindings. The separate R2 Account API token for Sleet in the private `anonymize` engine CI is scoped to **Object Read & Write** on this one bucket; it is not the Worker deployment token.

Preview URLs are publicly reachable. A preview or non-production build can execute unreviewed PR or branch code; legacy preview models can use production settings, and a preview configured with the production R2 binding could expose the private feed. Newer Worker Previews use separate settings, but must still remain disabled for this public repository. `previewUrls: false` in the Worker config is not a substitute for disabling Builds previews in the dashboard.

The repository pins `cf` and its Vite build tool. The `build` script is `cf build`; `npx cf deploy` builds before deployment and does not invoke that npm script. The dashboard's install command therefore prepares dependencies without an extra build. See Cloudflare's [Workers Builds settings](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), [branch control](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/), and [CLI build/deploy behavior](https://developers.cloudflare.com/cf/projects/). These steps do not run automatically from GitHub Actions, and no Cloudflare deploy token is needed in GitHub.

## macOS reader credentials

Owner-only steps, on each Mac, for an existing reader ID and password. NuGet supports encrypted passwords only on Windows, so macOS requires cleartext storage. The mode `0600` makes the file readable and writable only by its owner; it does not encrypt it or protect against the same user or administrators.

```bash
umask 077
mkdir -p "$HOME/.nuget/NuGet"
config="$HOME/.nuget/NuGet/NuGet.Config"
if [ ! -e "$config" ]; then
  printf '%s\n' '<configuration />' > "$config"
fi
chmod 600 "$config"
read -r -p 'Reader ID: ' reader
read -r -s -p 'Reader password: ' password
printf '\n'
dotnet nuget add source "https://nuget.jamesconsulting.biz/index.json" \
  --name jcfeed --username "$reader" --password "$password" \
  --valid-authentication-types basic --store-password-in-clear-text \
  --configfile "$config"
unset password reader
chmod 600 "$config"
```

If `jcfeed` already exists in this user config, use `dotnet nuget update source jcfeed` with the same URL, credential and authentication flags instead of `add source`. The password is not typed into shell history, but appears briefly in the process arguments; run this on a trusted machine and never use shell tracing. If repository-level `<clear/>` prevents user-level credentials from applying, use the `NuGetPackageSourceCredentials_jcfeed` environment variable rather than modifying repository config.

To verify credentials, select a project with a dependency and version available **only** from `jcfeed`. Confirm no configured fallback package folder, project restore property, alternate source, or preinstalled copy can provide that dependency. Then use a fresh, empty packages directory:

```bash
packages="$(mktemp -d)"
dotnet restore "<project>" --packages "$packages" --no-http-cache --force \
  -p:RestoreFallbackFolders= -p:RestoreAdditionalProjectFallbackFolders=
```

Confirm the restore downloads the private dependency from `jcfeed`; a successful restore without that evidence is not a credential check. Remove the temporary packages directory when finished. The local NuGet global packages folder and fallback folders can otherwise make a restore pass without contacting the feed.

An example repository source entry (without credentials):

```xml
<add key="jcfeed" value="https://nuget.jamesconsulting.biz/index.json" />
```

For Sleet, set `CLOUDFLARE_ACCOUNT_ID` in the environment to the James Consulting LLC account ID before using `eng/sleet.json`; Sleet substitutes the token even when `--config` selects that file. Keep the ID out of the repository. No account selection or deployment is performed here.

Before any destructive prune, the coordinator must integrate this repository's planner into the `anonymize` publish/prune workflow so both writers share `nuget-feed-write`. The warning that a pin is outside the newest four is informational: the pin and newest stable release (if present) remain protected and count toward the five-version limit. No standalone prune workflow is defined here because same-named GitHub concurrency groups in separate repositories do not serialize with each other.

- [ ] Maintain a reviewed, version-controlled JSON array of the coordinated package IDs from the `anonymize` release/publish configuration, independently of feed inventory collection (for example `["Anonymize.Engine", "Anonymize.Engine.Client"]`; this is only an illustrative subset, **not** the production list). Confirm it includes every coordinated package before use, including packages with shorter histories. Update it in the same reviewed change whenever the release package set changes; do not generate it from the inventory being pruned. Pass its path as `--expected-ids <file>` for every `--apply`; missing or unexpected inventory IDs stop the prune. Keep the inventory fresh and supply the Desktop pin from the current engine mirror.

- [ ] Integrate apply-mode pruning into `anonymize`'s serialized publish/prune workflow and confirm the inventory is fresh before every run.

## Package gallery

The feed was initialized with the gallery off (O8). The Worker serves Sleet's gallery page at `/` and `/index.html` to signed-in readers once the feed has one, and answers 404 until then. `sleet.packageindex.json`, which the page reads to list packages, is served only while the feed has `index.html`. Turning the gallery on or off changes only files on the feed; the Worker reads R2 on every request, so neither needs a Worker change or redeploy.

Before turning it on, change the engine repository (`anonymize`) so its feed checks accept the gallery:

1. `push-sleet-feed.py` rejects every service-index resource whose URL contains `#` (`under_base`). `sleet gallery update` adds a `PackageDetailsUriTemplate/5.1.0` resource at `https://nuget.jamesconsulting.biz/index.html#package/{id}/{version}`. Accept exactly that resource type at exactly that URL, and keep rejecting `#` in every other resource. Without this, every dual publish and the `nuget-feed-init` index check fail once the gallery is on.
2. `init-sleet-feed.py` runs `sleet init --set galleryenabled:false`, and Sleet's `init` fails when the feed's settings differ. Once the gallery is on, change it to `galleryenabled:true`, with the `nuget-feed-init` step name, comments and their tests, or a re-run of `nuget-feed-init` fails.
3. Add a manual, `develop`-only workflow that runs `gallery update` or `gallery remove` through `push-sleet-feed.py`'s `sleet_runner`, as `init-sleet-feed.py` runs `init`: in the `nuget-feed` environment, with the existing R2 token secrets and `CLOUDFLARE_ACCOUNT_ID`, in the `nuget-feed-write` concurrency group. Then check with `JCFEED_READ`: after `gallery update`, `/` returns 200 with the reader credential; after `gallery remove`, `/`, `/index.html` and `/sleet.packageindex.json` return 404 with it. Either way, `/` returns 401 without a credential.

To turn the gallery on, after the engine change and after Workers Builds has deployed a Worker with the gallery routes:

1. Run `gallery update` through that engine workflow. To run it locally instead, pause every other writer first, set the R2 token in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` and the account ID in `CLOUDFLARE_ACCOUNT_ID`, then run `dotnet sleet gallery update --config eng/sleet.json --source feed`. It writes `index.html`, adds the `PackageDetailsUriTemplate` resource to `index.json`, sets `galleryenabled:true`, and changes no package.
2. In a private browser window, open `https://nuget.jamesconsulting.biz/` and sign in with a reader credential. Check the package list, the filter, a package, a version and its `.nuspec`. Without a credential, every path must return 401. Signed in, `https://nuget.jamesconsulting.biz/sleet.settings.json` must return 404.

To turn the gallery off, run `gallery remove` the same way (`dotnet sleet gallery remove --config eng/sleet.json --source feed`). It deletes `index.html`, removes the `PackageDetailsUriTemplate` resource from `index.json`, and sets `galleryenabled:false`, so later pushes do not add the gallery back. From the next request, the Worker returns 404 for `/`, `/index.html` and `sleet.packageindex.json`. Then put `galleryenabled:false` back in `init-sleet-feed.py`. To remove the gallery routes from the Worker too, revert the gallery change and let Workers Builds deploy it.

Notes for readers and the owner:

- The page signs in with the browser's own Basic sign-in dialog. The browser keeps the credential until it is closed and sends it with the page's requests to this host; the page holds no credential and has no sign-out button. On a shared machine, use a private window and close it afterwards.
- The page shows nothing a NuGet client with the same credential cannot already read. `sleet.packageindex.json` lists the same package IDs and versions as `search/query`, plus a `symbols` list, which is empty while the feed has no symbol packages.
- Readme images from other sites load without a referrer. Images from hosts outside nuget.org's image allowlist wait until the reader selects **Show images**.
- Sleet 8.1.0's page does not fully meet WCAG 2.2 AA. A readme task-list checkbox has no label (1.3.1, critical, only when a readme has a task list); focus is lost when the view changes (2.4.3); the filter's result count is not announced (4.1.3); dependency tables have no headers (1.3.1). These need fixing in Sleet; this repository serves the page unchanged.

## Owner or coordinator steps from the design

- [ ] **O1 — Confirm bucket.** The host is `nuget.jamesconsulting.biz`; confirm the lowercase bucket name and remaining open questions before provisioning.
- [ ] **O2 — Submit the implementation.** The owner says `jamesconsultingllc/nuget-feed` is now public; submit this implementation through a pull request under its ruleset.
- [ ] **O3 — Provision R2.** Activate R2 if needed; create a private bucket with public access and `r2.dev` disabled; create an Account token restricted to Object Read & Write on this bucket and expiring in 12 months.
- [ ] **O4 — Configure and deploy the Worker.** Generate strong reader credentials, set `READ_VERIFIERS` in the Worker dashboard, configure production-only Workers Builds as above, deploy on `nuget.jamesconsulting.biz`, enable Always Use HTTPS and HSTS, and consider the Free-plan rate-limit fallback.
- [ ] **O5 — Configure repository environments and secrets.** In `anonymize`, create the `nuget-feed` environment restricted to `develop`; set `R2_FEED_ACCESS_KEY_ID` and `R2_FEED_SECRET_ACCESS_KEY` there and `JCFEED_READ` at repository scope. Add `JCFEED_READ` to `anonymize-desktop`. Do not put values in this repo.
- [ ] **O6 — Run the qualification script.** Use a disposable bucket prefix or a second test bucket; verify Sleet locking, validation, deletion, and `forcePathStyle` behavior before production use.
- [ ] **O7 — Freeze and export BaGetter.** Pause publish and prune workflows, export every package from a LAN machine, and keep the export archive and manifest offline.
- [ ] **O8 — Seed and verify the feed.** After configuring credentials and `CLOUDFLARE_ACCOUNT_ID`, initialize the configured source with the gallery disabled: `dotnet sleet init --config eng/sleet.json --source feed --set galleryenabled:false`. Confirm the Worker in the source `baseURI` reads the same bucket as Sleet and keep all other writers paused. Set `NUGET_FEED_USERNAME` and `NUGET_FEED_PASSWORD` in the process environment to a Worker reader credential without recording it in shell history or logs. Run `python3 scripts/migrate-feed.py --export-dir <export-dir> --config eng/sleet.json --source feed --apply`; it checks existing packages by hash, pushes missing packages without `--skip-existing` or `--force`, runs Sleet validate, and rechecks destination hashes. A mismatch or failed push stops the migration. Staging requires a filesystem supporting hard links; use `--staging-dir` to choose one with enough space. Unset the reader credential afterward. Verify every package hash independently through the Worker with `scripts/verify-feed.py` once implemented. Do not push the export directory directly. The gallery stays off here; to add it later, see [Package gallery](#package-gallery).
- [ ] **O9 — Merge migration and resume publishing.** Merge the migration changes and resume publish workflows; verify the next dual-publish cycle and restore probe.
- [ ] **O10 — Approve the consumer cutover.** Merge the config switch only after clean-cache restore passes on all four runner types.
- [ ] **O11 — Configure owner machines.** Add each machine's credential to its user-level NuGet config using the macOS steps above, then use the fresh-packages-directory credential check above.
- [ ] **O12 — Configure Claude cloud.** Add the `claude-cloud` network secret for `nuget.jamesconsulting.biz`, remove obsolete BaGetter/LAN assumptions from setup scripts, and verify with a fresh session restore.
- [ ] **O13 — Retire BaGetter after rollback.** After 14 days without BaGetter reads, merge its removal, delete `BAGETTER_API_KEY`, shut BaGetter down, and retain the export archive.
- [ ] **O14 — Set operational reminders/schedule.** Add the R2 token expiry to `RUNBOOK.md` with a reminder 30 days beforehand, and schedule a daily restore probe in an appropriate private repository. This public repository must not use self-hosted runners.

## Owner decision from the final design

- [ ] Confirm the Desktop pin bump policy: a scheduled self-hosted job in `anonymize-desktop` should open a PR for the newest feed version; only the coordinator merges it after normal gates. Keep the Desktop package pin and the engine's `AnonymizeDesktopPackageVersion` mirror synchronized until that automation exists.

## Implementation gaps

- [ ] `scripts/new-credential.mjs` is not implemented; credential generation remains an owner operation and needs a reviewed local helper.
- [ ] `scripts/bagetter-export.py` is not implemented; a LAN-only exporter and manifest producer are required before migration.
- [ ] `scripts/verify-feed.py` is not implemented; hash verification through the Worker is required before cutover.
- [ ] `scripts/make-fixture.sh` and a real Sleet 8.1.0 fixture are not implemented; the existing `test/fixtures/feed/index.json` is a hand-written stand-in and does not establish Sleet interoperability. Its `PackageDetailsUriTemplate/5.1.0` resource has the URL shape that `sleet gallery update` wrote to a local Sleet 8.1.0 test feed.
- [ ] `RUNBOOK.md` is not implemented; token rotation, reader management, lock recovery, restore probing and backup recovery still need an operational runbook.
