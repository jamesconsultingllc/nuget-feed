# Owner and coordinator checklist

This checklist was written before any setup was done, and its boxes are not a record of status. One part of the plan has changed since: the copy of packages from BaGetter, the server used before this feed, was dropped. The feed was filled by a fresh publish from the engine instead, and BaGetter is retired. Steps marked **Dropped** or **Changed** below say what that means for them.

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
| BaGetter rollback window (Q8) | **Dropped.** There was no migration and BaGetter is retired, so there is no window to wait for | None. |
| macOS credential storage (Q9) | User-level NuGet config with mode `0600` | Follow the macOS steps below on each machine. |
| Release retention question (Q1) | Keep newest stable release and Desktop pin within five coordinated versions | Read the pin from the current engine mirror for every prune. |
| Package gallery | Off: the feed was initialized with `galleryenabled:false`. The Worker serves Sleet's page to signed-in readers only once the feed has `index.html` | Decide whether to turn it on; first make the engine changes in [Package gallery](#package-gallery). |
| Gallery sign-in | Basic only. Cloudflare Access sign-in is off while the Worker secrets `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are both unset | To let people use the gallery with Cloudflare Access, follow [Gallery sign-in with Cloudflare Access](#gallery-sign-in-with-cloudflare-access). NuGet clients keep Basic. |
| Previews | Prepared in `cloudflare.config.ts` with their own host, bucket and sign-in. Nothing happens until the owner switches Workers Builds to Worker Previews | Follow [Previews](#previews). A preview must never use the production bucket or its secrets. |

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
2. In **Settings > Build > Branch control**, set the production branch to **`main`**. Keep **Enable Preview Builds** unchecked until every step in [Previews](#previews) before it is done; that section turns it on. Only `main` may trigger a production deploy.
3. In **Settings > Build**, set the root directory to the repository root (`/`), **Build command** to `npm ci --ignore-scripts`, and **Deploy command** to `npx cf deploy`. Under **Build variables and secrets**, set `SKIP_DEPENDENCY_INSTALL=1` so the explicit install is the only dependency install, and set `NODE_VERSION=24`. If account selection requires it, set `CLOUDFLARE_ACCOUNT_ID` to the James Consulting LLC account ID there, never in the repository.
4. Confirm the production custom domain is **`nuget.jamesconsulting.biz`**, the `FEED` binding targets the owner's private R2 bucket, and `workers.dev` and Version URLs remain disabled. The production deploy also registers `nuget-preview.jamesconsulting.biz` for Previews only; production traffic never uses it. Set the runtime **secret** `READ_VERIFIERS` under **Settings > Variables and Secrets** to the JSON of credential hashes. Do not commit it, put it in GitHub, or set it as a build variable. Verify the secret remains configured after deployment.
5. Workers Builds uses a build API token configured in Cloudflare, not a GitHub secret. Cloudflare can generate a user token automatically; review its permissions and restrict them to those needed for this Worker and its bindings. The separate R2 Account API token for Sleet in the private `anonymize` engine CI is scoped to **Object Read & Write** on this one bucket; it is not the Worker deployment token.

Preview URLs are publicly reachable, and a preview build runs a branch's code. The owner's rule of 2026-12-23 turns Cloudflare Previews on for this Worker, so a change can be seen before production, but a preview must never reach the real feed or its credentials. The older preview model uses production settings, so turn preview builds on only after the one-time switch to Worker Previews and the other steps in [Previews](#previews). `previewUrls: false` in the Worker config turns off Version URLs, which run against production bindings; it does not control Previews.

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

- The page signs in with the browser's own Basic sign-in dialog, unless the owner turns on [Cloudflare Access](#gallery-sign-in-with-cloudflare-access) for it. With Basic, the browser keeps the credential until it is closed and sends it with the page's requests to this host; the page holds no credential and has no sign-out button. On a shared machine, use a private window and close it afterwards.
- The page shows nothing a NuGet client with the same credential cannot already read. `sleet.packageindex.json` lists the same package IDs and versions as `search/query`, plus a `symbols` list, which is empty while the feed has no symbol packages.
- Readme images from other sites load without a referrer. Images from hosts outside nuget.org's image allowlist wait until the reader selects **Show images**.
- Sleet 8.1.0's page does not fully meet WCAG 2.2 AA. A readme task-list checkbox has no label (1.3.1, critical, only when a readme has a task list); focus is lost when the view changes (2.4.3); the filter's result count is not announced (4.1.3); dependency tables have no headers (1.3.1). These need fixing in Sleet.
- The Worker fixes the page's contrast when it serves it. It adds one hashed style block after Sleet's own. The block gives white text in dark mode, links of at least 4.5:1 in both themes, underlined links in readme text, unfaded separators and pager buttons, and icons that stay visible in forced colors (see the [README](../README.md#package-gallery)). The file in R2 is not changed. If a later Sleet page no longer has the expected shape, the Worker serves it as stored, without the block. To stop adding the block, remove the `readGalleryPage` call in `src/index.ts` (or revert the change that added it) and let Workers Builds deploy it.

## Gallery sign-in with Cloudflare Access

The Worker accepts either a reader's Basic credential or a valid [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) token. Access is for people who open the gallery in a browser. NuGet clients keep Basic, unchanged, and never see Access's login page. Access sign-in is off while the Worker secrets `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are both unset, and the Worker then behaves exactly as before.

