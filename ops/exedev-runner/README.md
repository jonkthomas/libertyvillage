# exe.dev content runner package

This package implements the six regular UTC jobs, optional held-blog preparation and optional October backfill (plus the on-demand staging-only `weekly-roundup`) in `docs/specs/exedev-content-runner.md` r7. The root launcher reads the two mode-0600 env files, binds one target, and starts the same `lv-runner@.service` for calendar and on-demand work. The Node worker pins one public Git SHA per run and uses only the pinned tree for content export, submit, gate, deploy and smoke. It creates a disposable scratch copy for the blog and SEO SDK agents. The generator runs as `lv-generator` in a transient systemd unit with `ProtectSystem=strict`, `ReadWritePaths` limited to scratch and cache, `NoNewPrivileges`, and only its job's source/AI keys. It has no DB URL, deploy hook, Slack webhook, bypass, SerpApi, GitHub token, or exe.dev proxy. The trusted worker treats scratch as disposable: it copies only bounded, regular-file `data/*.json`, blog JPGs, and declared task artifacts into the trusted tree; it never parses, executes or copies scratch code/config. All other changed paths are logged with a bounded name list and discarded without application-level reads or copying; the trusted Git status path census may hash tracked bytes. A missing required output or invalid transfer artifact fails closed.

Scratch is removed after generator success or failure; before each run the root launcher logs and removes direct scratch entries and slot secret files older than two days, excluding the current slot and slots with active runner/generator units, without following symlinks.

The daily news source process optionally accepts `TREG_TOKEN` for article-extraction fallback through `treg.web.extract` and `LV_NEWS_TREG_MAX_CALLS` for its per-run call cap (default 20, maximum 20; `0` disables fallback). Each relay request has a US$0.02 cost ceiling, so the default cap permits at most US$0.40 per run. An operator can add these names to the existing mode-0600 `/etc/lv-runner.env` or target-specific env file after approval for that VM change. They are scoped to `sourceEnv('news')`; content submit/gate/deploy, other source jobs and the generator do not receive them. No token means direct fetching only. Each `news-decision` receipt records discovered/evaluated counts, prefilter/evidence pass counts, refusal counts, final status/error code, final gate/validation codes, human-gate codes and treg fallback calls. A publisher model/schema failure logs its persisted decision before retaining the failed command outcome. Missing historical counts remain `null`, rather than appearing as zero; receipts contain no candidate titles, URLs, article text or credential values.

## Install on `lv-content-runner.exe.xyz`

Do this from a checkout containing the approved runner commit. Node **v22.23.2** is already installed on the VM; the installer asserts that version. The two root env files are already present and must remain owner root, mode 0600. `/etc/lv-runner.env` supplies common source keys; `/etc/lv-runner-staging.env` must supply `CONTENT_TARGET=staging` for weekly-roundup, `CONTENT_DATABASE_URL`, `CONTENT_DATABASE_URL_UNPOOLED`, `CONTENT_DB_NAME=lv_staging`, `CONTENT_SITE_URL` for the staging alias, `CONTENT_SITE_BYPASS`, `CONTENT_DEPLOY_HOOK_URL` for staging, `SLACK_WEBHOOK_URL`, plus source/AI keys. `GOOGLE_SERVICE_ACCOUNT_JSON` is converted to two private temporary files at run time. As verified read-only on 2026-10-22, `/etc/lv-runner-production.env` is already installed with `CONTENT_DB_NAME=neondb` and `LV_RUNNER_PRODUCTION_ENABLED=1`. The global `/etc/lv-runner.hold` remains the write stop; file presence does not authorize activation.

Only weekly-roundup requires an env-file `CONTENT_TARGET` match (`launcher.sh:191–194`). Other jobs still derive and export `CONTENT_TARGET` from the service target (`launcher.sh:195`); their production env files do not need this additional key.

```sh
sudo bash ops/exedev-runner/install.sh
sudo env PLAYWRIGHT_BROWSERS_PATH=/opt/lv-runner/chromium npx --yes playwright@1.58.2 install --with-deps chromium
sudo systemctl daemon-reload
sudo systemctl list-timers --all | grep -E 'topic-discovery|seo-improvements|discover-businesses|news|weekly-growth-report|weekly-blog' || true
```

