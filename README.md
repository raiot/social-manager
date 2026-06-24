# Social Manager

Restricted MVP for drafting and publishing posts or replies to X through a browser, with Telegram approval before anything can leave the queue.

The default mode publishes approved drafts automatically: `dry_run: false` and `publish_enabled: true`.

## What It Does

- Generates post or reply drafts from `config/personality.md` and `config/constraints.yml`.
- Sends every draft to Telegram with Approve, Edit, and Reject buttons.
- Lets you edit a draft in Telegram, re-runs only local constraints, and sends it back for approval.
- Lets you suggest a new angle in Telegram, calls the model again, and sends the regenerated draft back for approval.
- Publishes approved drafts through Playwright using a persistent Chromium profile.
- Confirms in Telegram when an approved draft is published.
- Notifies Telegram when publishing fails and offers Retry.
- Can manually scout the X Following/Siguiendo timeline, pick one random relevant tweet from the latest visible candidates, and request Telegram approval for a retweet or quote retweet.
- Blocks duplicate posts with the same normalized text before opening X.
- Stores drafts, approvals, failures, and publish events in SQLite.
- Saves pre-publish screenshots under `data/screenshots/`.
- Supports `/pause` as a Telegram kill switch.

## What It Does Not Do

- It does not use the X API.
- It does not bypass CAPTCHA, MFA, lock screens, rate limits, or security prompts.
- It does not store X username/password.
- It does not publish without an approved draft.
- It does not automate likes, follows, DMs, or broad scraping.
- It does not retweet automatically; timeline amplification starts only from a manual Telegram command.

## Files

```text
config/
  personality.md        # voice and examples
  constraints.yml       # forbidden topics, limits, publish mode
  schedule.yml          # cron windows and topics
.secrets/
  telegram_bot_token
  telegram_allowed_chat_ids
  openai_api_key        # optional, only if generation.provider=openai
  xai_api_key           # optional, only if generation.provider=xai
  gemini_api_key        # required when generation.provider=gemini
data/
  browser-profile/      # persistent X session
  poster.sqlite         # drafts, approvals, events
  screenshots/
assets/
  bot-mascot/           # default Telegram interaction/status mascot images copied into Docker
```

## First Setup

Create local secrets from the example folder:

```sh
cp -R .secrets.example .secrets
```

Edit these files:

```text
.secrets/telegram_bot_token
.secrets/telegram_allowed_chat_ids
.secrets/gemini_api_key
```

To learn your Telegram chat id, start the bot with an empty or wrong allowed list and send `/start`; it will reply with the id to add.

Build the containers:

```sh
docker compose build
```

Run a quick shape check:

```sh
docker compose run --rm bot yarn doctor
```

## Login To X

Start the login browser:

```sh
docker compose --profile login up login
```

Open:

```text
http://localhost:6080/vnc.html
```

Log in to X manually. When the account is ready, stop the login service. The session is saved in:

```text
data/browser-profile/
```

## Run The MVP

After secrets are configured and X has been logged in once, normal startup is:

```sh
docker compose up -d
```

That starts `bot`, `scheduler`, and `publisher`. The `login` browser is under
the `login` profile, so it does not start during normal operation.

Telegram commands:

```text
/draft topic
/reply https://x.com/someone/status/123 topic or intended angle
/queue
/approve full_draft_id
/reject full_draft_id
/edit full_draft_id new text
/suggest full_draft_id topic or angle to expand
/retry full_draft_id
/retweet_scout
/retweets
/quote_retweet full_retweet_id comment
/pause
/resume
/status
```

Inline buttons on draft cards are the normal approval flow.
Editing never calls the model API again. Any edit resets the draft to
`pending_approval`, so the edited text must be explicitly approved before the
publisher can post it.
Suggest calls the configured model again using your topic, angle, or expansion
request, replaces the draft text, re-runs local constraints, and requires a new
approval before publishing.

Manual retweet flow:

```text
/retweet_scout
```

