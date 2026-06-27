# AGENTS.md

Guidance for future agents working in this repository.

## Purpose

This repo is a restricted social publishing manager. It drafts social posts, routes them through a messaging approval flow, and publishes approved items through browser automation instead of a platform API.

The system is intentionally conservative:

- Nothing should publish without explicit approval.
- Browser publishing failures should be treated as uncertain outcomes.
- Local data, browser sessions, screenshots, and secrets must stay out of git.
- Do not include real account details, chat IDs, API keys, live post content, or private operational data in docs, commits, logs, or examples.

## Stack

- TypeScript, ESM modules.
- Yarn 1.x as the package manager.
- Docker Compose for normal service execution.
- Playwright with a persistent Chromium profile for browser-based publishing.
- SQLite via `better-sqlite3` for drafts, approvals, events, and publish state.
- YAML config files under `config/`.

The Docker runtime uses Node 22. Local Node versions newer than the Docker runtime may not compile native dependencies, so prefer Docker for validation when dependency installation fails locally.

## Important Paths

- `src/apps/`
  - `bot.ts`: messaging bot commands and approval actions.
  - `publisher.ts`: browser automation for posts, replies, retweets, and quote retweets.
  - `scheduleTick.ts`: scheduled draft creation.
  - `createDraft.ts`: manual draft creation.
  - `doctor.ts`: configuration and environment checks.
  - `login.ts`: manual browser login helper.
- `src/lib/`
  - `config.ts`: schemas and config loading.
  - `db.ts`: SQLite schema, state transitions, events, and screenshot paths.
  - `generator.ts`: draft generation providers and fallback generation.
  - `review.ts`: local content constraints.
  - `telegram.ts`: messaging and approval notifications.
  - `paths.ts`: root, data, config, and secrets path helpers.
  - `secrets.ts`: secret loading from environment or local secret files.
- `config/`
  - `constraints.yml`: publishing, generation, retweet, and review constraints.
  - `schedule.yml`: scheduler configuration.
  - `personality.md`: model style guidance.
- `data/`
  - Local browser profile, SQLite database, screenshots, and logs.
  - Treat as private runtime state. Do not commit it.
- `.secrets/`
  - Local secret files.
  - Treat as private runtime state. Do not commit it.

## Commands

Prefer Docker for end-to-end checks:

```sh
docker compose build publisher
docker compose run --rm publisher yarn typecheck
docker compose run --rm bot yarn doctor
```

Local checks, when dependencies are installed and compatible:

```sh
yarn typecheck
```

Manual publisher tick:

```sh
docker compose run --rm publisher yarn publish:once
```

Only run a live publish command when the user explicitly asks for it. For browser-flow testing, prefer dry-run mode or type/build validation.

## Operational Safety

- Never print secret values.
- Never add real account names, handles, chat IDs, message IDs, draft IDs, post text, screenshots, or API responses to durable docs.
- Keep examples generic.
- Do not commit or inspect more private runtime data than needed for the task.
- If a publish attempt fails after the button may have been clicked, keep the outcome explicit and avoid automatic duplicate posting.
- Respect the duplicate fingerprint guard in `src/lib/db.ts`.
- Keep `.secrets/`, `data/`, `node_modules/`, build output, and logs untracked.

## Browser Automation Notes

- X and similar web UIs can expose multiple matching buttons at once, including buttons hidden behind modals or overlays.
- Prefer locators scoped to the active dialog or element that actually receives pointer events.
- Avoid blind `force: true` clicks for publish actions.
- Save or inspect pre-publish screenshots when diagnosing browser failures.
- If a selector becomes unreliable, add diagnostic detail to the error rather than silently publishing through a fallback.

## Development Guidelines

- Keep changes narrowly scoped.
- Use the existing TypeScript patterns and helper modules before adding new abstractions.
- Put persistent state changes through `src/lib/db.ts`.
- Put config shape changes through `src/lib/config.ts`.
- Keep content-safety and publishability checks in `src/lib/review.ts`.
- Keep generated or runtime artifacts out of source control.
- Update this file when repo workflow rules change, but keep it generic and non-sensitive.