The installer creates `lv-runner` and `lv-generator`, installs the launcher, a narrow root generator helper entry, the service template and seven timers. **It does not enable any timer and always disables `lv-runner-seo-improvements.timer`, including on reinstalls; it leaves the other six timers' existing enable states unchanged.** The SEO staging fixer failed twice with submission 5 still gating, so [issue #182](https://github.com/jonkthomas/libertyvillage/issues/182) holds this lane off until an independently observed staging acceptance. The production timers refer to `/etc/lv-runner-production.env`; preserve the installed file and the global hold until John approves the activation window. The global hold also blocks staging UAT. The public origin must remain exactly `https://github.com/jonkthomas/libertyvillage.git`; no GitHub write integration or proxy access is used.

## Staging UAT commands

Each command creates a fresh slot. Copy the slot printed on success or read the private JSONL log name for a retry with `--slot`; include the same `--topic` and `--dry-run` options on that retry. Other jobs keep one idempotency key per slot, `runner:<job>:<target>:<slot>`, and resume an existing submission before regenerating. A new invocation gets a new slot.

```sh
sudo lv-runner run topic-discovery --target staging
sudo lv-runner run seo-improvements --target staging
sudo lv-runner run discover-businesses --target staging
sudo lv-runner run news --target staging
sudo lv-runner run weekly-growth-report --target staging
sudo lv-runner report weekly-growth-report --latest
sudo lv-runner run weekly-blog --target staging --topic 'A verified Liberty Village topic'
sudo ls -l /var/log/lv-runner
```

The weekly-blog acceptance run must omit `--dry-run` and show a new post through staging gate, deploy, and smoke. Generator-created backup, draft and note files outside the transfer allowlist stay scratch-only; even unexpected files do not block a valid data transfer. SEO scratch code suggestions are logged and send a run-reference-only human-PR Slack notice, never a bot code PR. The news job resumes any `open` or `gating` news submission, or pending published propagation, before drafting another candidate. At least one healthy source is required. Zero qualified news posts and zero discoveries are normal. `--dry-run` on news does not resume or publish. The `seo-improvements` job is now the refresh loop ([docs/runbooks/refresh-loop.md](../../docs/runbooks/refresh-loop.md)): it ranks live blog posts by Search Console missed clicks, snapshots each one in `content.refresh_snapshots` (at most 2 refreshes per ISO week), has the SEO agent rewrite only that post, and submits it as kind `refresh` through the new-post gate; SEO code suggestions still go to the private log and a run-reference-only Slack notice for a human PR. Weekly-blog and weekly-roundup use the durable cadence tables instead of local topic state; see below.

## Durable cadence (weekly-blog, weekly-roundup)

Roundup reasoning, writing, reviewer probes and reviews reuse the daily-news `generateDraftWithModel` adapter with `reasoningEffort: 'low'`. The adapter serializes `reasoning: { effort: 'low' }` only for OpenRouter Chat Completions, matching #290; all existing token, call and publication limits remain in place.

The proposed `lv-runner-weekly-roundup.timer` uses Wednesday/Friday/Sunday 16:00 UTC opportunities for one canonical ISO-week edition. New or disabled timers remain disabled on installation; reinstall preserves an already-enabled roundup timer and never enables or starts it. Production stays census-only and both launcher paths and the runner still refuse production roundup. Coordinated activation remains a separate operator action.

Incremental paid data providers default to off/$0 in `ROUNDUP_PAID_PROVIDERS`: Apify, Serper and BytePlus/ARK cannot be enabled by credentials or an environment flag, including ARK through the model resolver. Positive data-provider caps alone remain blocked pending reviewed accounting and hard stops. Other model calls use the existing news transport: at most six reasoning calls at 9,000 output tokens and six writer/reviewer/probe calls combined; author calls use the daily-news 12,000-token cap, reviews retain 7,000 and probes 256. The conservative direct-model allowance is 12 calls and 126,000 output tokens per edition attempt; this is a token bound, not a metered dollar cap. The content gate retains its existing SDK budget. No environment knob raises these ceilings. Local tests use fixture HTTP transports. The runner derives `ROUNDUP_SOURCE_TARGET` from its trusted target and passes `--target` to collection/writing; source code rejects mismatched targets and DB/deploy/Slack/GitHub credentials. `result.json.receipt` exposes safe edition, reason and source counts; raw evidence remains in private artifacts. Healthy daily news no-posts remain digest-only. Roundup holds reuse the existing `alertFailure` incident path, once per target/edition.

