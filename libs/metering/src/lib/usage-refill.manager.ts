/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import type { MeteringWindow } from '@entitlements/shared/cms';

import { MeteringRedisConfig } from './metering-redis.config';
import { MeteringUsageCountersConfig } from './metering-usage-counters.config';
import { MAX_TIMESTAMP_FUTURE_MS } from './metering.constants';
import type {
  CounterExpiry,
  CounterIncrement,
  DedupeKeyState,
  MeterKey,
  SessionState,
} from './metering.types';
import { UsageRefillRepository } from './usage-refill.repository';
import {
  dayCountersExpireAt,
  hourCountersExpireAt,
  sessionExpireAt,
} from './utils/counterExpiry';
import { dayCountersKey, dedupeKey, hourCountersKey } from './utils/redisKeys';
import { resolveWindow } from './utils/resolveWindow';
import {
  dayField,
  dayOf,
  hourField,
  monthOf,
  startOfUtcDay,
} from './utils/usageBuckets';

export interface RefillMeter extends MeterKey {
  window: MeteringWindow;
}

export type RefillBatch =
  | { kind: 'counters'; totals: CounterIncrement[]; expiries: CounterExpiry[] }
  | { kind: 'sessions'; sessions: SessionState[] };

interface CounterTotal extends CounterIncrement {
  expireAtSeconds: number;
}

@Injectable()
export class UsageRefillManager {
  constructor(
    private readonly usageRefillRepository: UsageRefillRepository,
    private readonly meteringRedisConfig: MeteringRedisConfig,
    private readonly usageCountersConfig: MeteringUsageCountersConfig
  ) {}

  async *meterBatches(
    meter: RefillMeter,
    touchedSince: Date | null,
    now: Date
  ): AsyncGenerator<RefillBatch> {
    const { window } = meter;
    if (window.kind === 'session') {
      for await (const sessions of this.inBatches(
        this.sessionStates(meter, window.durationMs, touchedSince, now)
      )) {
        yield { kind: 'sessions', sessions };
      }
      return;
    }

    for await (const totals of this.inBatches(
      this.counterTotals(meter, window, touchedSince, now)
    )) {
      yield { kind: 'counters', ...this.toCounterWrites(totals) };
    }
  }

  async *dedupeKeyBatches(
    ingestedSince: Date,
    now: Date
  ): AsyncGenerator<DedupeKeyState[]> {
    yield* this.inBatches(this.dedupeKeyStates(ingestedSince, now));
  }

  private async *counterTotals(
    meter: MeterKey,
    window: Exclude<MeteringWindow, { kind: 'session' }>,
    touchedSince: Date | null,
    now: Date
  ): AsyncGenerator<CounterTotal> {
    const { windowStart } = resolveWindow(window, now);
    const range = {
      clientId: meter.clientId,
      slug: meter.slug,
      from: startOfUtcDay(windowStart),
      to: new Date(now.getTime() + MAX_TIMESTAMP_FUTURE_MS),
      touchedSince,
    };

    for await (const row of this.usageRefillRepository.streamDayTotals(range)) {
      const day = new Date(`${row.day}T00:00:00.000Z`);
      yield {
        key: dayCountersKey({ ...meter, subject: row.subject }, monthOf(day)),
        field: dayField(day),
        amount: row.usage,
        expireAtSeconds: dayCountersExpireAt(day, window),
      };
    }

    if (window.kind === 'sliding') {
      for await (const row of this.usageRefillRepository.streamHourTotals(
        range
      )) {
        const hour = new Date(row.hour);
        yield {
          key: hourCountersKey({ ...meter, subject: row.subject }, dayOf(hour)),
          field: hourField(hour),
          amount: row.usage,
          expireAtSeconds: hourCountersExpireAt(hour, window.durationMs),
        };
      }
    }
  }

  private async *sessionStates(
    meter: MeterKey,
    durationMs: number,
    touchedSince: Date | null,
    now: Date
  ): AsyncGenerator<SessionState> {
    for await (const row of this.usageRefillRepository.streamOpenSessions({
      clientId: meter.clientId,
      slug: meter.slug,
      expiredBefore: new Date(now.getTime() - durationMs),
      to: new Date(now.getTime() + MAX_TIMESTAMP_FUTURE_MS),
      touchedSince,
    })) {
      const sessionStart = new Date(row.started_at_iso);
      yield {
        clientId: meter.clientId,
        slug: meter.slug,
        subject: row.subject,
        sessionStart,
        usage: row.usage,
        expireAtSeconds: sessionExpireAt(sessionStart, durationMs),
      };
    }
  }

  private async *dedupeKeyStates(
    ingestedSince: Date,
    now: Date
  ): AsyncGenerator<DedupeKeyState> {
    const ttlSeconds = this.meteringRedisConfig.dedupeTtlSeconds;
    for await (const row of this.usageRefillRepository.streamIngestedEvents(
      ingestedSince
    )) {
      const ageSeconds = Math.floor(
        (now.getTime() - Date.parse(row.ingested_at_iso)) / 1000
      );
      const remainingSeconds = ttlSeconds - ageSeconds;
      if (remainingSeconds <= 0) {
        continue;
      }
      yield {
        key: dedupeKey(row.client_id, row.event_id_hash),
        ttlSeconds: remainingSeconds,
      };
    }
  }

  private async *inBatches<T>(items: AsyncIterable<T>): AsyncGenerator<T[]> {
    let batch: T[] = [];
    for await (const item of items) {
      batch.push(item);
      if (batch.length >= this.usageCountersConfig.refillBatchSize) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield batch;
    }
  }

  private toCounterWrites(totals: CounterTotal[]): {
    totals: CounterIncrement[];
    expiries: CounterExpiry[];
  } {
    const expiries = new Map(
      totals.map(({ key, expireAtSeconds }) => [key, { key, expireAtSeconds }])
    );
    return {
      totals: totals.map(({ key, field, amount }) => ({ key, field, amount })),
      expiries: Array.from(expiries.values()),
    };
  }
}
