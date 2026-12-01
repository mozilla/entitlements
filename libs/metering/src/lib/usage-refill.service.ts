/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type LoggerService,
} from '@nestjs/common';
import { LocksContext } from '@nestjs/locks';
import * as Sentry from '@sentry/nestjs';

import { MeteringConfigurationManager } from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import { MeteringRedisConfig } from './metering-redis.config';
import { MeteringSweepConfig } from './metering-sweep.config';
import { MeteringSweepManager } from './metering-sweep.manager';
import { MeteringUsageCountersConfig } from './metering-usage-counters.config';
import { DEDUPE_REFILL_SLICE_MS } from './metering.constants';
import { RefillAbortedError } from './metering.error';
import type { MeterKey } from './metering.types';
import { UsageCountersManager } from './usage-counters.manager';
import {
  UsageRefillManager,
  type RefillCounts,
  type RefillMeter,
} from './usage-refill.manager';
import {
  UsageRefillRunnerToken,
  type UsageRefillRunner,
} from './usage-refill.runner';
import {
  counterUnits,
  dedupeUnits,
  meterBoundsKey,
  refillUnitId,
  type RefillProgress,
  type RefillContext,
  type RefillMode,
  type RefillUnit,
} from './utils/refillUnits';
import { toError } from './utils/toError';

export type UsageRefillOutcome =
  'refilled' | 'repaired' | 'meters-rebuilt' | 'checked';

const UNAVAILABLE_METER_FINGERPRINT = 'unavailable';

interface FoundMeters {
  meters: RefillMeter[];
  unavailableSlugs: string[];
}

interface UnitRun {
  mode: RefillMode | 'meters-rebuilt';
  units: RefillUnit[];
  context: RefillContext;
  concurrency: number;
  progress: RefillProgress | null;
  signal: AbortSignal;
}

function emptyCounts(): RefillCounts {
  return { counters: 0, sessions: 0, dedupeKeys: 0 };
}

function addCounts(total: RefillCounts, counts: RefillCounts): void {
  total.counters += counts.counters;
  total.sessions += counts.sessions;
  total.dedupeKeys += counts.dedupeKeys;
}

@Injectable()
export class UsageRefillService implements BeforeApplicationShutdown {
  private readonly shutdown = new AbortController();
  private running: Promise<UsageRefillOutcome> | undefined;
  private progressWrites: Promise<void> = Promise.resolve();

  constructor(
    private readonly meteringConfigurationManager: MeteringConfigurationManager,
    private readonly meteringSweepManager: MeteringSweepManager,
    private readonly meteringSweepConfig: MeteringSweepConfig,
    private readonly meteringRedisConfig: MeteringRedisConfig,
    private readonly usageCountersConfig: MeteringUsageCountersConfig,
    private readonly usageCountersManager: UsageCountersManager,
    private readonly usageRefillManager: UsageRefillManager,
    @Inject(UsageRefillRunnerToken)
    private readonly usageRefillRunner: UsageRefillRunner,
    private readonly locksContext: LocksContext,
    @Inject(StatsDService) private readonly statsd: StatsD,
    @Inject(Logger) private readonly logger: LoggerService
  ) {}

  async refillIfNeeded(now: Date = new Date()): Promise<UsageRefillOutcome> {
    const startedAt = Date.now();
    const run = this.runRefill(now);
    this.running = run;
    let outcome: UsageRefillOutcome;
    try {
      outcome = await run;
    } finally {
      if (this.running === run) {
        this.running = undefined;
      }
    }
    this.statsd.increment('metering.refill', { outcome });
    this.statsd.timing('metering.refill.duration', Date.now() - startedAt, {
      outcome,
    });
    return outcome;
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shutdown.abort(new Error('The application is shutting down'));
    await this.running?.catch(() => undefined);
  }