Before each fresh runner pipeline, an exclusive claim in `/var/lib/lv-runner/roundup-model-attempts/<target>/<ISO-week>/` consumes one of **two** code-fixed weekly spending opportunities. This also applies to census-only runs and collection/writer failures; a crash or torn claim stays occupied. Later slots return `roundup-model-attempt-cap` before collection or models. Claims survive runner restart/reinstall and must be retained during rollout. The next UTC ISO week gets its own two opportunities: at most 24 direct model calls / 252,000 output tokens per target/week under the per-attempt ceilings above. Existing canonical editions return a quiet `roundup-already-published` no-op before spending, without claiming a new hosted cadence receipt. Retained-artifact submission/resume uses the original publication key without another generation claim. This host-state cap covers fresh runner pipelines; it does not add a model-dollar ledger or change the content gate budget.

`docs/specs/content-cadence-2026.md` governs both jobs; `/var/lib/lv-runner/topic-state.json` is no longer read. Their idempotency key is the DB attempt key (`cadence:sha256(target|week|lane|slot|ordinal)`), not the run slot, so any later run resumes the same submission.

- **weekly-blog**: `cadence count` first; two current-live content posts is a no-op with no model spend. Otherwise it reserves content slot 1 then 2, resumes an open attempt by its original key (lookup → attach → gate), or retries a crash-before-submit with the same key only when the rebuilt trusted pack is identical. New intents come from `data/topic-queue.json` blog topics filtered by `checkTopicGroundability` (live posts plus all-time smoked/consumed fingerprints from `cadence consumed`) before any generator spend; at most three normal intents per slot per week, four generations per run, and on Sunday only up to two directory-derived reserve guides (one per business category whose live records pass `reserveGuideEligibility`; the pack is built only from that category, a category already reserved this week is never reused, and a category whose full-directory selection is not category-pure is skipped before spend). The runner builds the source pack from the fresh export, records `cadence attempt` with `pack.fingerprint` as digest, runs the generator, and requires the scratch sidecar fingerprint to equal it and `verifySourcePack` to pass against the pre-generation export. It then submits `--source-pack <trusted pack>` (never the sidecar). No post, a bad sidecar or a submit refusal records `failed-before-submit`; gate reject/block records that outcome; then the next distinct intent runs. Smoke records `smoked` then `consumed` (the CLI observes the hosted alias); pending propagation keeps the attempt open. Any run ending below two posts fails with a safe class (`weekly content missed` on Sunday). Every weekly-blog/roundup run first runs `cadence deadline` for the prior week plus up to four older weeks with cadence rows (oldest first, idempotent), then `cadence deliver-alerts`; the current week is never deadline-evaluated. Scratch receipts never count. **Missed-alert start week:** set `CADENCE_START_ISO_WEEK=YYYY-MM-DD` (UTC Monday) only in `/etc/lv-runner-staging.env` or `/etc/lv-runner-production.env` for that target when activating its cadence. Earlier weeks are skipped, including the immediate prior week; a configured active prior week still alerts even if it has no slots. With no setting, each run defaults to its current week and logs `cadence-start-week-defaulted`: missed-week alerts stay suppressed until a fixed start week is configured. An invalid date fails before content attempts. This setting does not enable a timer or publication. Older catch-up still requires a slot or attempt and stays bounded to four prior weeks. Production weekly-blog will also alert for missing news while weekly-roundup remains staging-only; John must decide production roundup activation separately.
- **weekly-roundup** (on-demand, timer disabled, **staging only**; runner, `main()` and launcher refuse production): the structured-source pipeline in `docs/specs/weekly-roundup-v2.md`. The per-target mode is compiled into the pinned tree's `scripts/content/roundup-mode.mjs` (`ROUNDUP_PUBLICATION = {staging:'structured-v2', production:'census-only'}`) and loaded by the runner from that tree; it is not an environment, request or CLI toggle, and `request.dryRun` stays rejected. Any other mode fails with `roundup publication disabled`. A run evaluates prior-week deadlines, then (structured-v2 only) reconciles prior-week roundup attempts, then runs `cadence count` (one current-live roundup is a no-op). **structured-v2 (staging):** reserve roundup slot 1, resume or retry an open attempt by its original key, otherwise export, run `scripts/news-pilot/roundup-v2-run.mjs --collect --out <state>/roundup/<slot>/collect --now <T_plan>` and `--run <collect> --out <out> --root <repo> --now <T_plan>`. `validateRoundupOutput` keeps the week/slug/one-new-post/pack-digest identity checks and adds `pipeline==='structured-v2'`, `units ≥ 3`, `coreAnchorUnits ≥ 1`, a 64-hex `verifyDigest`, and a well-formed `roundupCoverage` on the new post. A `hold` decision (the §7 rule: fewer than 3 counted units or no core non-class unit) is non-terminal: no attempt, the slot is released, a later slot re-collects, and when a staging Slack webhook is configured one bounded notice (week, unit/core counts, top reasons; no URLs or evidence text) is sent. A publish decision persists the artifacts (plus the snapshots the pack cites) under `roundup-attempts/<target>-<week>-<digest>`, records the attempt, and submits. If the pack cites Instagram, `submitRoundup` first runs the source-only `scripts/news-pilot/ig-refetch.mjs --pack <attemptDir>/pack.json --out <attemptDir>/ig-refetch.json` under `sourceEnv('weekly-roundup')` and passes `--ig-refetch` to `content submit`; a helper failure only makes submit refuse the Instagram units. Submit re-verifies every unit at `T_submit`, re-applies the 3/1 rule, reconstructs prior coverage from live DB roundup posts and re-derives `roundupCoverage`; gate, deploy and smoke are unchanged. **census-only (production value):** runs the same v2 pipeline with `--dry-run`, checks `data/posts.json` stayed byte-identical and returns a bounded census hold; no reservation, attempt, submit, gate, deploy or smoke. The trusted CLI independently refuses `submit --kind roundup` before opening a DB unless the bound target's compiled mode is `structured-v2` and the result is a structured-v2 result with a `verifyDigest` (the `--kind=roundup` spelling is always refused). Holds are an honest outcome: the Monday `WEEKLY_NEWS_MISSED` deadline alert still applies after `CADENCE_START_ISO_WEEK` is configured. The regular daily `news` job is separate and unchanged.
- **Prior-week roundup reconciliation** (structured-v2): before the current-week count, `cadence unresolved --lane roundup` (oldest first; the blog lane passes `--lane content`) yields attempts from ended weeks; at most two are processed, more fails with `prior roundup backlog exceeds recovery budget`. Each reserves that old week's roundup slot (`prior roundup slot held` if another owner has it), resumes with the **original** idempotency key, and never drafts or submits an old-week edition: no submission records `failed-before-submit`; pending publication fails with `prior roundup publication pending`; smoke inside the old week is consumed; smoke in a later week becomes terminal `late-smoked` (the old week stays missed and its `WEEKLY_NEWS_MISSED` intent is kept; the old slug never counts for the new week). The late proof is the CLI's `currentLiveSubmission` check that the old-week slug is current-live at its published rev (`cadence current-live --submission-id <id>`, read-only); if it is not, the original key is held with the safe class `prior roundup smoke not current-live` and the submission ID, exactly as for the content lane. Resume reads only the DB and the idempotency lookup, so VM state loss changes nothing.
- **Instagram credential:** `APIFY_API_TOKEN` lives only in the root-only target env files and is passed only through `SOURCE_ENV['weekly-roundup']` (the collector and the `ig-refetch.mjs` helper). It is never in `trustedEnv` (submit, gate, deploy), the `lv-generator` environment, any other job's source env, model requests, logs or Slack. If it is missing, Instagram is `unavailable` for that run and the run still completes. `SERPAPI_API_KEY` is no longer passed to weekly-roundup.

