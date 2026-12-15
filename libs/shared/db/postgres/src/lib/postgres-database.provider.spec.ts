/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { LoggerService } from '@nestjs/common';

import {
  createPostgresPool,
  postgresConnectionOptions,
  postgresSslOptions,
} from './postgres-database.provider';
import { MockPostgresConfig } from './postgres.config';

describe('postgresSslOptions', () => {
  it('turns SSL off when ssl is false', () => {
    expect(
      postgresSslOptions({
        ssl: false,
        sslCa: 'pem',
        sslSkipHostnameCheck: true,
      })
    ).toBeUndefined();
  });

  it('verifies against the system CAs when no CA is configured', () => {
    expect(postgresSslOptions({ ssl: true, sslSkipHostnameCheck: false })).toBe(
      true
    );
  });

  it('verifies against the configured CA and keeps the hostname check', () => {
    expect(
      postgresSslOptions({
        ssl: true,
        sslCa: 'pem',
        sslSkipHostnameCheck: false,
      })
    ).toEqual({ ca: 'pem', checkServerIdentity: undefined });
  });

  it('skips the hostname check only when it is configured to', () => {
    expect(
      postgresSslOptions({
        ssl: true,
        sslCa: 'pem',
        sslSkipHostnameCheck: true,
      })
    ).toEqual({ ca: 'pem', checkServerIdentity: expect.any(Function) });
  });
});

describe('postgresConnectionOptions', () => {
  const DATE_OID = 1082;
  const INT8_OID = 20;

  function parserFor(oid: number) {
    const parser = postgresConnectionOptions(
      MockPostgresConfig
    ).types?.getTypeParser(oid, 'text');
    if (!parser) {
      throw new Error(`no parser for oid ${oid}`);
    }
    return parser;
  }

  it('returns date columns as the YYYY-MM-DD string Postgres sends', () => {
    expect(parserFor(DATE_OID)('2026-02-10')).toBe('2026-02-10');
  });

  it('returns int8 columns as numbers', () => {
    expect(parserFor(INT8_OID)('42')).toBe(42);
  });
});

describe('postgres timeouts', () => {
  it('has Postgres cancel a query at the configured timeout', () => {
    expect(
      postgresConnectionOptions(MockPostgresConfig).statement_timeout
    ).toBe(MockPostgresConfig.queryTimeoutMs);
  });

  it('stops waiting on the client a little after Postgres cancels the query', () => {
    expect(
      postgresConnectionOptions(MockPostgresConfig).query_timeout
    ).toBeGreaterThan(MockPostgresConfig.queryTimeoutMs);
  });
});

describe('createPostgresPool', () => {
  it('logs an idle connection error instead of crashing the process', async () => {
    const logger: jest.Mocked<Pick<LoggerService, 'error'>> = {
      error: jest.fn(),
    };
    const pool = createPostgresPool(MockPostgresConfig, logger);
    const error = new Error(
      'terminating connection due to administrator command'
    );

    pool.emit('error', error);

    expect(logger.error).toHaveBeenCalledWith(error);
    await pool.end();
  });
});