  private async runRefill(now: Date): Promise<UsageRefillOutcome> {
    const runId = await this.usageCountersManager.findRedisRunId();
    const state = await this.usageCountersManager.findPopulationState();
    const dedupeSince = new Date(
      now.getTime() - this.meteringRedisConfig.dedupeTtlSeconds * 1000
    );

    const countersReady =
      state.countersPopulated &&
      (state.dedupePopulated || state.countersRunId === runId);

    if (!countersReady || !state.dedupePopulated) {
      this.logger.warn('Redis is not fully populated, refilling it');
      const progress = await this.startOrResumeProgress(
        'refill',
        runId,
        now,
        null,
        dedupeSince
      );
      const context = { nowMs: now.getTime(), touchedSinceMs: null };
      await this.withIngestPaused(now, async (signal) => {
        const totals = emptyCounts();
        if (!countersReady) {
          const { meters, unavailableSlugs } = await this.findMeters(now);
          addCounts(
            totals,
            await this.runUnits({
              mode: 'refill',
              units: await this.meterUnits(meters, progress),
              context,
              concurrency:
                this.usageCountersConfig
                  .refillConcurrencyWhileQueriesUseClickHouse,
              progress,
              signal,
            })
          );
          await this.usageCountersManager.markCountersPopulated(runId);
          await this.usageCountersManager.recordMeterWindowFingerprints(
            this.fingerprints(meters, unavailableSlugs)
          );
          this.logger.log('Counters are populated, queries use Redis again');
        }
        addCounts(
          totals,
          await this.runUnits({
            mode: 'refill',
            units: dedupeUnits(
              progress.dedupeSinceMs,
              now.getTime(),
              DEDUPE_REFILL_SLICE_MS
            ),
            context,
            concurrency:
              this.usageCountersConfig.refillConcurrencyWhileQueriesUseRedis,
            progress,
            signal,
          })
        );
        this.reportTotals(totals);
      });
      await this.usageCountersManager.markFullyPopulated(runId, now);
      await this.clearProgress();
      return 'refilled';
    }

    if (state.runId !== runId) {
      const lastCheckedMs = state.checkedAt?.getTime() ?? dedupeSince.getTime();
      const since = new Date(
        lastCheckedMs - this.usageCountersConfig.repairMarginMs
      );
      this.logger.warn(
        `Redis run id changed, repairing data ingested since ${since.toISOString()}`
      );
      const progress = await this.startOrResumeProgress(
        'repair',
        runId,
        now,
        since,
        new Date(Math.max(since.getTime(), dedupeSince.getTime()))
      );
      const context = {
        nowMs: now.getTime(),
        touchedSinceMs: progress.touchedSinceMs,
      };
      await this.withIngestPaused(now, async (signal) => {
        const { meters, unavailableSlugs } = await this.findMeters(now);
        const totals = emptyCounts();
        addCounts(
          totals,
          await this.runUnits({
            mode: 'repair',
            units: [
              ...(await this.meterUnits(meters, progress)),
              ...dedupeUnits(
                progress.dedupeSinceMs,
                now.getTime(),
                DEDUPE_REFILL_SLICE_MS
              ),
            ],
            context,
            concurrency:
              this.usageCountersConfig.refillConcurrencyWhileQueriesUseRedis,
            progress,
            signal,
          })
        );
        await this.usageCountersManager.recordMeterWindowFingerprints(
          this.fingerprints([], unavailableSlugs)
        );
        this.reportTotals(totals);
      });
      await this.usageCountersManager.markChecked(runId, now);
      await this.clearProgress();
      return 'repaired';
    }

    const { meters } = await this.findMeters(now);
    const fingerprints =
      await this.usageCountersManager.findMeterWindowFingerprints(
        Array.from(new Set(meters.map((meter) => meter.slug)))
      );
    const newMeters = meters.filter(
      (meter) => fingerprints.get(meter.slug) === null
    );
    const changed = meters.filter((meter) => {
      const fingerprint = fingerprints.get(meter.slug);
      return fingerprint !== null && fingerprint !== this.fingerprint(meter);
    });

    await this.usageCountersManager.recordMeterWindowFingerprints(
      this.fingerprints(newMeters, [])
    );
    if (changed.length > 0) {
      this.logger.warn(
        `Meter windows changed for ${changed
          .map((meter) => `${meter.clientId}/${meter.slug}`)
          .join(', ')}, rebuilding their counters`
      );
      await this.withIngestPaused(now, async (signal) => {
        this.reportTotals(
          await this.runUnits({
            mode: 'meters-rebuilt',
            units: await this.meterUnits(changed, null),
            context: { nowMs: now.getTime(), touchedSinceMs: null },
            concurrency:
              this.usageCountersConfig.refillConcurrencyWhileQueriesUseRedis,
            progress: null,
            signal,
          })
        );
      });
      await this.usageCountersManager.recordMeterWindowFingerprints(
        this.fingerprints(changed, [])
      );
      await this.usageCountersManager.markChecked(runId, now);
      return 'meters-rebuilt';
    }

    await this.usageCountersManager.markChecked(runId, now);
    return 'checked';
  }