```sh
sudo lv-runner run weekly-blog --target staging
sudo lv-runner run weekly-roundup --target staging
```

**Pre-merge dry run (operator machine, at the reviewed PR head; spec §10.4).** No reservation, attempt or submit; no DB URL in the pipeline env; `data/posts.json` must stay byte-identical:

```bash
SHA=<reviewed PR head SHA>                      # gh pr view <PR> --json headRefOid -q .headRefOid
DRY=$(mktemp -d)
git worktree add --detach "$DRY/tree" "$SHA" && cd "$DRY/tree"
test "$(git rev-parse HEAD)" = "$SHA"
npm ci --ignore-scripts
node scripts/content/cli.mjs export --root . --target staging      # read-only export of live staging content
shasum -a 256 data/posts.json > "$DRY/posts.sha256"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
env -i PATH="$PATH" HOME="$HOME" SERPER_API_KEY="$SERPER_API_KEY" APIFY_API_TOKEN="$APIFY_API_TOKEN" OPENROUTER_API_KEY="$OPENROUTER_API_KEY" DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" ROUNDUP_REASON_PROVIDER=openrouter ROUNDUP_REVIEW_PROVIDER=deepseek \
  node scripts/news-pilot/roundup-v2-run.mjs --collect --out "$DRY/run" --now "$NOW"
env -i PATH="$PATH" HOME="$HOME" SERPER_API_KEY="$SERPER_API_KEY" APIFY_API_TOKEN="$APIFY_API_TOKEN" OPENROUTER_API_KEY="$OPENROUTER_API_KEY" DEEPSEEK_API_KEY="$DEEPSEEK_API_KEY" ROUNDUP_REASON_PROVIDER=openrouter ROUNDUP_REVIEW_PROVIDER=deepseek \
  node scripts/news-pilot/roundup-v2-run.mjs --run "$DRY/run" --out "$DRY/out" --root . --now "$NOW" --dry-run
shasum -a 256 -c "$DRY/posts.sha256"           # must print OK
```