How the Worker checks a token:

- It reads the `Cf-Access-Jwt-Assertion` header first and, only if that header is absent, the `CF_Authorization` cookie. The gallery's own requests to the NuGet paths carry the cookie but no header, because Access does not cover those paths.
- It accepts only RS256 tokens signed by a key from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, with issuer exactly `https://<team>.cloudflareaccess.com`, the audience in `ACCESS_AUD`, and `exp` and `nbf` claims that are current, with 30 seconds of clock tolerance. It never trusts the cookie, or an email header, without that check.
- It keeps the public keys for up to 10 minutes in each Worker instance, and only one request in an instance fetches them at a time. While that fetch runs, other requests use the cached keys if they are less than 10 minutes and 6 seconds old; otherwise they wait for the fetch, checking the cache every 25 ms, for at most 6 seconds. No request ever waits on another request's fetch directly: in Workers a promise belongs to the request that created it, so if that request were canceled, everyone waiting on it would be refused. Instead, the request doing the fetch keeps it running with its own `ctx.waitUntil`, so the fetch finishes and stores the keys even if that request's client disconnects. The fetch, body included, times out after 5 seconds. If a fetch still never finishes, its claim lapses after 6 seconds and the next request fetches instead. So a request whose token the cached keys can check never waits, and any other request waits at most about 11 seconds: up to 6 seconds for another request's fetch, then up to 5 seconds for its own.
- A token with an unknown key ID causes at most one refetch every 30 seconds in each instance, so key rotation is picked up without letting made-up key IDs force a fetch per request. After a failed fetch, the instance waits 30 seconds before trying again, and meanwhile refuses with 503 and `Retry-After` every token it cannot check with the keys it still holds. Basic sign-in never depends on that fetch and never waits for it.
- These limits are per instance, not global. Cloudflare runs many instances of a Worker, each with its own cache, so the key endpoint can see these fetches from every instance. In one instance: one fetch at a time; one scheduled refresh every 10 minutes while tokens arrive; and at most one refetch every 30 seconds for unknown key IDs or after a failure. A client that sends made-up key IDs and drops each connection does not change that, because the fetch it started still finishes. Only a fetch that never finishes at all lets the next one start 6 seconds after it.
- A valid token gives the same read access as Basic: GET and HEAD on the same paths, and nothing more. `sleet.settings.json` and the other management files stay closed.
- If only one of the two settings is set, or either is malformed, every token is refused, the log records the error `access-config`, and Basic keeps working.
- Logs record which sign-in was used (`auth` is `basic`, `access` or `none`) and never the token, the cookie or an email address. Access requests log the reader as `-`.
- Access service tokens are refused, because they carry no `nbf` claim. Automation uses a Basic reader credential.

