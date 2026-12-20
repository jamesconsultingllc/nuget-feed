# Owner and coordinator checklist

This is a checklist only. No infrastructure, account, repository, secret, deployment, feed migration, or consumer configuration action has been performed.

## Configuration values and open owner decisions

The Worker and Sleet configs expose undecided infrastructure as configuration, not credentials:

| Design question | Implemented default/config value | Owner action |
|---|---|---|
| Feed hostname and zone (Q4) | `nuget-feed.example.invalid` in `cloudflare.config.ts`; `https://nuget-feed.example.invalid/` in `eng/sleet.json` | Replace with the selected custom-domain host and confirm its Cloudflare zone before provisioning. |
| Bucket name (O1) | `nuget-feed` (lowercase, no dots) | Confirm or replace before creating the bucket. |
| R2 account ID | `<account-id>` placeholder in `eng/sleet.json` | Fill only in the owner-approved configuration after identifying the account. |
| Desktop pin source (Q3) | No default; `--pin` must be read from the current engine mirror | Decide whether to add a cross-repository CI equality check or retain manual sync. The planner fails closed if the pin is missing or absent on the feed. |
| Facets (Q2) | Stays on Azure Artifacts in phase 1 | Revisit only if its separate publisher can be safely moved. |
| Environment protection (Q5) | Use a protected `nuget-feed` environment | Confirm availability and branch restrictions. The design's repository-secret fallback does not satisfy the public-repository owner decision; do not use it for jobs in this repo. |
| Workers plan (Q6) | Workers Free; the design's traffic estimate fits its limits | Confirm or select Paid before production if the capacity assumption changes. Worker CPU cap is configured to 10 ms. |
| Invocation logs (Q7) | Disabled pending verification | Verify Cloudflare does not record `Authorization` before considering enabling invocation logs. Application logs exclude credentials and request URLs. |
| BaGetter rollback window (Q8) | 14 days | Confirm before retirement. |
| macOS credential storage (Q9) | NuGet user config with file mode `0600` | Approve the plaintext user-config approach or select the Keychain/environment alternative. |
| Release retention question (Q1) | Resolved: at most five coordinated versions total; releases count, and Desktop pin counts toward five | No additional choice is required unless the owner changes the accepted rule. |

The selected defaults above are code/configuration defaults, not confirmation that the owner has approved production values. The `example.invalid` host must not be deployed.

Before any destructive prune, the coordinator must integrate this repository's planner into the `anonymize` publish/prune workflow so both writers share `nuget-feed-write`. No standalone prune workflow is defined here because same-named GitHub concurrency groups in separate repositories do not serialize with each other.

- [ ] Integrate apply-mode pruning into `anonymize`'s serialized publish/prune workflow and confirm the inventory is fresh before every run.

## Owner or coordinator steps from the design

- [ ] **O1 — Choose host and bucket.** Answer the open questions, select the final `<feed-host>` and confirm the lowercase bucket name before the base URI is fixed.
- [ ] **O2 — Submit the implementation.** The owner says `jamesconsultingllc/nuget-feed` is now public; submit this implementation through a pull request under its ruleset.
- [ ] **O3 — Provision R2.** Activate R2 if needed; create a private bucket with public access and `r2.dev` disabled; create an Account token restricted to Object Read & Write on this bucket and expiring in 12 months.
- [ ] **O4 — Configure and deploy the Worker.** Generate each reader credential, set `READ_VERIFIERS` using a local secrets file that is never committed, deploy on the selected domain, enable Always Use HTTPS and HSTS, and add a WAF rate limit for 401 responses.
- [ ] **O5 — Configure repository environments and secrets.** In `anonymize`, create the `nuget-feed` environment restricted to `develop`; set `R2_FEED_ACCESS_KEY_ID` and `R2_FEED_SECRET_ACCESS_KEY` there and `JCFEED_READ` at repository scope. Add `JCFEED_READ` to `anonymize-desktop`. Do not put values in this repo.
- [ ] **O6 — Run the qualification script.** Use a disposable bucket prefix or a second test bucket; verify Sleet locking, validation, deletion, and `forcePathStyle` behavior before production use.
- [ ] **O7 — Freeze and export BaGetter.** Pause publish and prune workflows, export every package from a LAN machine, and keep the export archive and manifest offline.
- [ ] **O8 — Seed and verify the feed.** Run `sleet init`, push the export with `--skip-existing`, validate it, and verify all package hashes against the Worker.
- [ ] **O9 — Merge migration and resume publishing.** Merge the migration changes and resume publish workflows; verify the next dual-publish cycle and restore probe.
- [ ] **O10 — Approve the consumer cutover.** Merge the config switch only after clean-cache restore passes on all four runner types.
- [ ] **O11 — Configure owner machines.** Add each machine's credential to its user-level NuGet config, use `--store-password-in-clear-text` and mode `0600` on macOS only if approved, then verify using `--no-cache`.
- [ ] **O12 — Configure Claude cloud.** Add the `claude-cloud` network secret for the selected hostname, remove obsolete BaGetter/LAN assumptions from setup scripts, and verify with a fresh session restore.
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