Evidence: `signals.jsonl` counts per source, snapshot digests, `verify-report.json` (admitted/excluded by reason), `plan.json`, `draft.json` and review findings, `result.json` with `published:false`, and the `OK` line. **Post-merge runner verification** happens only on the SHA the runner pins from `staging`: after the protected merge, `sudo lv-runner run weekly-roundup --target staging`; the run's private JSONL log must show a `code-pinned` line whose `sha` equals the merge commit (`gh pr view <PR> --json mergeCommit -q .mergeCommit.oid`) or a descendant of it (`git merge-base --is-ancestor`), with `ref` `staging`. A publish needs the submission ID, real-model gate rounds (overall ≥8, `blocking_count=0`), deploy and smoke, `cadence count` `roundupCount=1`, and the hosted alias serving `/blog/liberty-village-news-week-YYYY-wWW` with `roundupCoverage` in the export. A hold is correct but not acceptance; never add units or relax a rule to force one. Production stays `census-only`; lifting `stagingOnly`, flipping the production mode or adding timers is John's protected action.

**Prior-week smoke hold (operator path):** A post may have passed item smoke but no longer be current-live at the hosted alias. The runner preserves the original attempt/key, stops new-week drafting, logs the safe class `prior content smoke not current-live` with the trusted submission ID, and sends a hold alert naming that ID when Slack is configured. `prior content slot held`, `prior content publication pending`, and `prior content backlog exceeds recovery budget` are also distinct safe classes, not generic crashes. Inspect `cadence status` for the original week and `show --submission <id>` with the correct target/env, then compare the exact published revision with the hosted alias; restore/retry propagation under the **original** submission if safe, and rerun the same target/slot after the alias is current-live. If superseded, unpublished, or irrecoverable, keep `/etc/lv-runner.hold` / the cadence timer off and escalate to John for a separately reviewed, fenced operator terminal-transition policy. **Do not edit cadence tables by hand, skip the old attempt, invent a smoke receipt, or republish a replacement under a fresh key to bypass this hold.** A permanently failing terminal-error Slack webhook similarly keeps notification pending on the original key until delivery succeeds. This path is a staging-PR safety hold, **not production activation approval**.

## Evaluator retirement

The Git-era `full-autonomous-loop.eval.mjs` and its lock were retired with the autonomous coordinator. The original `canary104-grounding.eval.mjs` and `evals/canary104-grounding.sha256` remain byte-for-byte archived, not relocked; ordinary `test:automation` runs the live canary assertions through `canary104-successor.test.mjs`, superseding only its obsolete coordinator-workflow wiring check. The historical citations in `docs/specs/neon-content-store.md` describe the retired evaluator, not active runner coverage.

## Negative checks

```sh
node --test tests/runner/runner.test.mjs
bash -n ops/exedev-runner/launcher.sh ops/exedev-runner/install.sh
node --check ops/exedev-runner/runner.mjs
sudo test -e /etc/lv-runner.hold
sudo systemctl is-enabled lv-runner-topic-discovery.timer lv-runner-seo-improvements.timer lv-runner-discover-businesses.timer lv-runner-news.timer lv-runner-weekly-growth-report.timer lv-runner-weekly-blog.timer
```