Which requests get the Basic challenge (`WWW-Authenticate`) with a 401:

- On `/` and `/index.html`, a request with no valid sign-in gets 401. It carries the Basic challenge only while Access sign-in is off. With Access on, the browser shows Access's login page there instead of a Basic dialog.
- On the NuGet paths, NuGet clients always get the challenge they need. With Access on, a request that carries an Access token or cookie, or that the browser marks `Sec-Fetch-Site: same-origin` (the gallery's own requests), gets 401 without the challenge. When a gallery session expires, the page shows its own "Unable to load" message instead of a confusing Basic prompt, and reloading the page sends the person to Access's login page. NuGet clients send neither the cookie nor that header, so this cannot change what they see.

Owner steps, all in the Cloudflare dashboard:

1. **Create the Access application.** Access matches paths by prefix, and a bare hostname covers every path, so no application can cover exactly `/` alone ([application paths](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)). Cover the whole host and make every NuGet path public to Access, so that Access covers only `/`, `/index.html` and paths the Worker answers with 404 anyway:
   1. Go to **Zero Trust > Access controls > Applications > Create new application > Self-hosted and private > Add public hostname**, choose the domain `nuget.jamesconsulting.biz`, and leave the path empty.
   2. Under **Destinations > Public path overrides > Manage public paths**, add these six patterns for `nuget.jamesconsulting.biz`, select **Apply**, and save the application. A pattern has no implicit wildcard, and a matching request skips Access entirely ([public path overrides](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/#make-specific-paths-public)); the Worker's own sign-in still protects it.
      - `/index.json`
      - `/search/query`
      - `/autocomplete/query`
      - `/registration/*`
      - `/flatcontainer/*`
      - `/sleet.packageindex.json`

   These are the paths the Worker serves to NuGet clients and the gallery's data (`src/routes.ts`). If that allowlist changes, change this list in the same release. A simpler alternative is an application for `nuget.jamesconsulting.biz/index.html` only, with no overrides: then people must open `/index.html` to sign in, and `/` returns 401 until they have. Do not use the Worker's **Access** tab with **All traffic** for production: it would put every NuGet path behind Access and break NuGet clients.
2. **Allow only named people.** Add one Allow policy whose **Include** rule is **Emails** listing each person by address. Do not use an email-domain or everyone rule. Access denies everyone who matches no Allow policy.
3. **Choose a short session length**, such as 2 hours, under **Session Duration**. The Access token expires with the session, and the binding cookie below cannot protect the NuGet paths, so a stolen token works on them until it expires.
4. **Set the cookie settings** under the application's **Advanced settings > Cookie settings** ([cookie settings](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/#cookie-settings)):
   - Leave **Cookie Path Attribute** off. When it is on, the browser sends `CF_Authorization` only under the application's path, and the gallery's requests to the NuGet paths would fail with 401.
   - Turn **HttpOnly** on. It is off by default, and the page never needs to read the cookie.
   - Set **SameSite** to **Lax**. It keeps the cookie off cross-site requests other than top-level navigations and still allows the sign-in redirect; Cloudflare warns that **Strict** can cause `ERR_TOO_MANY_REDIRECTS`.
   - **Binding cookie** is optional. Cloudflare checks it only on paths Access covers, so it protects `/` and `/index.html` but not the NuGet paths.
5. **Copy the audience tag** from the application's **Additional settings > Application Audience (AUD) Tag**. It is 64 hexadecimal characters.
6. **Set both Worker settings together** under **Workers & Pages > nuget-feed > Settings > Variables and Secrets**, as secrets:
   - `ACCESS_TEAM_DOMAIN`: the team domain, such as `<team>.cloudflareaccess.com`, in lowercase, with no path or trailing slash. A leading `https://` is accepted.
   - `ACCESS_AUD`: the audience tag from step 5.

   Neither value is secret, but keeping them in the dashboard keeps them out of this public repository. Deploys leave them in place because `cloudflare.config.ts` does not declare them, and leaving them undeclared is what lets "both unset" mean "off".
7. **Check it** in a private browser window. Some browsers block third-party cookies in private windows, which can break an identity provider's sign-in; if sign-in loops, allow cookies for the team domain.
   - Open `https://nuget.jamesconsulting.biz/`. Access's login page appears; sign in as a named person. The gallery lists the packages with no Basic dialog. Check the filter, a package, a version, its readme and its `.nuspec`.
   - In the browser's developer tools, check that the page's requests to `index.json`, `registration/...` and `flatcontainer/...` return 200. This confirms that Cloudflare forwards the `CF_Authorization` cookie on the paths outside Access, which was tested only locally.
   - Signed in, `https://nuget.jamesconsulting.biz/sleet.settings.json` must return 404.
   - Someone not in the policy must be refused by Access.
   - Without a sign-in, `/index.json`, a deep path such as `/flatcontainer/<id>/index.json`, and `/search/query?q=x` must each return 401 with `WWW-Authenticate: Basic`, not a redirect to `cloudflareaccess.com`. With a reader credential (`curl -u <reader-id>` prompts for the password, so it stays out of shell history) they return 200, and a NuGet restore from a clean cache still works.
   - The Worker's logs show `"auth":"access"` for the gallery's requests and no token, cookie or email address.

To turn Access sign-in off, delete both Worker secrets first, then delete the Access application. The Worker reads its settings on every request, so from then on `/` asks for Basic again. Deleting the application first would leave people at a 401 page on `/` with no way to sign in. Deleting only one secret refuses every token and logs `access-config`, while Basic keeps working.

Tested locally, with made-up team and audience values and a locally generated key pair: the Worker in Miniflare over HTTPS, a sample feed built with Sleet 8.1.0 and the gallery on, and Microsoft Edge driven by Playwright with only the `CF_Authorization` cookie and no Basic credential. The list, filter, package, version, readme and `.nuspec` views loaded, every request from the page carried the cookie and none got 401, an expired cookie gave 401 without a Basic prompt, and NuGet clients still got the Basic challenge. Not tested: Cloudflare Access itself (its login page, redirects, policies, cookie settings and public path overrides), and whether Cloudflare forwards the cookie to the Worker on the paths outside Access. Confirm those on the live site with the checks in step 7.

## Previews

The owner's rule of 2026-12-23: internal tools have one Worker with Cloudflare Previews turned on, so the owner can see a change before production. Previews are publicly reachable and this repository is public, so a preview must never reach the real feed or its credentials. Cloudflare Previews have their own variables, secrets and bindings; Version URLs do not, and stay off ([Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)).

What `cloudflare.config.ts` sets:

| Setting | Production (`npx cf deploy`) | Preview (`npx cf previews deploy`) |
|---|---|---|
| Hosts | `nuget.jamesconsulting.biz`, and `nuget-preview.jamesconsulting.biz` registered for Previews only | Only `<preview-name>.nuget-preview.jamesconsulting.biz` and `<deployment-id>-<preview-name>.nuget-preview.jamesconsulting.biz` |
| R2 bucket (`FEED`) | `nuget-feed` | `nuget-feed-preview`, a separate bucket of made-up packages |
| Declared secrets | `READ_VERIFIERS` | `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, set in **Previews Base** |
| `workers.dev` and Version URLs | Off | Off |

The preview name defaults to the branch name, and Cloudflare creates a wildcard DNS record and certificate for the preview host ([custom domains for Previews](https://developers.cloudflare.com/workers/previews/custom-domains/)). Cloudflare adds no `X-Robots-Tag` on custom-domain previews, which is another reason to keep them behind Access.

How a preview fails closed, checked by `test/config.test.ts`:

- The preview configuration names no production host, bucket or secret, and the Worker code names no host or bucket at all, so nothing can fall back to production.
- `eng/sleet.preview.json` names only the preview bucket and a preview host.
- A preview without its bucket returns 500. Without any sign-in setting it returns 500. With only one Access setting it refuses every token. Without a valid Access token it returns 401.
- `cf` 1.4.0 refuses to upload a Worker whose declared secrets are not set ("The following required secrets have not been set"). This was read in `cf`'s deploy code; whether `cf previews deploy` runs the same check was not traced, which is why the Worker fails closed on its own.
- If the bucket `nuget-feed-preview` does not exist, `cf` creates it empty when it deploys. That is harmless: it never falls back to `nuget-feed`.

Sign-in for previews: protect them with Cloudflare Access, using the Worker's **Access** tab with **Previews only**. That covers every preview hostname of this Worker and no production path ([Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)). Access then checks every request to a preview, so every path, including the NuGet paths, carries `Cf-Access-Jwt-Assertion`, and the Worker verifies it with the preview's own two settings. A NuGet client cannot get past Access on a preview; previews are for looking at the Worker and its gallery. If Access ever cannot be used, the fallback is a throwaway reader credential used nowhere else, with its verifier set as `READ_VERIFIERS` only in **Previews Base**. That needs a reviewed change to the preview branch of `cloudflare.config.ts`, which requires the Access settings today. Never commit a credential.

Owner steps:

1. **Create the preview bucket and its token.** In R2, create the private bucket `nuget-feed-preview` with public access and `r2.dev` off. Create an Account API token with **Object Read & Write** on that bucket only, with a short expiry. Never use the production bucket's token for it.
2. **Build the sample feed locally**, with no upload: `python3 scripts/make-sample-feed.py --out <new-empty-folder>`. The folder may be relative to where you run the command. It writes five made-up package versions of three packages to `<folder>/packages`, then builds `<folder>/feed` with the pinned Sleet 8.1.0, gallery on, and validates it. It restores Sleet from nuget.org only, through `eng/nuget.tools.config`, so the production feed and the reader credential in your own NuGet settings are never contacted. It refuses the production host, and any `--base-uri` host that is not plain letters, digits and hyphens.
3. **Upload the sample packages to the preview bucket** with `eng/sleet.preview.json`, never `eng/sleet.json`. Put the preview token in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` and the account ID in `CLOUDFLARE_ACCOUNT_ID`, in the process environment only, then run these from the repository root, with `<folder>` as a full path or relative to the repository root:

   ```sh
   dotnet tool restore --configfile eng/nuget.tools.config
   dotnet sleet init --config eng/sleet.preview.json --source preview --set galleryenabled:true
   dotnet sleet push <folder>/packages --config eng/sleet.preview.json --source preview
   dotnet sleet validate --config eng/sleet.preview.json --source preview
   ```

   The feed's `baseURI` is `https://develop.nuget-preview.jamesconsulting.biz/`. NuGet clients follow it, but the gallery builds its links from its own address, so it works on any preview host.
4. **Switch Workers Builds to Worker Previews.** Under **Workers & Pages > nuget-feed > Settings > Builds**, select **Set up** in the **Set up Worker Previews** banner and select **Switch to Worker Previews**. Set the Preview command to `npx cf previews deploy`, in that dialog or afterwards under **Settings > Build**; Cloudflare's default, `npx wrangler preview`, does not fit this `cf` project. The switch cannot be undone, and the old preview model used production settings, so do this before turning preview builds on ([build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/#existing-workers-connected-to-builds)).
5. **Protect the previews with Access.** Under **Workers & Pages > nuget-feed > Access**, select **Protect this Worker behind Access**, choose **Previews only**, and allow only named people. Never choose **All traffic**. Copy the new application's audience tag from **Zero Trust > Access controls > Applications**.
6. **Set the preview's settings** under **Settings > Variables and Secrets > Previews Base**: secrets `ACCESS_TEAM_DOMAIN` (the team domain) and `ACCESS_AUD` (the audience tag from step 5). Previews do not inherit production secrets; never copy `READ_VERIFIERS` there. Previews Base changes apply to new previews only.
7. **Turn preview builds on** in **Settings > Build > Branch control > Enable Preview Builds**. The production branch stays `main`.
8. **Check a preview.** Push a branch, then open `https://<branch>.nuget-preview.jamesconsulting.biz/` in a private window. Access's login page appears; after sign-in, the gallery lists only the made-up `Example.Gallery.*` packages. Without a sign-in, `curl -sI https://<branch>.nuget-preview.jamesconsulting.biz/index.json` must not return the feed. The production feed must be unchanged.

Builds from forks get no preview. Workers Builds builds only pushes to branches of the connected repository, and a pull request from a fork pushes to the fork. GitHub Actions CI runs pull requests with read-only permissions, no secrets and no deploy. If a GitHub Actions preview job is ever added, never use `pull_request_target`, and run it only when `github.event.pull_request.head.repo.full_name == github.repository`.

A preview build runs the branch's code, including `cloudflare.config.ts`, with the Workers Builds API token. Anyone who can push a branch can therefore run their own code with that token: they could bind a preview to the production bucket, or use the token to deploy to production or reach the production bucket directly. `test/config.test.ts` makes CI fail when a preview names a production resource, but CI is a check, not a guard. Keep push access to trusted people, review every change to `cloudflare.config.ts` and the build scripts, and keep the build token's permissions to what this Worker needs.

To turn previews off, clear **Enable Preview Builds**, then delete each preview in the dashboard or with `npx cf previews delete <name>`. Optionally remove the preview Access application, the **Previews Base** secrets, the `nuget-feed-preview` bucket and its token, and, through a reviewed change, the preview domain in `cloudflare.config.ts`.

## Owner or coordinator steps from the design

- [ ] **O1 — Confirm bucket.** The host is `nuget.jamesconsulting.biz`; confirm the lowercase bucket name and remaining open questions before provisioning.
- [ ] **O2 — Submit the implementation.** The owner says `jamesconsultingllc/nuget-feed` is now public; submit this implementation through a pull request under its ruleset.
- [ ] **O3 — Provision R2.** Activate R2 if needed; create a private bucket with public access and `r2.dev` disabled; create an Account token restricted to Object Read & Write on this bucket and expiring in 12 months.
- [ ] **O4 — Configure and deploy the Worker.** Generate strong reader credentials, set `READ_VERIFIERS` in the Worker dashboard, configure Workers Builds as above (production on `main`; previews only after [Previews](#previews)), deploy on `nuget.jamesconsulting.biz`, enable Always Use HTTPS and HSTS, and consider the Free-plan rate-limit fallback.
- [ ] **O5 — Configure repository environments and secrets.** In `anonymize`, create the `nuget-feed` environment restricted to `develop`; set `R2_FEED_ACCESS_KEY_ID` and `R2_FEED_SECRET_ACCESS_KEY` there and `JCFEED_READ` at repository scope. Add `JCFEED_READ` to `anonymize-desktop`. Do not put values in this repo.
- [ ] **O6 — Run the qualification script.** Use a disposable bucket prefix or a second test bucket; verify Sleet locking, validation, deletion, and `forcePathStyle` behavior before production use.
- **O7 — Freeze and export BaGetter. Dropped.** No packages are exported or copied from BaGetter. The feed is filled by the engine's publish workflow.
- [ ] **O8 — Seed and verify the feed. Changed:** the feed was filled by a fresh publish, so the `migrate-feed.py` run below is not needed. It is kept while the script is. After configuring credentials and `CLOUDFLARE_ACCOUNT_ID`, initialize the configured source with the gallery disabled: `dotnet sleet init --config eng/sleet.json --source feed --set galleryenabled:false`. Confirm the Worker in the source `baseURI` reads the same bucket as Sleet and keep all other writers paused. Set `NUGET_FEED_USERNAME` and `NUGET_FEED_PASSWORD` in the process environment to a Worker reader credential without recording it in shell history or logs. Run `python3 scripts/migrate-feed.py --export-dir <export-dir> --config eng/sleet.json --source feed --apply`; it checks existing packages by hash, pushes missing packages without `--skip-existing` or `--force`, runs Sleet validate, and rechecks destination hashes. A mismatch or failed push stops the migration. Staging requires a filesystem supporting hard links; use `--staging-dir` to choose one with enough space. Unset the reader credential afterward. Verify every package hash independently through the Worker with `scripts/verify-feed.py` once implemented. Do not push the export directory directly. The gallery stays off here; to add it later, see [Package gallery](#package-gallery).
- [ ] **O9 — Publish to this feed. Changed:** there is no migration to merge and no dual publish. The engine publishes to this feed only; verify a publish cycle and a restore probe.
- [ ] **O10 — Approve the consumer cutover.** Merge the config switch only after clean-cache restore passes on all four runner types.
- [ ] **O11 — Configure owner machines.** Add each machine's credential to its user-level NuGet config using the macOS steps above, then use the fresh-packages-directory credential check above.
- [ ] **O12 — Configure Claude cloud. Changed:** this no longer waits for a migration. Add the `claude-cloud` network secret for `nuget.jamesconsulting.biz`, remove any BaGetter settings left in setup scripts, and verify with a fresh session restore.
- [ ] **O13 — Retire BaGetter. Changed:** BaGetter is retired, with no rollback window and no export archive. Confirm that `BAGETTER_API_KEY` is deleted and the server is shut down.
- [ ] **O14 — Set operational reminders/schedule.** Add the R2 token expiry to `RUNBOOK.md` with a reminder 30 days beforehand, and schedule a daily restore probe in an appropriate private repository. This public repository must not use self-hosted runners.

## Owner decision from the final design

- [ ] Confirm the Desktop pin bump policy: a scheduled self-hosted job in `anonymize-desktop` should open a PR for the newest feed version; only the coordinator merges it after normal gates. Keep the Desktop package pin and the engine's `AnonymizeDesktopPackageVersion` mirror synchronized until that automation exists.

## Implementation gaps

- [ ] `scripts/new-credential.mjs` is not implemented; credential generation remains an owner operation and needs a reviewed local helper.
- `scripts/bagetter-export.py`: **Dropped.** It was never written, and without a migration no exporter is needed.
- [ ] `scripts/verify-feed.py` is not implemented; hash verification through the Worker is required before cutover.
- [ ] `scripts/make-fixture.sh` and a real Sleet 8.1.0 fixture are not implemented; the existing `test/fixtures/feed/index.json` is a hand-written stand-in and does not establish Sleet interoperability. Its `PackageDetailsUriTemplate/5.1.0` resource has the URL shape that `sleet gallery update` wrote to a local Sleet 8.1.0 test feed.
- [ ] `RUNBOOK.md` is not implemented; token rotation, reader management, lock recovery, restore probing and backup recovery still need an operational runbook.
- [ ] Cloudflare Access sign-in and Cloudflare Previews are tested only locally. Confirm on the live site that Cloudflare forwards the `CF_Authorization` cookie on the public path overrides, that the overrides match nested paths and query strings, and that a preview reaches only `nuget-feed-preview`, with the checks in [Gallery sign-in with Cloudflare Access](#gallery-sign-in-with-cloudflare-access) and [Previews](#previews).
