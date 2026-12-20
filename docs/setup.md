# Owner and coordinator checklist

This is a checklist only. No infrastructure, account, repository, secret, deployment, feed migration, or consumer configuration action has been performed.

## Configuration values and open owner decisions

The Worker and Sleet configs expose undecided infrastructure as configuration, not credentials:

| Design question | Implemented default/config value | Owner action |
|---|---|---|
| Feed hostname and zone (Q4) | `nuget.jamesconsulting.biz` in the James Consulting LLC Cloudflare account | Deploy the custom domain only after provisioning is approved; the NuGet source is `https://nuget.jamesconsulting.biz/index.json`. |
| Bucket name (O1) | `nuget-feed` (lowercase, no dots) | Confirm or replace before creating the bucket. |
| R2 account ID | `eng/sleet.json` uses Sleet's `$CLOUDFLARE_ACCOUNT_ID$` token | Provide `CLOUDFLARE_ACCOUNT_ID` through the environment for Sleet; Worker deployment can select the account from the existing CLI login or the same environment variable. Do not commit the account ID. |
| Desktop pin source (Q3) | No default; `--pin` must be read from the current engine mirror | Decide whether to add a cross-repository CI equality check or retain manual sync. The planner fails closed if the pin is missing or absent on the feed. |
| Facets (Q2) | Stays on Azure Artifacts in phase 1 | Revisit only if its separate publisher can be safely moved. |
| Environment protection (Q5) | Use a protected `nuget-feed` environment | Confirm availability and branch restrictions. The design's repository-secret fallback does not satisfy the public-repository owner decision; do not use it for jobs in this repo. |
| Workers plan (Q6) | Workers Free, 10 ms CPU and 100,000 requests/day | Monitor usage and CPU. The 401-specific WAF rule in O4 is not available on a Free WAF plan; see the plan assessment below. |
| Invocation logs (Q7) | Disabled pending verification | Verify Cloudflare does not record `Authorization` before considering enabling invocation logs. Application logs exclude credentials and request URLs. |
| BaGetter rollback window (Q8) | 14 days | Confirm before retirement. |
| macOS credential storage (Q9) | User-level NuGet config with mode `0600` | Follow the macOS steps below on each machine. |
| Release retention question (Q1) | Keep newest stable release and Desktop pin within five coordinated versions | Read the pin from the current engine mirror for every prune. |

Bucket provisioning and the remaining owner-only actions still require approval.

## Plan assessment

The Worker uses streaming R2 reads, no KV, and is configured for the Free Workers 10 ms CPU limit; Free allows 100,000 Worker requests per day. This design does not require **Workers Paid**, provided measured traffic and CPU remain within those limits. The R2 Standard free tier includes 10 GB-month, 1 million Class A and 10 million Class B operations per month; the design estimates roughly 3–3.6 GB-month. R2 requires activation with a payment method and can incur charges above its free allowance. Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

**WAF exception:** the design's rate limit counting only 401 responses cannot be implemented on the Free WAF plan: Cloudflare lists response-code counting starting with Business. A Free path/IP rate limit counts all matching requests and can also block legitimate restores; it is not equivalent. The owner must select an acceptable alternative or WAF plan before O4. [WAF features by plan](https://developers.cloudflare.com/learning-paths/application-security/rate-limiting/features/).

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

If `jcfeed` already exists in this user config, use `dotnet nuget update source jcfeed` with the same URL, credential and authentication flags instead of `add source`. The password is not typed into shell history, but appears briefly in the process arguments; run this on a trusted machine and never use shell tracing. Verify a restore with `dotnet restore <project> --no-cache --force`. If repository-level `<clear/>` prevents user-level credentials from applying, use the `NuGetPackageSourceCredentials_jcfeed` environment variable rather than modifying repository config.

An example repository source entry (without credentials):

```xml
<add key="jcfeed" value="https://nuget.jamesconsulting.biz/index.json" />
```

For Sleet, set `CLOUDFLARE_ACCOUNT_ID` in the environment to the James Consulting LLC account ID before using `eng/sleet.json`; Sleet substitutes the token even when `--config` selects that file. Keep the ID out of the repository. Select the same account through the deployment CLI's existing login or its `CLOUDFLARE_ACCOUNT_ID` environment variable. No account selection or deployment is performed here.

