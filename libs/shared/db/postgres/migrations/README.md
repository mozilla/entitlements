# Postgres migrations

Numbered SQL files for the entitlements database, applied in order by `migrate.mjs`:

- Don't edit a file once it has merged to main. To undo a change, add a new file that reverses it. The runner warns, in its logs and in Sentry, when an applied file has changed.
- Each file runs in its own transaction and is recorded as applied in that same transaction, so a failed file leaves no partial changes and the next run tries it again.
- Don't put `BEGIN` or `COMMIT` in a file.
- Bump `target-patch.json` in the same PR as the new file.

## Naming

Name each file `NNN_description.sql`, for example `002_add_window_anchors_source.sql`:

- `NNN` is the next number after the highest file, padded to three digits. `migrate.mjs` skips files that don't start with three digits and an underscore, and it compares this number to the level in `target-patch.json`.
- `description` is lowercase snake_case and starts with a verb, such as `create`, `add`, `drop` or `alter`, followed by the table or column it changes.
- Don't rename a file once it has merged to main. The runner records each applied file by its file name, so a renamed file runs again.
- If two open PRs take the same number, renumber the one that merges second before it merges.

## Running

```sh
nx run shared-db-postgres:migrate-postgres
```

`migrate.mjs` applies every file up to the level in `target-patch.json` that isn't already recorded in the `schema_migrations` table. It holds a Postgres advisory lock while it runs, so a second deploy job waits and then applies nothing twice.

If the database has migrations that are not in this image or are above the level, for example after a rollback to an older image, the runner warns in its logs and in Sentry, and exits cleanly. Failures are also reported to Sentry when `SENTRY_CONFIG__DSN` is set.

Connection settings come from `POSTGRES_CONFIG__HOST`, `__PORT`, `__DATABASE`, `__USER`, `__PASSWORD`, `__SSL`, `__SSL_CA` and `__SSL_SKIP_HOSTNAME_CHECK`. Set `__SSL_CA` to the server CA certificate in PEM format to verify it, for example the Cloud SQL instance's CA. The hostname check stays on unless `__SSL_SKIP_HOSTNAME_CHECK` is `true`. Only turn it off for a Cloud SQL instance with a per-instance CA, whose certificate names the instance and not its address. With a shared or customer-managed CA, keep it on, otherwise any certificate from that CA is accepted. Without them it defaults to the local container from `./dev.sh infra` on port 5433, which the integration tests also use.

Locally, `./dev.sh up` runs migrations through the `postgres-migrate` compose service, and `./dev.sh migrate` reruns them. The production image includes this directory, so a deploy job can run `node libs/shared/db/postgres/migrations/migrate.mjs` with the service's config and secrets.

## Statements that can't run in a transaction

`CREATE INDEX CONCURRENTLY` and a few other statements fail inside a transaction. Put such a statement alone in its own file, with this as the first line:

```sql
-- migrate:no-transaction
```

The runner then records the file as started, runs it outside a transaction, and records it as finished. If it fails, the row stays unfinished with the error in `logs`, and later runs stop until someone fixes it by hand:

1. Undo what the statement left behind. A failed `CREATE INDEX CONCURRENTLY` leaves an invalid index, so drop it with `DROP INDEX CONCURRENTLY`.
2. Delete the file's row from `schema_migrations` so the next run applies it again. If you applied the statement by hand, set its `finished_at` to `now()` instead.

## Schema constraints

- `window_anchors` is keyed by client, meter, and subject. Reads look an anchor up by that primary key, one subject at a time or with `subject IN (...)`, so keep the key in that order.
- `anchor_date` is a `date`. The client returns `date` columns as `YYYY-MM-DD` strings, not `Date` objects, so they don't depend on the process time zone.