  private async startOrResumeProgress(
    mode: RefillMode,
    runId: string,
    now: Date,
    touchedSince: Date | null,
    dedupeSince: Date
  ): Promise<RefillProgress> {
    const existing = await this.usageCountersManager.findRefillProgress();
    if (existing && existing.mode === mode && existing.runId === runId) {
      this.logger.log(
        `Resuming refill ${existing.id} with ${existing.finishedUnits.length} units already done`
      );
      this.statsd.increment('metering.refill.resumed', { mode });
      return existing;
    }
    const progress: RefillProgress = {
      id: randomUUID(),
      mode,
      runId,
      startedAtMs: now.getTime(),
      touchedSinceMs: touchedSince === null ? null : touchedSince.getTime(),
      dedupeSinceMs: dedupeSince.getTime(),
      subjectBounds: {},
      finishedUnits: [],
    };
    await this.saveProgress(progress);
    return progress;
  }

  private saveProgress(progress: RefillProgress): Promise<void> {
    const snapshot: RefillProgress = {
      ...progress,
      subjectBounds: { ...progress.subjectBounds },
      finishedUnits: [...progress.finishedUnits],
    };
    this.progressWrites = this.progressWrites
      .catch(() => undefined)
      .then(() =>
        this.usageCountersManager.recordRefillProgress(
          snapshot,
          this.usageCountersConfig.refillProgressTtlSeconds
        )
      );
    return this.progressWrites;
  }

  private async clearProgress(): Promise<void> {
    await this.progressWrites.catch(() => undefined);
    await this.usageCountersManager.clearRefillProgress();
  }

  private async meterUnits(
    meters: RefillMeter[],
    progress: RefillProgress | null
  ): Promise<RefillUnit[]> {
    const units: RefillUnit[] = [];
    for (const meter of meters) {
      if (meter.window.kind === 'session') {
        units.push({
          kind: 'sessions',
          clientId: meter.clientId,
          slug: meter.slug,
          durationMs: meter.window.durationMs,
        });
        continue;
      }
      const key = meterBoundsKey(meter);
      let bounds = progress?.subjectBounds[key];
      if (bounds === undefined) {
        const found = await this.findSubjectBounds(meter);
        if (found !== null && progress) {
          progress.subjectBounds[key] = found;
          await this.saveProgress(progress);
        }
        bounds = found ?? [];
      }
      units.push(...counterUnits(meter, bounds));
    }
    return units;
  }

  private async findSubjectBounds(meter: MeterKey): Promise<string[] | null> {
    try {
      return await this.usageRefillManager.findSubjectBounds(meter);
    } catch (err) {
      this.statsd.increment('metering.refill.bounds_error', {
        slug: meter.slug,
      });
      this.logger.warn(
        `Could not split ${meter.clientId}/${meter.slug} by subject, refilling it as one unit: ${toError(err).message}`
      );
      return null;
    }
  }

  private async runUnits(run: UnitRun): Promise<RefillCounts> {
    const finished = new Set(run.progress?.finishedUnits ?? []);
    const pending = run.units.filter(
      (unit) => !finished.has(refillUnitId(unit))
    );
    const totals = emptyCounts();
    const tags = { mode: run.mode };
    this.statsd.gauge('metering.refill.units_total', run.units.length, tags);
    this.statsd.gauge(
      'metering.refill.units_done',
      run.units.length - pending.length,
      tags
    );

    let next = 0;
    let done = run.units.length - pending.length;
    let failure: unknown;
    const processPendingUnits = async (): Promise<void> => {
      while (failure === undefined) {
        const unit = pending[next];
        next += 1;
        if (unit === undefined) {
          return;
        }
        try {
          if (run.signal.aborted) {
            throw new RefillAbortedError(toError(run.signal.reason));
          }
          addCounts(totals, await this.runWithRetries(unit, run));
          done += 1;
          this.statsd.gauge('metering.refill.units_done', done, tags);
          if (run.progress) {
            run.progress.finishedUnits.push(refillUnitId(unit));
            await this.saveProgress(run.progress);
          }
        } catch (err) {
          failure ??= err;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(run.concurrency, pending.length) },
        processPendingUnits
      )
    );
    if (failure !== undefined) {
      throw failure;
    }
    return totals;
  }

