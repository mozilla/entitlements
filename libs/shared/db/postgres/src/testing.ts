/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { sql } from 'kysely';

import { MockPostgresConfig, PostgresConfig } from './lib/postgres.config';
import { createPostgresDatabase } from './lib/postgres-database.provider';
import type { PostgresDatabase } from './lib/postgres-database.types';

export const INTEGRATION_POSTGRES_CONFIG: PostgresConfig = {
  ...MockPostgresConfig,
  host: process.env['POSTGRES_CONFIG__HOST'] ?? '127.0.0.1',
  port: Number(process.env['POSTGRES_CONFIG__PORT'] ?? 5433),
  database: process.env['POSTGRES_TEST_DATABASE'] ?? 'entitlements_test',
  user: process.env['POSTGRES_CONFIG__USER'] ?? 'entitlements',
  password:
    process.env['POSTGRES_CONFIG__PASSWORD'] ?? 'local_entitlements_dev',
};

export function integrationPostgresDatabase(): PostgresDatabase {
  return createPostgresDatabase(INTEGRATION_POSTGRES_CONFIG, new Logger());
}

export async function truncatePostgresTables(
  db: PostgresDatabase
): Promise<void> {
  await sql`TRUNCATE TABLE window_anchors`.execute(db);
}