The publisher opens X Home in the saved browser session, switches to
Following/Siguiendo, reads visible posts, filters them through the configured
PetMed keywords, chooses one random candidate from the first 5 eligible tweets,
saves a screenshot, and sends it to Telegram.

Telegram then offers:

```text
Retweet | Quote | Reject
```

`Retweet` approves a simple repost immediately. `Quote` asks for your comment,
runs local constraints on that comment only, and sends the same screenshot back
with:

```text
Approve Quote | Edit Quote | Reject
```

Quote edits do not call the model API. If retweet or quote publishing fails,
Telegram receives the failure reason and a Retry button.

Retweet scouting is intentionally narrow by default:

```yaml
retweets:
  timeline: following
  sample_size: 5
  candidate_scan_limit: 25
  required_keywords:
    - pet
    - dog
    - cat
    - mascota
    - perro
    - gato
    - veterinario
    - vacuna
    - cuidado
    - patitas
```

If `timeline` is `following`, the scout refuses to proceed when it cannot click
the Following/Siguiendo tab. Use `timeline: home` only if you explicitly want X's
broader Home/For You behavior.

## Schedule

The scheduler is enabled by default for three draft windows per day:

```yaml
enabled: true
timezone: America/Hermosillo
windows:
  - days: [sun, mon, tue, wed, thu, fri, sat]
    at: ["09:00", "13:00", "17:00"]
```

The scheduler container runs cron every minute; the app only creates a draft
when the configured day/time matches. Each draft still requires Telegram
approval before publishing.
These windows control proposal timing only. Once a draft is approved, the
publisher attempts to post it within a few seconds and then confirms success in
Telegram.

## Publishing Modes

The default in `config/constraints.yml` is:

```yaml
publishing:
  dry_run: false
  publish_enabled: true
```

In this mode, approved drafts open X, fill the composer, save a pre-publish
screenshot, and publish. The publisher checks for approved drafts every few
seconds.

If publishing succeeds, Telegram receives a confirmation message. If publishing
fails because of an external/browser issue, the draft is marked `failed`,
Telegram receives the failure reason, and you can use the Retry button or:

```sh
/retry full_draft_id
```

To rehearse without posting, set:

```yaml
publishing:
  dry_run: true
  publish_enabled: false
```

In dry-run mode, approved drafts open X, fill the composer, save a screenshot, and mark the draft as `dry_run_complete`.

## Bot Mascot Images

Telegram status and action notifications can include a mascot image. The
default Docker image includes Raptor assets under:

```text
assets/bot-mascot/
  raptor-approved-waiting.png
  raptor-edit.png
  raptor-success.png
  raptor-failure.png
  raptor-rejected.png
  raptor-retry.png
  raptor-scouting.png
  raptor-suggest.png
  STYLE.md
```

Default config:

```yaml
bot_mascot:
  enabled: true
  success_image_path: assets/bot-mascot/raptor-success.png
  failure_image_path: assets/bot-mascot/raptor-failure.png
  approved_image_path: assets/bot-mascot/raptor-approved-waiting.png
  rejected_image_path: assets/bot-mascot/raptor-rejected.png
  edit_image_path: assets/bot-mascot/raptor-edit.png
  suggest_image_path: assets/bot-mascot/raptor-suggest.png
  retry_image_path: assets/bot-mascot/raptor-retry.png
  scout_image_path: assets/bot-mascot/raptor-scouting.png
```

To use your own mascot without changing code, put custom PNGs under
`config/bot-mascot/` and point the config at them:

```yaml
bot_mascot:
  enabled: true
  success_image_path: config/bot-mascot/my-success.png
  failure_image_path: config/bot-mascot/my-failure.png
  approved_image_path: config/bot-mascot/my-approved-waiting.png
  rejected_image_path: config/bot-mascot/my-rejected.png
  edit_image_path: config/bot-mascot/my-edit.png
  suggest_image_path: config/bot-mascot/my-suggest.png
  retry_image_path: config/bot-mascot/my-retry.png
  scout_image_path: config/bot-mascot/my-scout.png
```

