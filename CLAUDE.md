# CLAUDE.md

## Rules

- **Secrets:** never read/print/summarize/transmit secret files/values; use placeholders (`YOUR_API_KEY_HERE`). The committed root `dev.env` is an exception since it holds local-only defaults; real values belong in `dev.local.env` (gitignored, do not read).
- **Pipelines & contracts:** flag breaking API changes, including the metering HTTP API, and the webhook payload and signature. Make sure to call out changes that may affect our cached data in Redis, our stored data in ClickHouse or Postgres (requiring migration), or in our pub/sub queue and plan accordingly.
- **Published migrations:** **NEVER edit** database migrations once they've been merged to main, since they're now locked into a release. Add a new forward migration and bump `target-patch.json`. See that directory's README for the schema constraints.
- **Validation:** you must always validate your changes in localdev prior to calling tasks complete. This involves exercising the changes you made with something such as curl or a playwright browser.
- **Typecasts:** If you're typecasting, you're doing something wrong. Unless there's a _very_ good reason do _not_ typecast or use `any`. You _must_ confirm with the user in _all cases_ before you typecast _anything_. This requirement can be considered as strict as asking for sudo permissions. No exceptions.

## Important for This Repo

- **Performance:** performance is incredibly important in this repo, since this service must serve 10k+ RPS. When planning, reviewing, or writing code, keep performance impact in mind. When doing work that may impact performance, call it out and suggest benchmarking. Remember that performance in localdev will likely be better than on production servers, since production CPUs are slower than localdev.
- **Metering Durability:** We provide a durable ingestion pipeline that should be reliable and robust. It's important for ingest to continue working even if Redis, ClickHouse or Postgres are down. Consider failure modes, and recovery. This system gates critical downstream services, and downtime must be avoided.
- **Counting:** If there's ever a potential for error (for instance during failure scenarios), we always aim to under-count rather than over-count. Inaccuracy should be avoided where possible, however.

## Repository Layout

Nx monorepo, pnpm, NestJS. Every app is built with webpack into `dist/apps/<app>` and shipped in one production image.

- **Apps (`apps/*`):**
  - `api`: HTTP API on port 3037. Usage ingest and query, usage grants, window anchors, heartbeat and version endpoints, Swagger.
  - `metering-subscriber`: Pub/Sub consumer on port 3038 that dedupes events in Redis and writes them to ClickHouse. Only serves heartbeat endpoints over HTTP.
  - `metering-sweep`: long-running process on port 3039 that runs the threshold sweep (dispatching webhooks) on a cron schedule, on one instance at a time via a Redis lock. Only serves heartbeat endpoints over HTTP.
  - `metering-metrics`: long-running process on port 3040 that sends usage gauges for each swept meter to StatsD and Prometheus on a cron schedule, on one instance at a time via a Redis lock. Only serves heartbeat endpoints over HTTP.
  - Every app also serves Prometheus `GET /metrics` on its own in-cluster port (`PROMETHEUS_CONFIG__PORT`, default 9464), outside the Nest HTTP app. Never expose it through an ingress.

- **Libraries (`libs/*`):**
  - `libs/metering`: all metering domain logic, controllers, ClickHouse client, and ClickHouse migrations.
  - `libs/shared/cms`: Strapi GraphQL client with memory and Firestore caching, and the meter configuration query.
  - `libs/shared/db/postgres`: Kysely Postgres client, its config, the table types, and the Postgres migrations.
  - `libs/shared/config`: `class-transformer` helpers shared by config classes, such as `stringToBoolean`.
  - `libs/shared/*`: StatsD, Prometheus, Firestore, type-cacheable adapters, the Redis lock store, base errors, Sentry setup, and NestJS API helpers.

- **Conventions:**
  - **Imports:** use `@entitlements/<path>` aliases from `tsconfig.base.json` (e.g., `@entitlements/shared/error`); avoid deep relative imports across library boundaries.
  - **Layering:** controller → service → manager → repository/client. Business logic lives in services and managers; controllers stay thin. Same-layer imports should be avoided. While it is somewhat discouraged, services can depend on other services in special cases. Managers must never depend on other managers, and clients must never depend on other clients.
  - **Tests:** co-located `*.spec.ts`. Integration tests are `*.in.spec.ts` and need local infrastructure.
  - **Config:** `nest-typed-config` classes validated with `class-validator`, loaded from env vars with `__` as the nesting separator (e.g., `METERING_CONFIG__CLICKHOUSE__URL`). Apps never read env files; Docker Compose injects `dev.env` and `dev.local.env`. Don't add root `.env` files: Nx loads them into every task. Each app declares its own `RootConfig` in `apps/<app>/src/config`.

### Preferred targets & anti-duplication

- **Prefer `libs/*` over app-local code** for reusable logic. Apps should only wire modules, config, and entry points.
- **Avoid partial refactors:** when moving logic, complete the path (call sites, tests, docs).
- **Reduce duplication:** before adding code, search the repo for existing helpers/types; reuse or consolidate.