As of 2026-10-22 the five non-SEO timers are enabled but inactive; SEO must stay disabled. During UAT, verify inactivity as well as enable state. The test suite covers wrong DB/site/bypass bindings, same timer and on-demand service, stable slot keys, scratch CLI poisoning, the agent's key allowlist, topic state and news handoff. On the VM, the anonymous public clone's `git push --dry-run` has already been observed to fail with `could not read Username`; repeat after install using a disposable clone if the GitHub integration or proxy configuration changes. Do not put tokens in the negative test environment.

```sh
sudo -u lv-generator env -i HOME=/var/cache/lv-generator PATH=/usr/local/bin:/usr/bin:/bin GIT_TERMINAL_PROMPT=0 git clone https://github.com/jonkthomas/libertyvillage.git /var/cache/lv-generator/push-negative
sudo -u lv-generator env -i HOME=/var/cache/lv-generator PATH=/usr/local/bin:/usr/bin:/bin GIT_TERMINAL_PROMPT=0 git -C /var/cache/lv-generator/push-negative push --dry-run origin HEAD:refs/heads/lv-runner-negative-check
```

The second command must fail without credentials. The generator unit also sets an invalid push URL. Treat any successful dry-run push as a blocker.

## Protected switch

Parent owns protected branch settings, production credentials, timers and production on-demand runs. Only after the five accepted staging job journeys, exact-head gate, branch switch checks, and confirmation: verify the already-installed `/etc/lv-runner-production.env` remains mode 0600 with `CONTENT_DB_NAME=neondb`, production URL/site/hook, no bypass, and `LV_RUNNER_PRODUCTION_ENABLED=1`. **Before reinstalling the production runner**, John must run `node scripts/content/cli.mjs migrate --target production` with the production `CONTENT_DATABASE_URL_UNPOOLED`, `CONTENT_DB_NAME=neondb`, and `CONTENT_SITE_URL=https://libertyvillage.co` (from the root-only production env file, not staging) in the protected switch window, and verify migrations 0002, 0003, 0004 and 0005 plus the `content.cadence_evidence_retries` table completed. Without the cadence schema the new weekly-blog and weekly-roundup runners fail closed; do not enable their timers first. Install the matching `runner.mjs`, `launcher.sh` and `generator_diag.py` together: an old root helper cannot relay the new runner's bounded blog outcome and will make weekly-blog fail closed. Set the fixed `CADENCE_START_ISO_WEEK` in the target env before any scheduled cadence run (missing config deliberately avoids retrospective alerts). Keep `/etc/lv-runner.hold` available as the immediate write stop. Disable `lv-supervisor.timer` **and** `lv-supervisor-sentinel.timer` before enabling the weekly-blog timer. In the coordinated window after GHA writer schedules stop, enable only `lv-runner-topic-discovery.timer`, `lv-runner-discover-businesses.timer`, `lv-runner-news.timer`, `lv-runner-weekly-growth-report.timer`, and `lv-runner-weekly-blog.timer`. **Keep `lv-runner-seo-improvements.timer` disabled** even though the old GHA SEO schedule is retired; this is a deliberate temporary no-writer gap, not an unverified SEO acceptance. Enable SEO only after #182 reaches real staging gate acceptance and a separately guarded production decision; never enable old and new SEO writers together. Production on-demand requires `--production-approved` after parent/John authorization. For this recovery, follow the canonical rollback in [the go-live runbook](../../docs/specs/lv-weekly-loops/go-live-runbook.md): restore the hold and stop runner timers. Any restoration of GHA triggers or supervisor timers needs a separate protected decision; never restart an old writer as part of this fix.

The runner logs job, target, slot, code SHA, submission ID, gate/deploy exit, bounded error codes and redacted validation/rejection guidance under `/var/log/lv-runner` mode 0700. The root helper separately writes a maximum 64 KiB root:root 0600 per-slot JSONL diagnostic under root-only `/var/log/lv-generator`: model/MCP status, tool counts, SDK summary, postWritten and closed-set stop reason only. Raw assistant/tool text, candidate bytes and env values are not persisted. Slack failure text uses only job, target and slot, except an unresolved prior smoke hold also names its trusted numeric submission ID; alert failures are logged locally. `flock -n` makes overlap visible and skips the second run. No production job is run by installation.