Before any destructive prune, the coordinator must integrate this repository's planner into the `anonymize` publish/prune workflow so both writers share `nuget-feed-write`. No standalone prune workflow is defined here because same-named GitHub concurrency groups in separate repositories do not serialize with each other.

- [ ] Integrate apply-mode pruning into `anonymize`'s serialized publish/prune workflow and confirm the inventory is fresh before every run.

## Owner or coordinator steps from the design

- [ ] **O1 — Confirm bucket.** The host is `nuget.jamesconsulting.biz`; confirm the lowercase bucket name and remaining open questions before provisioning.
- [ ] **O2 — Submit the implementation.** The owner says `jamesconsultingllc/nuget-feed` is now public; submit this implementation through a pull request under its ruleset.
- [ ] **O3 — Provision R2.** Activate R2 if needed; create a private bucket with public access and `r2.dev` disabled; create an Account token restricted to Object Read & Write on this bucket and expiring in 12 months.
- [ ] **O4 — Configure and deploy the Worker.** Generate each reader credential, set `READ_VERIFIERS` using a local secrets file that is never committed, deploy on `nuget.jamesconsulting.biz`, enable Always Use HTTPS and HSTS, and resolve the WAF 401-rate-limit plan limitation above.
- [ ] **O5 — Configure repository environments and secrets.** In `anonymize`, create the `nuget-feed` environment restricted to `develop`; set `R2_FEED_ACCESS_KEY_ID` and `R2_FEED_SECRET_ACCESS_KEY` there and `JCFEED_READ` at repository scope. Add `JCFEED_READ` to `anonymize-desktop`. Do not put values in this repo.
- [ ] **O6 — Run the qualification script.** Use a disposable bucket prefix or a second test bucket; verify Sleet locking, validation, deletion, and `forcePathStyle` behavior before production use.
- [ ] **O7 — Freeze and export BaGetter.** Pause publish and prune workflows, export every package from a LAN machine, and keep the export archive and manifest offline.
- [ ] **O8 — Seed and verify the feed.** Run `sleet init`, push the export with `--skip-existing`, validate it, and verify all package hashes against the Worker.
- [ ] **O9 — Merge migration and resume publishing.** Merge the migration changes and resume publish workflows; verify the next dual-publish cycle and restore probe.
- [ ] **O10 — Approve the consumer cutover.** Merge the config switch only after clean-cache restore passes on all four runner types.
- [ ] **O11 — Configure owner machines.** Add each machine's credential to its user-level NuGet config using the macOS steps above, then verify using `--no-cache`.
- [ ] **O12 — Configure Claude cloud.** Add the `claude-cloud` network secret for `nuget.jamesconsulting.biz`, remove obsolete BaGetter/LAN assumptions from setup scripts, and verify with a fresh session restore.
- [ ] **O13 — Retire BaGetter after rollback.** After 14 days without BaGetter reads, merge its removal, delete `BAGETTER_API_KEY`, shut BaGetter down, and retain the export archive.
- [ ] **O14 — Set operational reminders/schedule.** Add the R2 token expiry to `RUNBOOK.md` with a reminder 30 days beforehand, and schedule a daily restore probe in an appropriate private repository. This public repository must not use self-hosted runners.

## Owner decision from the final design

- [ ] Confirm the Desktop pin bump policy: a scheduled self-hosted job in `anonymize-desktop` should open a PR for the newest feed version; only the coordinator merges it after normal gates. Keep the Desktop package pin and the engine's `AnonymizeDesktopPackageVersion` mirror synchronized until that automation exists.

## Implementation gaps

- [ ] `scripts/new-credential.mjs` is not implemented; credential generation remains an owner operation and needs a reviewed local helper.
- [ ] `scripts/bagetter-export.py` is not implemented; a LAN-only exporter and manifest producer are required before migration.
- [ ] `scripts/verify-feed.py` is not implemented; hash verification through the Worker is required before cutover.
- [ ] `scripts/make-fixture.sh` and a real Sleet 8.1.0 fixture are not implemented; the existing `test/fixtures/feed/index.json` is a hand-written stand-in and does not establish Sleet interoperability.
- [ ] `RUNBOOK.md` is not implemented; token rotation, reader management, lock recovery, restore probing and backup recovery still need an operational runbook.
