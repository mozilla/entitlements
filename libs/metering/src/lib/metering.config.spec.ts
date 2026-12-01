/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'reflect-metadata';

import { plainToClass } from 'class-transformer';
import { validateSync } from 'class-validator';

import { MeteringConfig } from './metering.config';
import {
  MAX_DEDUPE_TTL_SECONDS,
  MIN_DEDUPE_TTL_SECONDS,
} from './metering.constants';

function validateConfig(raw: Record<string, unknown>) {
  const config = plainToClass(MeteringConfig, raw, {
    exposeDefaultValues: true,
  });
  const errors = validateSync(config, {
    forbidUnknownValues: true,
    whitelist: true,
  });
  return { config, errors };
}

describe('MeteringConfig', () => {
  const validClickHouse = {
    url: 'https://clickhouse.example.com:8443',
    database: 'metering',
    username: 'metering_rw',
    password: 'super-secret',
    requestTimeoutMs: '10000',
    maxExecutionTimeSeconds: '10',
    maxThreads: '2',
    maxMemoryUsageBytes: '268435456',
    maxBytesBeforeExternalGroupBy: '134217728',
    maxReadsPerSecond: '50',
    maxWritesPerSecond: '50',
  };

  const validPubSub = {
    projectId: 'entitlements-dev',
    topicName: 'metering-events',
    subscriptionName: 'metering-events-clickhouse',
    publishBatchSize: '100',
    publishBatchIntervalMs: '50',
    consumerBatchSize: '1000',
    consumerFlushIntervalMs: '5000',
    maxOutstandingMessages: '5000',
  };

  const validSweep = {
    lookbackMs: '90000',
    cooldownMs: '3600000',
    dispatchConcurrency: '20',
  };

  const validRedis = {
    host: 'redis.example.com',
    port: '6379',
    tls: 'false',
    keyPrefix: 'metering:',
    claimTtlSeconds: '60',
    dedupeTtlSeconds: '90000',
    connectTimeoutMs: '5000',
    commandTimeoutMs: '2000',
  };

  const base = {
    clients: '{}',
    usageGrants: { firestoreCollectionName: 'metering-usage-grants' },
    firestore: { projectId: 'entitlements-dev', databaseId: 'entitlements' },
    clickhouse: validClickHouse,
    pubsub: validPubSub,
    redis: validRedis,
    sweep: validSweep,
    usageCounters: {},
  };

  it('validates a fully-populated env-shaped config with no errors', () => {
    const { errors } = validateConfig(base);
    expect(errors).toHaveLength(0);
  });

  it('applies the usage counter defaults when no setting is given', () => {
    const { config } = validateConfig(base);
    expect(config.usageCounters).toEqual({
      refillTimeoutSeconds: 900,
      ingestPauseSettleMs: 20_000,
      ingestPauseTtlSeconds: 300,
      repairMarginMs: 300_000,
      refillBatchSize: 5_000,
      refillRowsPerUnit: 5_000_000,
      refillMaxUnitsPerMeter: 64,
      refillConcurrencyWhileQueriesUseClickHouse: 4,
      refillWorkers: 4,
      refillConcurrencyWhileQueriesUseRedis: 2,
      refillUnitMaxTries: 3,
      refillRetryBackoffMs: 1_000,
      refillMaxDurationSeconds: 10_800,
      refillProgressTtlSeconds: 21_600,
    });
  });

  it('caches usage grants for an hour by default', () => {
    const { config } = validateConfig(base);
    expect(config.usageGrants.cacheTtlSeconds).toBe(3600);
  });

  it('rejects a config missing a nested section', () => {
    const { errors } = validateConfig({ ...base, pubsub: undefined });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('parses a JSON-string clients map into an object', () => {
    const { config, errors } = validateConfig({
      ...base,
      clients: '{"vpn":"super-secret"}',
    });
    expect(errors).toHaveLength(0);
    expect(config.clients).toEqual({ vpn: 'super-secret' });
  });

  it('coerces env-string numbers and booleans into real types', () => {
    const { config, errors } = validateConfig(base);
    expect(errors).toHaveLength(0);
    expect(config.clickhouse.maxMemoryUsageBytes).toBe(268_435_456);
    expect(config.redis.dedupeTtlSeconds).toBe(90_000);
    expect(config.redis.tls).toBe(false);
  });

  it('rejects a boolean env string that is neither "true" nor "false"', () => {
    const { errors } = validateConfig({
      ...base,
      redis: { ...validRedis, tls: '1' },
    });
    expect(errors.map((error) => error.property)).toEqual(['redis']);
  });

  it('allows a clickhouse config with no password', () => {
    const { config, errors } = validateConfig({
      ...base,
      clickhouse: { ...validClickHouse, password: undefined },
    });
    expect(errors).toHaveLength(0);
    expect(config.clickhouse.password).toBeUndefined();
  });

  it('rejects a dedupe TTL shorter than the acceptance window plus skew', () => {
    const { errors } = validateConfig({
      ...base,
      redis: {
        ...validRedis,
        dedupeTtlSeconds: String(MIN_DEDUPE_TTL_SECONDS - 1),
      },
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a dedupe TTL longer than events_by_ingest keeps events', () => {
    const { errors } = validateConfig({
      ...base,
      redis: {
        ...validRedis,
        dedupeTtlSeconds: String(MAX_DEDUPE_TTL_SECONDS + 1),
      },
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a dedupe TTL exactly at the acceptance window plus skew', () => {
    const { errors } = validateConfig({
      ...base,
      redis: {
        ...validRedis,
        dedupeTtlSeconds: String(MIN_DEDUPE_TTL_SECONDS),
      },
    });
    expect(errors).toHaveLength(0);
  });
});
