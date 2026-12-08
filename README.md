# Entitlements

Usage metering and entitlements services for Mozilla.

This is an [Nx](https://nx.dev) monorepo using pnpm and NestJS.

## Apps

| App                   | Port | Purpose                                                                                              |
| --------------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| `api`                 | 3037 | Usage ingest and query, usage grants, window anchors, heartbeat, version, and Swagger.               |
| `metering-subscriber` | 3038 | Consumes usage events from Pub/Sub, dedupes and counts them in Redis, and writes them to ClickHouse. |
| `metering-sweep`      | 3039 | Rebuilds Redis usage counters if needed and dispatches threshold webhooks, every minute.             |
| `metering-metrics`    | 3040 | Sends usage gauges for every swept meter to StatsD and Prometheus, every 5 minutes.                  |

Each app also serves Prometheus metrics at `GET /metrics` on a separate port, 9464 by default (`PROMETHEUS_CONFIG__PORT`). Keep that port in-cluster. Locally, compose maps it to 9464–9467 for the apps in table order.

Shared code lives in `libs/`. The domain logic is in `libs/metering`.

## Prerequisites

- Node.js 26.13 or newer, matching `.nvmrc`
- pnpm 12, via corepack 0.36 or newer. Older corepack releases cannot run pnpm 12.
- Docker with Compose v2

```sh
npm install -g corepack@latest
corepack enable
```

## Local development

```sh
pnpm install
./dev.sh up
```

`./dev.sh up` builds the dev image and starts ClickHouse, Postgres, Redis, and the Firebase emulators for Firestore and Pub/Sub. It then runs the ClickHouse and Postgres migrations and starts all four apps with watch-mode rebuilds.

Run `./dev.sh` with no arguments to list every command. The common ones:

```sh
./dev.sh logs-apps   # follow app logs
./dev.sh infra       # infrastructure only, for integration tests
./dev.sh migrate     # rerun ClickHouse and Postgres migrations
./dev.sh down        # stop and remove containers
```

The Firebase emulator UI is at http://localhost:9299. Swagger UI is at http://localhost:3037/api-docs.

### Configuration

Apps read configuration only from environment variables. Docker Compose supplies them from two files: the committed `dev.env`, which holds local defaults using compose service hostnames, and the optional, gitignored `dev.local.env`. Values in `dev.local.env` win, so put overrides and secrets there. Restart the affected containers with `./dev.sh restart` after changing either file.

Strapi is not part of the compose stack. To exercise meter lookups, set these in `dev.local.env`:

```sh
STRAPI_CLIENT_CONFIG__GRAPHQL_API_URI=http://host.docker.internal:1337/graphql
STRAPI_CLIENT_CONFIG__API_KEY=YOUR_API_KEY_HERE
```

The `local-rp` client in `dev.env` authenticates metering requests locally with `Authorization: Bearer local-dev-secret`.

## Common tasks

```sh
pnpm nx run-many -t lint
pnpm nx run-many -t typecheck
pnpm nx test-unit metering
pnpm nx run-many -t test-integration       # needs ./dev.sh infra
pnpm jest -c libs/metering/jest.config.ts libs/metering/src/lib/usage.service.spec.ts
pnpm nx run shared-cms:codegen              # needs Strapi credentials
```

## Production image

`Dockerfile.production` builds every app into one image. It has no default command, so each deployment picks its entry point:

```sh
docker build -f Dockerfile.production \
  --build-arg APP_VERSION=v1.2.3 --build-arg GIT_SHA=$(git rev-parse HEAD) \
  -t entitlements .

docker run entitlements node dist/apps/api/main.js
docker run entitlements node dist/apps/metering-subscriber/main.js
docker run entitlements node dist/apps/metering-sweep/main.js
docker run entitlements node dist/apps/metering-metrics/main.js
docker run entitlements node libs/metering/migrations/clickhouse/migrate.mjs
docker run entitlements node libs/shared/db/postgres/migrations/migrate.mjs
```

## Commits and releases

Commits follow [Conventional Commits](https://www.conventionalcommits.org): `type(scope): lowercase imperative summary`, for example `fix(metering): log pub/sub publish failures`. PR titles use the same format, and CI checks them.

Every merge to `main` creates a release. [semantic-release](https://semantic-release.gitbook.io) picks the version from the commit types since the last tag, tags it, publishes GitHub release notes, and pushes the production image.

| Commit                                             | Release |
| -------------------------------------------------- | ------- |
| `feat`                                             | minor   |
| `!` after the type, or a `BREAKING CHANGE:` footer | major   |
| any other type                                     | patch   |

Mark a commit as breaking only when it changes an API that relying parties use in a way that is not backwards compatible, so they must change their code. Internal changes, and changes that need no action from relying parties, are not breaking. For example:

```
feat(metering)!: rename the usage response count field to total

BREAKING CHANGE: GET /v1/metering/usage/:subject/:slug returns total instead of count
```

Avoid breaking changes where possible, and maintain backwards compatibility. If there's an alernative to creating a breaking change, or to make the change backwards-compatible, consider it.

To patch an older release, cut an `N.N.x` branch from its latest tag and merge the fix there.
