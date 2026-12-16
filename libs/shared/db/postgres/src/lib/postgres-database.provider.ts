/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  Provider,
} from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

import { PostgresConfig } from './postgres.config';
import type {
  PostgresDatabaseSchema,
  PostgresDatabase,
} from './postgres-database.types';

const INT8_OID = 20;
const DATE_OID = 1082;
const QUERY_TIMEOUT_BACKSTOP_MS = 1_000;

const typeParsers = {
  getTypeParser: (oid: number, format?: 'text' | 'binary') => {
    if (oid === INT8_OID) {
      return (value: string) => Number(value);
    }
    if (oid === DATE_OID) {
      return (value: string) => value;
    }
    return pg.types.getTypeParser(oid, format);
  },
};

export function postgresSslOptions(
  config: Pick<PostgresConfig, 'ssl' | 'sslCa' | 'sslSkipHostnameCheck'>
): pg.ClientConfig['ssl'] {
  if (!config.ssl) {
    return undefined;
  }
  if (config.sslCa === undefined && !config.sslSkipHostnameCheck) {
    return true;
  }
  return {
    ca: config.sslCa,
    checkServerIdentity: config.sslSkipHostnameCheck
      ? () => undefined
      : undefined,
  };
}

export function postgresConnectionOptions(
  config: PostgresConfig
): pg.ClientConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: postgresSslOptions(config),
    connectionTimeoutMillis: config.connectionTimeoutMs,
    statement_timeout: config.queryTimeoutMs,
    query_timeout: config.queryTimeoutMs + QUERY_TIMEOUT_BACKSTOP_MS,
    types: typeParsers,
  };
}

export function createPostgresPool(
  config: PostgresConfig,
  logger: Pick<LoggerService, 'error'>
): pg.Pool {
  const pool = new pg.Pool({
    ...postgresConnectionOptions(config),
    max: config.maxConnections,
    idleTimeoutMillis: config.idleTimeoutMs,
  });
  pool.on('error', (err) => {
    logger.error(err);
  });
  return pool;
}

export function createPostgresDatabase(
  config: PostgresConfig,
  logger: Pick<LoggerService, 'error'>
): PostgresDatabase {
  return new Kysely<PostgresDatabaseSchema>({
    dialect: new PostgresDialect({ pool: createPostgresPool(config, logger) }),
  });
}

export const PostgresDatabaseClient = Symbol('POSTGRES_DATABASE');

export const PostgresDatabaseClientProvider: Provider<PostgresDatabase> = {
  provide: PostgresDatabaseClient,
  useFactory: createPostgresDatabase,
  inject: [PostgresConfig, Logger],
};

@Injectable()
export class PostgresDatabaseCloser implements OnApplicationShutdown {
  constructor(
    @Inject(PostgresDatabaseClient)
    private readonly db: PostgresDatabase
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.destroy();
  }
}

export const POSTGRES_DATABASE_PROVIDERS: Provider[] = [
  PostgresDatabaseClientProvider,
  PostgresDatabaseCloser,
];
