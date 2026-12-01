/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import type { MeteringWindow } from '@entitlements/shared/cms';

import { MeteringRedisConfig } from './metering-redis.config';
import { MeteringUsageCountersConfig } from './metering-usage-counters.config';
import {
  EVENTS_INDEX_GRANULARITY,
  MAX_TIMESTAMP_FUTURE_MS,
  SUBJECT_BOUND_SAMPLES,
} from './metering.constants';
import type { CounterIncrement, MeterKey } from './metering.types';
import {
  UsageCountersManager,
  type DedupeKeyState,
  type SessionState,
} from './usage-counters.manager';
import { UsageRefillRepository } from './usage-refill.repository';
import {
  dayCountersExpireAt,
  hourCountersExpireAt,
  sessionExpireAt,
} from './utils/counterExpiry';
import { dayCountersKey, dedupeKey, hourCountersKey } from './utils/redisKeys';
import {
  splitSubjectBounds,
  unitCount,
  type RefillContext,
  type RefillUnit,
} from './utils/refillUnits';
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

export interface RefillCounts {
  counters: number;
  sessions: number;
  dedupeKeys: number;
}

type CounterUnit = Extract<RefillUnit, { kind: 'counters' }>;
type SessionsUnit = Extract<RefillUnit, { kind: 'sessions' }>;
type DedupeUnit = Extract<RefillUnit, { kind: 'dedupe' }>;

interface CounterTotal extends CounterIncrement {
  expireAtSeconds: number;
}

class WriteBatch<T> {
  private items: T[] = [];
  public written = 0;

  constructor(
    private readonly write: (items: T[]) => Promise<void>,
    private readonly batchSize: number
  ) {}

  async add(item: T): Promise<void> {
    this.items.push(item);
    if (this.items.length >= this.batchSize) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.items.length === 0) {
      return;
    }
    await this.write(this.items);
    this.written += this.items.length;
    this.items = [];
  }
}

@Injectable()
export class UsageRefillManager {
  constructor(
    private readonly usageRefillRepository: UsageRefillRepository,
    private readonly usageCountersManager: UsageCountersManager,
    private readonly meteringRedisConfig: MeteringRedisConfig,
    private readonly usageCountersConfig: MeteringUsageCountersConfig
  ) {}

  async findSubjectBounds(meter: MeterKey): Promise<string[]> {
    const { marks, samples } =
      await this.usageRefillRepository.findSubjectSamples(
        meter,
        SUBJECT_BOUND_SAMPLES
      );
    const units = unitCount(
      marks * EVENTS_INDEX_GRANULARITY,
      this.usageCountersConfig.refillRowsPerUnit,
      this.usageCountersConfig.refillMaxUnitsPerMeter
    );
    return splitSubjectBounds(samples, units);
  }

  refillUnit(unit: RefillUnit, context: RefillContext): Promise<RefillCounts> {
    const now = new Date(context.nowMs);
    const touchedSince =
      context.touchedSinceMs === null ? null : new Date(context.touchedSinceMs);
    switch (unit.kind) {
      case 'counters':
        return this.refillCounters(unit, touchedSince, now);
      case 'sessions':
        return this.refillSessions(unit, touchedSince, now);
      case 'dedupe':
        return this.refillDedupeKeys(unit, now);
    }
  }

  private async refillCounters(
    unit: CounterUnit,
    touchedSince: Date | null,
    now: Date
  ): Promise<RefillCounts> {
    const { window } = unit;
    if (window.kind === 'session') {
      return { counters: 0, sessions: 0, dedupeKeys: 0 };
    }

    const { windowStart } = resolveWindow(window, now);
    const range = {
      clientId: unit.clientId,
      slug: unit.slug,
      subjectFrom: unit.subjectFrom,
      subjectTo: unit.subjectTo,
      from: startOfUtcDay(windowStart),
      to: new Date(now.getTime() + MAX_TIMESTAMP_FUTURE_MS),
      touchedSince,
    };
    const batch = this.batch((totals: CounterTotal[]) =>
      this.writeCounterTotals(totals)
    );

    for await (const row of this.usageRefillRepository.streamDayTotals(range)) {
      const day = new Date(`${row.day}T00:00:00.000Z`);
      await batch.add({
        key: dayCountersKey({ ...unit, subject: row.subject }, monthOf(day)),
        field: dayField(day),
        amount: row.usage,
        expireAtSeconds: dayCountersExpireAt(day, window),
      });
    }

    if (window.kind === 'sliding') {
      for await (const row of this.usageRefillRepository.streamHourTotals(
        range
      )) {
        const hour = new Date(row.hour);
        await batch.add({
          key: hourCountersKey({ ...unit, subject: row.subject }, dayOf(hour)),
          field: hourField(hour),
          amount: row.usage,
          expireAtSeconds: hourCountersExpireAt(hour, window.durationMs),
        });
      }
    }

    await batch.flush();
    return { counters: batch.written, sessions: 0, dedupeKeys: 0 };
  }

  private async refillDedupeKeys(
    unit: DedupeUnit,
    now: Date
  ): Promise<RefillCounts> {
    const ttlSeconds = this.meteringRedisConfig.dedupeTtlSeconds;
    const batch = this.batch((keys: DedupeKeyState[]) =>
      this.usageCountersManager.writeDedupeKeys(keys)
    );

    for await (const row of this.usageRefillRepository.streamIngestedEvents({
      ingestedFrom: new Date(unit.fromMs),
      ingestedTo: unit.toMs === null ? null : new Date(unit.toMs),
    })) {
      const ageSeconds = Math.floor(
        (now.getTime() - Date.parse(row.ingested_at_iso)) / 1000
      );
      const remainingSeconds = ttlSeconds - ageSeconds;
      if (remainingSeconds <= 0) {
        continue;
      }
      await batch.add({
        key: dedupeKey(row.client_id, row.event_id_hash),
        ttlSeconds: remainingSeconds,
      });
    }
    await batch.flush();
    return { counters: 0, sessions: 0, dedupeKeys: batch.written };
  }

  private async refillSessions(
    unit: SessionsUnit,
    touchedSince: Date | null,
    now: Date
  ): Promise<RefillCounts> {
    const batch = this.batch((sessions: SessionState[]) =>
      this.usageCountersManager.writeSessions(sessions)
    );

    for await (const row of this.usageRefillRepository.streamOpenSessions({
      clientId: unit.clientId,
      slug: unit.slug,
      expiredBefore: new Date(now.getTime() - unit.durationMs),
      to: new Date(now.getTime() + MAX_TIMESTAMP_FUTURE_MS),
      touchedSince,
    })) {
      const sessionStart = new Date(row.started_at_iso);
      await batch.add({
        clientId: unit.clientId,
        slug: unit.slug,
        subject: row.subject,
        sessionStart,
        usage: row.usage,
        expireAtSeconds: sessionExpireAt(sessionStart, unit.durationMs),
      });
    }
    await batch.flush();
    return { counters: 0, sessions: batch.written, dedupeKeys: 0 };
  }

  private batch<T>(write: (items: T[]) => Promise<void>): WriteBatch<T> {
    return new WriteBatch(write, this.usageCountersConfig.refillBatchSize);
  }

  private writeCounterTotals(totals: CounterTotal[]): Promise<void> {
    const expiries = new Map(
      totals.map(({ key, expireAtSeconds }) => [key, { key, expireAtSeconds }])
    );
    return this.usageCountersManager.writeCounterTotals(
      totals.map(({ key, field, amount }) => ({ key, field, amount })),
      Array.from(expiries.values())
    );
  }
}
