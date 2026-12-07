/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'reflect-metadata';

import { Logger } from '@nestjs/common';
import { type MetricValueWithName, Registry } from '@prometheus-io/client';
import { RateLimiterMemory } from 'rate-limiter-flexible';

import { StatsD } from '@entitlements/shared/metrics/statsd';

import { ClickHouseClient } from './lib/clickhouse.client';
import { ClickHouseConfig } from './lib/clickhouse.config';
import {
  EVENTS_TABLE,
  NOTIFICATIONS_TABLE,
  SESSIONS_TABLE,
  WATERMARKS_TABLE,
} from './lib/metering.constants';
import { ClickHouseMetrics } from './lib/clickhouse.metrics';
import type {
  ClickHouseRateLimiters,
  MeteringRedisPipeline,
} from './lib/metering.types';

export interface RecordedRedisCommand {
  command: string;
  args: unknown[];
}

export function recordingRedisPipeline(
  replies: Array<[Error | null, unknown]>,
  commands: RecordedRedisCommand[]
): MeteringRedisPipeline {
  const record =
    (command: string) =>
    (...args: unknown[]) => {
      commands.push({ command, args });
    };
  return {
    set: record('set'),
    get: record('get'),
    del: record('del'),
    hset: record('hset'),
    hmget: record('hmget'),
    hincrby: record('hincrby'),
    expireat: record('expireat'),
    pfadd: record('pfadd'),
    pfcount: record('pfcount'),
    eval: record('eval'),
    exec: () => Promise.resolve(replies),
  };
}

export function rejectingRedisPipeline(err: Error): MeteringRedisPipeline {
  const ignore = () => undefined;
  return {
    set: ignore,
    get: ignore,
    del: ignore,
    hset: ignore,
    hmget: ignore,
    hincrby: ignore,
    expireat: ignore,
    pfadd: ignore,
    pfcount: ignore,
    eval: ignore,
    exec: () => Promise.reject(err),
  };
}

export const INTEGRATION_CLICKHOUSE_CONFIG: ClickHouseConfig = {
  url:
    process.env['METERING_CONFIG__CLICKHOUSE__URL'] ?? 'http://127.0.0.1:8124',
  database: process.env['METERING_CONFIG__CLICKHOUSE__DATABASE'] ?? 'metering',
  username:
    process.env['METERING_CONFIG__CLICKHOUSE__USERNAME'] ?? 'metering_rw',
  password:
    process.env['METERING_CONFIG__CLICKHOUSE__PASSWORD'] ??
    'local_metering_dev',
  requestTimeoutMs: 30_000,
  maxExecutionTimeSeconds: 25,
  maxThreads: 2,
  maxMemoryUsageBytes: 268_435_456,
  maxBytesBeforeExternalGroupBy: 134_217_728,
  maxReadsPerSecond: 50,
  maxWritesPerSecond: 50,
  maxUsageFallbackReadsPerSecond: 50,
};

export { DAY_MS, HOUR_MS } from './lib/metering.constants';

export function integrationClickHouseRateLimiters(): ClickHouseRateLimiters {
  return {
    read: new RateLimiterMemory({ points: 1_000_000, duration: 1 }),
    write: new RateLimiterMemory({ points: 1_000_000, duration: 1 }),
    usageFallback: new RateLimiterMemory({ points: 1_000_000, duration: 1 }),
  };
}

export function testMetrics<T>(Metrics: new (registry: Registry) => T): {
  registry: Registry;
  metrics: T;
} {
  const registry = new Registry();
  return { registry, metrics: new Metrics(registry) };
}

/** The recorded samples of one metric, without histogram buckets. */
export async function metricValues(
  registry: Registry,
  name: string
): Promise<MetricValueWithName<string>[]> {
  const metric = await registry.getSingleMetric(name)?.get();
  if (!metric) {
    throw new Error(`metric ${name} is not registered`);
  }
  return (metric.values as MetricValueWithName<string>[]).filter(
    ({ metricName }) => !metricName?.endsWith('_bucket')
  );
}

export function integrationClickHouseClient(): ClickHouseClient {
  return new ClickHouseClient(
    INTEGRATION_CLICKHOUSE_CONFIG,
    new StatsD({ mock: true }),
    new ClickHouseMetrics(new Registry()),
    integrationClickHouseRateLimiters(),
    new Logger()
  );
}

export async function truncateMeteringTables(
  client: ClickHouseClient
): Promise<void> {
  for (const table of [
    EVENTS_TABLE,
    NOTIFICATIONS_TABLE,
    SESSIONS_TABLE,
    WATERMARKS_TABLE,
  ]) {
    await client.command(`TRUNCATE TABLE IF EXISTS ${table}`);
  }
}

export async function optimizeFinal(
  client: ClickHouseClient,
  table: string
): Promise<void> {
  await client.command(`OPTIMIZE TABLE ${table} FINAL`);
}

/**
 * Integration specs anchor their event times one hour in the past so inserted
 * rows always fall inside acceptance and query windows regardless of when the
 * suite runs.
 */
export function anchoredClock(): {
  anchor: Date;
  at: (offsetMs: number) => Date;
} {
  const anchor = new Date(Date.now() - 60 * 60 * 1000);
  return {
    anchor,
    at: (offsetMs: number) => new Date(anchor.getTime() + offsetMs),
  };
}

/**
 * `@nestjs/schedule` with `@Cron` replacing the method with a plain wrapper, as
 * Sentry's Nest instrumentation does in production.
 */
export function withSentryCronWrapper<
  T extends { Cron: (...args: never[]) => MethodDecorator },
>(schedule: T): T {
  return {
    ...schedule,
    Cron: (...args: Parameters<T['Cron']>): MethodDecorator => {
      const decorate = schedule.Cron(...args);
      return (target, propertyKey, descriptor) => {
        const handler = descriptor.value as unknown as (
          ...handlerArgs: unknown[]
        ) => unknown;
        descriptor.value = function (this: unknown, ...handlerArgs: unknown[]) {
          return handler.apply(this, handlerArgs);
        } as typeof descriptor.value;
        return decorate(target, propertyKey, descriptor);
      };
    },
  };
}

/** The samples of one metric that were incremented, so not still at their initial 0. */
export async function incrementedMetricValues(
  registry: Registry,
  name: string
): Promise<MetricValueWithName<string>[]> {
  return (await metricValues(registry, name)).filter(
    ({ value }) => value !== 0
  );
}

/** The samples `metricValues` returns for series that were never incremented. */
export function zeroMetricValues(
  labels: Record<string, string>[]
): { value: number; labels: Record<string, string> }[] {
  return labels.map((label) => ({ value: 0, labels: label }));
}