## How to Run

_Note:_ For authoritative targets, check each project's **`project.json`**.

- **Install:** `pnpm install`
- **Everything (Docker):** `./dev.sh up`. Builds the dev image, starts ClickHouse, Postgres, Redis, and the Firebase emulators (Firestore and Pub/Sub), runs ClickHouse and Postgres migrations, then starts all four apps with watch-mode rebuilds.
- **Infrastructure only (for integration tests):** `./dev.sh infra`
- **Logs / status:** `./dev.sh logs-apps`, `./dev.sh logs-infra`, `./dev.sh ps`. Run `./dev.sh` with no arguments for every command.
- **Strapi:** not part of the compose stack. Point `STRAPI_CLIENT_CONFIG__GRAPHQL_API_URI` and `STRAPI_CLIENT_CONFIG__API_KEY` at a Strapi instance in `dev.local.env`.
- **Nx:** `nx build <app>`, `nx lint <project>`, `nx typecheck <project>`, `nx test-unit <project>`, `nx run-many -t test-integration`, `nx serve <app>`
- **Single test file:** `pnpm jest -c <project>/jest.config.ts <path/to/file.spec.ts>`
- **ClickHouse migrations:** `./dev.sh migrate`, or `nx run metering:migrate-clickhouse` against the env-configured server.
- **Postgres migrations:** `./dev.sh migrate`, or `nx run shared-db-postgres:migrate-postgres` against the env-configured server.
- **Production image:** `docker build -f Dockerfile.production .`. The image has no default command; deployments run `node dist/apps/<app>/main.js`.

## Commits & Pull Requests

Keep commits and PRs short and to the point. No superfluous detail.

**Commits:** subject is `type(scope): lowercase imperative summary`, ≤72 chars. A small change gets only the subject. A larger change adds one bullet each under `Because:` and `This commit:`, plus `Closes ENT-N` when there is a ticket.

```
feat(metering): add usage grants

Because:

- We want to raise a subject's limit without changing the meter

This commit:

- Adds endpoints to create, list, and delete usage grants

Closes ENT-37
```

```
fix(deps): add @opentelemetry/semantic-conventions as a runtime dep
```

**Pull requests:** the title follows the commit subject format. The body follows `.github/PULL_REQUEST_TEMPLATE.md`, with one or two bullets per section.

**Releases:** we use semantic release - every merge to `main` tags a release from the commit types. `feat` bumps minor, `!` or `BREAKING CHANGE` bumps major, and every other type bumps patch. Patch an older release from an `N.N.x` branch cut from its latest tag. The only thing that qualifies for a breaking change are things that change RP-facing APIs in a breaking manner that is not backwards compatible. Things that do not require action on a relying party's part should not be considered for a major release version. Avoid breaking changes where possible, and maintain backwards compatibility. If there's an alernative to creating a breaking change, or to make the change backwards-compatible, consider it.

## Testing Guidelines

> Detailed test rules auto-load from `.claude/rules/testing/base.md` for any `*.spec.ts`.

**Shift-left is a golden goal.** Prefer testing business logic at the lowest layer that exercises it. This repo has two layers, cheapest to costliest: unit (`nx test-unit`) and integration (`nx test-integration`, against real ClickHouse, Postgres and Redis). Controllers should be thin shells; their tests cover wiring (auth, request/response shape, error mapping), not business branches. When a controller has more than ~3 tests differing only in input shape, that's the signal to extract the rule into a pure function and unit-test it directly. Shifting left is not required for every change — but always strive for it, and flag the opportunities to improve.

## Conciseness & Writing Style

**Be concise.** Applies to commit messages, PR bodies, Jira tickets, and code comments.

- **Cut items before compressing sentences.** Shorten by dropping a point or folding two together; tightening a point worth keeping is fine, but don't squeeze every point into a semicolon-spliced fragment. What survives should read like a person wrote it.
- **One claim per bullet.** In commit messages, PR bodies and tickets, state what changed. Give the reason only when it isn't inferable and lives nowhere else.
- **Comments state what is true, not what changed.** They're read cold, with no diff — so "used to", "no longer" and "we decided in review" belong in the commit's `Because:` section instead. Detailed rules auto-load from `.claude/rules/code-comments.md` when you touch JavaScript/TypeScript.
- **Meta-commentary must save the reader work.** Out-of-scope notes and rejected alternatives earn their place when a reviewer would otherwise ask; narrating the diff's boundaries doesn't.
- **Ticket refs in code only where the history is the answer.** Put the why in the comment. An `ENT-123` pointer fits when the code reads as complex or non-standard and the explanation outgrows a comment — a workaround, an external constraint. Not in test names. Leave existing refs alone.
- **Paths earn their place.** Name a file when it saves the reader a search. Skip it when the diff or a reference section already points there.
- **Focused tickets.** Avoid superfluous detail. Focus on what the problem is. If there is a known solution that has been decided, that can be included at the end. List acceptance criteria, and expected behavior.