Paths can be absolute inside the container or relative to `/app`. If an image is
missing or Telegram rejects the photo, Social Manager falls back to the text
notification so failures are still visible.

State meanings:

- `approved_image_path`: user approved a draft/retweet and the publisher is waiting to report status.
- `success_image_path`: the browser publish/retweet finished successfully.
- `failure_image_path`: the browser publish/retweet failed.
- `rejected_image_path`: user rejected a draft/retweet.
- `edit_image_path`: user is editing or saved local edits without model calls.
- `suggest_image_path`: user requested a model-backed suggestion.
- `retry_image_path`: failed publish/retweet was queued for retry.
- `scout_image_path`: retweet timeline scouting was queued.

## Duplicate Fail-Safe

Before opening X, the publisher reserves a SHA-256 fingerprint of the normalized draft text in SQLite.

Normalization lowercases the post, trims it, applies Unicode normalization, and collapses whitespace. If another draft already reserved the same normalized text, the new draft is marked failed and X is never opened.

This is intentionally conservative. If a browser publish attempt becomes uncertain, the reserved fingerprint remains in place so the same text is not posted twice automatically.

The daily proposal count is controlled by `config/schedule.yml`. Approved
drafts are not held by a separate daily publishing cap.

## Optional LLM Generation

The fallback generator works without external services. To use an OpenAI-compatible chat completions endpoint:

Current default provider:

```yaml
generation:
  provider: gemini
  model: gemini-3.1-flash-lite
```

Required current secret:

```text
.secrets/gemini_api_key
```

Secrets by provider:

```text
fallback -> no LLM secret required
gemini  -> .secrets/gemini_api_key
openai  -> .secrets/openai_api_key
xai     -> .secrets/xai_api_key
```

Optional base URL override secrets are supported but should only be created if
you intentionally need a proxy or custom endpoint:

```text
.secrets/gemini_base_url
.secrets/openai_base_url
.secrets/xai_base_url
```

To use an OpenAI-compatible chat completions endpoint:

```yaml
generation:
  provider: openai
  model: gpt-4.1-mini
```

Then set:

```text
.secrets/openai_api_key
```

You can also add:

```text
.secrets/openai_base_url
```

To use Gemini:

```yaml
generation:
  provider: gemini
  model: gemini-3.1-flash-lite
  temperature: 0.9
  reasoning_effort: medium
```

Then set:

```text
.secrets/gemini_api_key
```

By default, `provider: gemini` uses Google's OpenAI-compatible endpoint:

```text
https://generativelanguage.googleapis.com/v1beta/openai
```

You can override it with:

```text
.secrets/gemini_base_url
```

To use Grok through xAI:

```yaml
generation:
  provider: xai
  model: grok-4.3
  reasoning_effort: medium
  max_output_tokens: 200000
```

Then set:

```text
.secrets/xai_api_key
```

By default, `provider: xai` uses:

```text
https://api.x.ai/v1
```

You can override it with:

```text
.secrets/xai_base_url
```

`provider: xai` uses xAI's Responses API so Grok reasoning can be configured.
`reasoning_effort` can be `none`, `low`, `medium`, or `high`.
`max_output_tokens` is only the API ceiling; drafts are still blocked if they
exceed `publishing.max_characters`.

## Local Commands

Create a draft manually:

```sh
docker compose run --rm bot yarn draft "automation with human approval"
```

Run one publisher tick:

```sh
docker compose run --rm publisher yarn publish:once
```

Check config and required local files:

```sh
docker compose run --rm bot yarn doctor
```

## VPS Notes

- Keep `.secrets/` and `data/` backed up outside git.
- Put the VPS behind SSH; do not expose noVNC publicly.
- Prefer an SSH tunnel for noVNC:

```sh
ssh -L 6080:localhost:6080 user@vps
```

- Turn on `dry_run` temporarily when testing changes to the X browser flow.