Every nonzero content CLI exit also writes a private `cli-failure` record, including allowed exits and failures caught during refill. It names the actual `operation` (for example `cadence-preflight`, `submit` or `gate`), `elapsedMs`, exit and `errorCode`, plus an `errorEnvelope` projected to a code and at most 500 redacted message characters (under 2 KiB). Conflict details, candidate/content fields and raw stdout are excluded; stdout above 8192 bytes or without a JSON error envelope gets an explicit unavailable marker. The existing bounded stderr `excerpt` stays separate. These diagnostics do not go to Slack.

Only `cadence preflight` can retry automatically: its initial DB binding and migration/table checks are read-only SELECTs, so repeating them is idempotent. The exact pg-pool handshake-timeout message is classified `cli-db-connect-timeout` with synthetic code `PG_CONNECT_TIMEOUT`; a driver `connect ETIMEDOUT` retains `ETIMEDOUT` and gets DB attribution only in preflight, where no HTTP client runs. One retry follows a 45000 ms wait, retaining the first failure and logging every `cadence-preflight-attempt` and `cadence-preflight-retry`. A second failure stops the run. No retry is added to submit, gate, writes, schema errors, statement timeouts or generic timeouts. This bounded recovery does not establish the historical Nov 29 root cause; compare the next scheduled operation, code, message and elapsed time.

**Slack wording:** every #libvillage message (runner alerts, publish/failure notices, missed-week alerts, the weekly digest) is written from the shared plain-English map `ops/weekly-digest/lib/plain-english.mjs`: what happened, why it matters, what to do, one link, with run/submission ids only in a trailing `Ref:` line. The installed runner loads the map from the pinned repo checkout; if it cannot, the alert falls back to one generic sentence plus the run reference. Add a new failure code to that map when you add it to `SAFE_FAILURES`; unknown codes read "investigating" and link the fix-it tickets.


## October 2026 recovery

Follow [the protected go-live runbook](../../docs/specs/lv-weekly-loops/go-live-runbook.md).
Set `CADENCE_START_ISO_WEEK=2026-09-28` in each target-specific env file at
activation so missed-week alerts no longer default to the moving current week.
The opt-in `october-blog-backfill` daily job uses the existing cadence ledger,
trusted blog generator and publication path for the seven requested October
labels, at most one post per actual UTC date. Its timer is installed without
being enabled. No October news backfill and no SEO activation.


## Optional held-blog preparation

`weekly-blog-prepare` prepares up to two reviewed posts on Monday/Tuesday at
14:00 UTC, binding slot 1 to Wednesday 11:00 UTC and slot 2 to Sunday 11:00 UTC.
The existing Wednesday/Sunday weekly-blog job releases the same approved revisions
when due. Preparation does not publish, deploy, smoke or resume ordinary pending
publications. It uses existing qualified inventory without a discovery refill.
Both jobs use the same target environment, source policy and weekly-blog failure
incident path. A held result is private supply; only hosted, smoked exact revisions
count toward weekly output. Missed dates expire before recovery; never-public
closures require fresh admission and review before intent reuse.

The installer installs this timer **disabled** (also on reinstall).
`bash ops/exedev-runner/install.sh --plan` renders its actual unit actions without
installing anything. Activation additionally requires `LV_HELD_PREPARE_ENABLED=1`
in the target-specific env file; a shared/caller value is discarded. This does
not grant activation authority. Keep preparation off until the compatible CLI,
runner, root launcher and generator have been reviewed and installed together.
Pause/drain runners and migrate through **0010 before deploying this code**;
0010 replaces CHECKs and waits on in-flight row locks. Cadence preflight refuses
an older schema. Existing Wednesday/Sunday/news/SEO unit schedules are unchanged.

While holds exist, freeze the content-policy code and effective `LINT_MODE` /
`LV_VOICE_BLOCKING` environment between preparation and release. A changed policy,
source, date or image invalidates approval and closes never-public work before
fresh selection; approved dates are never rewritten. Before a required deploy or
rollback, use the compatible CLI to close never-public holds, then deploy and
prepare fresh work. Keep forward schema 0010; a pre-0008/0009 code rollback is
unsafe. The multi-day hold uses the durable attempt ledger; each run reacquires
an ordinary lease of at most 3600 seconds. Already-terminal attempts never clear
or update the slot lease when closed, preserving a newer claimant's reservation.