  private async runWithRetries(
    unit: RefillUnit,
    run: UnitRun
  ): Promise<RefillCounts> {
    const { refillUnitMaxTries, refillRetryBackoffMs } =
      this.usageCountersConfig;
    for (let tries = 1; ; tries += 1) {
      const startedAt = Date.now();
      try {
        const counts = await this.usageRefillRunner.run(unit, run.context);
        this.statsd.timing(
          'metering.refill.unit.duration',
          Date.now() - startedAt,
          { kind: unit.kind }
        );
        return counts;
      } catch (err) {
        if (run.signal.aborted) {
          throw new RefillAbortedError(toError(run.signal.reason));
        }
        this.statsd.increment('metering.refill.unit_failed', {
          kind: unit.kind,
        });
        if (tries >= refillUnitMaxTries) {
          throw err;
        }
        this.logger.warn(
          `Refill unit ${refillUnitId(unit)} failed (try ${tries} of ${refillUnitMaxTries}), retrying: ${toError(err).message}`
        );
        await sleep(refillRetryBackoffMs * 2 ** (tries - 1));
      }
    }
  }

  private async findMeters(now: Date): Promise<FoundMeters> {
    const meterKeys = await this.meteringSweepManager.findActiveMeters({
      ingestedSince: new Date(
        now.getTime() -
          this.meteringSweepConfig.lookbackMs -
          this.meteringSweepConfig.watermarkLagMs
      ),
    });
    const meters: RefillMeter[] = [];
    const unavailableSlugs: string[] = [];
    for (const meterKey of meterKeys) {
      try {
        const meter = await this.meteringConfigurationManager.getMeterBySlug(
          meterKey.slug
        );
        if (meter) {
          meters.push({ ...meterKey, window: meter.window });
        }
      } catch (err) {
        unavailableSlugs.push(meterKey.slug);
        this.reportMeterError(meterKey, err);
      }
    }
    return { meters, unavailableSlugs };
  }

  private reportMeterError(meterKey: MeterKey, err: unknown): void {
    this.statsd.increment('metering.refill.meter_error', {
      slug: meterKey.slug,
    });
    Sentry.withScope((scope) => {
      scope.setTag('clientId', meterKey.clientId);
      scope.setTag('slug', meterKey.slug);
      Sentry.captureException(err);
    });
    this.logger.error(err);
  }

  private fingerprint(meter: RefillMeter): string {
    return JSON.stringify(meter.window);
  }

  private fingerprints(
    meters: RefillMeter[],
    unavailableSlugs: string[]
  ): Map<string, string> {
    return new Map([
      ...unavailableSlugs.map((slug): [string, string] => [
        slug,
        UNAVAILABLE_METER_FINGERPRINT,
      ]),
      ...meters.map((meter): [string, string] => [
        meter.slug,
        this.fingerprint(meter),
      ]),
    ]);
  }

  private async withIngestPaused(
    now: Date,
    rebuild: (signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    const {
      ingestPauseTtlSeconds,
      ingestPauseSettleMs,
      refillMaxDurationSeconds,
    } = this.usageCountersConfig;
    await this.usageCountersManager.pauseIngest(ingestPauseTtlSeconds, now);
    const renewal = setInterval(
      () => {
        this.usageCountersManager
          .pauseIngest(ingestPauseTtlSeconds, new Date())
          .catch((err: unknown) => {
            this.statsd.increment('metering.refill.pause_renew_error');
            this.logger.error(err);
          });
      },
      (ingestPauseTtlSeconds * 1000) / 3
    );
    const signal = AbortSignal.any([
      AbortSignal.timeout(refillMaxDurationSeconds * 1000),
      this.shutdown.signal,
      ...(this.locksContext.signal ? [this.locksContext.signal] : []),
    ]);
    try {
      await sleep(ingestPauseSettleMs);
      await rebuild(signal);
    } finally {
      clearInterval(renewal);
      await this.usageCountersManager.resumeIngest();
    }
  }

  private reportTotals(totals: RefillCounts): void {
    this.statsd.gauge('metering.refill.counters', totals.counters);
    this.statsd.gauge('metering.refill.sessions', totals.sessions);
    this.statsd.gauge('metering.refill.dedupe_keys', totals.dedupeKeys);
    this.logger.log(
      `Refilled ${totals.counters} counters, ${totals.sessions} sessions and ${totals.dedupeKeys} dedupe keys`
    );
  }
}
