/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as Sentry from '@sentry/node';
import pg from 'pg';

const env = (name, fallback) => {
  const value = process.env[`POSTGRES_CONFIG__${name}`];
  return value === undefined || value === '' ? fallback : value;
};

const migrationsDir = path.dirname(fileURLToPath(import.meta.url));

const MIGRATION_LOCK_KEY = 'entitlements_schema_migrations';
const NO_TRANSACTION_DIRECTIVE = /^--\s*migrate:no-transaction\s*$/;

function initSentry() {
  const dsn = process.env.SENTRY_CONFIG__DSN;
  if (!dsn) {
    return false;
  }
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_CONFIG__ENV,
    serverName: process.env.SENTRY_CONFIG__SERVER_NAME,
    defaultIntegrations: false,
  });
  return true;
}

function patchNumber(filename) {
  return Number(filename.split('_')[0]);
}

function assertUniqueNumbers(files) {
  const seen = new Map();
  for (const file of files) {
    const number = patchNumber(file);
    if (seen.has(number)) {
      throw new Error(
        `Migrations ${seen.get(number)} and ${file} have the same number`
      );
    }
    seen.set(number, file);
  }
}

async function migrationFiles(level) {
  const files = (await fs.readdir(migrationsDir))
    .filter((name) => /^\d{3}_.*\.sql$/.test(name))
    .sort();
  assertUniqueNumbers(files);
  for (const file of files.filter((name) => patchNumber(name) > level)) {
    console.log(`Skipping ${file}: above target level ${level}`);
  }
  return files.filter((name) => patchNumber(name) <= level);
}

async function readMigration(file) {
  const statements = await fs.readFile(path.join(migrationsDir, file), 'utf8');
  return {
    file,
    statements,
    checksum: createHash('sha256').update(statements).digest('hex'),
    transactional: !NO_TRANSACTION_DIRECTIVE.test(statements.split('\n', 1)[0]),
  };
}

function sslOptions() {
  if (env('SSL', 'false') !== 'true') {
    return undefined;
  }
  const ca = env('SSL_CA', undefined);
  const skipHostnameCheck = env('SSL_SKIP_HOSTNAME_CHECK', 'false') === 'true';
  if (ca === undefined && !skipHostnameCheck) {
    return true;
  }
  return {
    ca,
    checkServerIdentity: skipHostnameCheck ? () => undefined : undefined,
  };
}

function connection(database) {
  return {
    host: env('HOST', '127.0.0.1'),
    port: Number(env('PORT', '5433')),
    database,
    user: env('USER', 'entitlements'),
    password: env('PASSWORD', 'local_entitlements_dev'),
    ssl: sslOptions(),
  };
}

async function createDatabaseIfMissing(database) {
  const client = new pg.Client(connection('postgres'));
  await client.connect();
  try {
    const existing = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database]
    );
    if (existing.rowCount === 0) {
      await client.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`);
      console.log(`Created database ${database}`);
    }
  } finally {
    await client.end();
  }
}

async function ensureMigrationsTable(client) {
  await client.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations
     (
         name        text PRIMARY KEY,
         checksum    text        NOT NULL,
         started_at  timestamptz NOT NULL DEFAULT now(),
         finished_at timestamptz,
         logs        text
     )`
  );
}

async function appliedMigrations(client) {
  const { rows } = await client.query(
    'SELECT name, checksum, finished_at FROM schema_migrations ORDER BY name'
  );
  return new Map(rows.map((row) => [row.name, row]));
}

function warn(message) {
  console.warn(message);
  Sentry.captureMessage(message, 'warning');
}

async function applyInTransaction(client, migration) {
  await client.query('BEGIN');
  try {
    await client.query(migration.statements);
    await client.query(
      `INSERT INTO schema_migrations (name, checksum, finished_at)
       VALUES ($1, $2, now())`,
      [migration.file, migration.checksum]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function applyWithoutTransaction(client, migration) {
  await client.query(
    'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
    [migration.file, migration.checksum]
  );
  try {
    await client.query(migration.statements);
  } catch (err) {
    await client.query(
      'UPDATE schema_migrations SET logs = $2 WHERE name = $1',
      [migration.file, String(err)]
    );
    throw err;
  }
  await client.query(
    'UPDATE schema_migrations SET finished_at = now() WHERE name = $1',
    [migration.file]
  );
}

async function applyPending(client, files) {
  const applied = await appliedMigrations(client);

  const unfinished = [...applied.values()].filter((row) => !row.finished_at);
  if (unfinished.length > 0) {
    throw new Error(
      `Migration ${unfinished[0].name} did not finish. Fix it by hand as described in libs/shared/db/postgres/migrations/README.md, then run again`
    );
  }

  const unknown = [...applied.keys()].filter((name) => !files.includes(name));
  if (unknown.length > 0) {
    warn(
      `Database has migrations that this image does not apply: ${unknown.join(', ')}`
    );
  }

  let count = 0;
  for (const file of files) {
    const migration = await readMigration(file);
    const existing = applied.get(file);
    if (existing) {
      if (existing.checksum !== migration.checksum) {
        warn(`Migration ${file} changed after it was applied`);
      }
      continue;
    }
    console.log(`Applying ${file}`);
    if (migration.transactional) {
      await applyInTransaction(client, migration);
    } else {
      await applyWithoutTransaction(client, migration);
    }
    count += 1;
  }
  return count;
}

async function migrate() {
  const database = env('DATABASE', 'entitlements');
  const { level } = JSON.parse(
    await fs.readFile(path.join(migrationsDir, 'target-patch.json'), 'utf8')
  );
  const files = await migrationFiles(level);
  if (process.env.POSTGRES_MIGRATE_CREATE_DATABASE === 'true') {
    await createDatabaseIfMissing(database);
  }
  const client = new pg.Client(connection(database));
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [
      MIGRATION_LOCK_KEY,
    ]);
    await ensureMigrationsTable(client);
    const count = await applyPending(client, files);
    console.log(`Patched ${database} to level ${level}: ${count} applied`);
  } finally {
    await client.end();
  }
}

const sentryEnabled = initSentry();

try {
  await migrate();
} catch (err) {
  console.error(err);
  Sentry.captureException(err);
  process.exitCode = 1;
} finally {
  if (sentryEnabled) {
    await Sentry.flush(2000);
  }
}
