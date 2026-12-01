/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Logger, type LoggerService } from '@nestjs/common';
import { LocksContext } from '@nestjs/locks';
import { Test } from '@nestjs/testing';

import {
  MeteringConfigurationManager,
  StrapiMeterFactory,
  type MeteringWindow,
} from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import {
  MeteringRedisConfig,
  MockMeteringRedisConfig,
} from './metering-redis.config';
import {
  MeteringSweepConfig,
  MockMeteringSweepConfig,
} from './metering-sweep.config';
import { MeteringSweepManager } from './metering-sweep.manager';
import {
  MeteringUsageCountersConfig,
  MockMeteringUsageCountersConfig,
} from './metering-usage-counters.config';
import { HOUR_MS } from './metering.constants';
import { ClickHouseError } from './metering.error';
import {
  UsageCountersManager,
  type PopulationState,
} from './usage-counters.manager';
import { UsageRefillManager } from './usage-refill.manager';
import {
  UsageRefillRunnerToken,
  type UsageRefillRunner,
} from './usage-refill.runner';
import { RefillAbortedError } from './metering.error';
import { UsageRefillService } from './usage-refill.service';
import {
  refillUnitId,
  type RefillProgress,
  type RefillUnit,
} from './utils/refillUnits';

jest.mock('@sentry/nestjs', () => ({
  captureException: jest.fn(),
  withScope: jest.fn((callback: (scope: unknown) => void) =>
    callback({ setTag: jest.fn() })
  ),
}));

const NOW = new Date('2026-11-05T13:37:00.000Z');
const RUN_ID = 'run-a';
const MONTHLY: MeteringWindow = { kind: 'calendar', period: 'monthly' };
const MONTHLY_FINGERPRINT = JSON.stringify(MONTHLY);
const CHAT = { clientId: 'vpn', slug: 'chat' };
const BROKEN = { clientId: 'vpn', slug: 'broken' };
const DEDUPE_TTL_MS = MockMeteringRedisConfig.dedupeTtlSeconds * 1000;
const LAST_CHECKED = new Date('2026-11-05T13:36:00.000Z');

const POPULATED: PopulationState = {
  countersPopulated: true,
  countersRunId: RUN_ID,
  dedupePopulated: true,
  runId: RUN_ID,
  checkedAt: LAST_CHECKED,
};

const EMPTY: PopulationState = {
  countersPopulated: false,
  countersRunId: null,
  dedupePopulated: false,
  runId: null,
  checkedAt: null,
};

function chatUnit(
  subjectFrom: string | null,
  subjectTo: string | null
): RefillUnit {
  return {
    kind: 'counters',
    ...CHAT,
    window: MONTHLY,
    subjectFrom,
    subjectTo,
  };
}

function ranUnits(runner: jest.Mocked<UsageRefillRunner>): RefillUnit[] {
  return runner.run.mock.calls.map(([unit]) => unit);
}

function ranKinds(runner: jest.Mocked<UsageRefillRunner>): string[] {
  return ranUnits(runner).map((unit) => unit.kind);
}

describe('UsageRefillService', () => {
  let service: UsageRefillService;
  let meteringConfigurationManager: jest.Mocked<
    Pick<MeteringConfigurationManager, 'getMeterBySlug'>
  >;
  let meteringSweepManager: jest.Mocked<
    Pick<MeteringSweepManager, 'findActiveMeters'>
  >;
  let countersManager: jest.Mocked<
    Pick<
      UsageCountersManager,
      | 'findRedisRunId'
      | 'findPopulationState'
      | 'findMeterWindowFingerprints'
      | 'recordMeterWindowFingerprints'
      | 'pauseIngest'
      | 'resumeIngest'
      | 'markCountersPopulated'
      | 'markFullyPopulated'
      | 'markChecked'
      | 'findRefillProgress'
      | 'recordRefillProgress'
      | 'clearRefillProgress'
    >
  >;
  let refillManager: jest.Mocked<Pick<UsageRefillManager, 'findSubjectBounds'>>;
  let runner: jest.Mocked<UsageRefillRunner>;
  let locksContext: { signal: AbortSignal | undefined };
  let statsd: jest.Mocked<Pick<StatsD, 'increment' | 'timing' | 'gauge'>>;
  let logger: jest.Mocked<Pick<LoggerService, 'log' | 'warn' | 'error'>>;

  beforeEach(async () => {
    meteringConfigurationManager = {
      getMeterBySlug: jest
        .fn()
        .mockImplementation((slug: string) =>
          Promise.resolve(StrapiMeterFactory({ slug, window: MONTHLY }))
        ),
    };
    meteringSweepManager = {
      findActiveMeters: jest.fn().mockResolvedValue([CHAT]),
    };
    countersManager = {
      findRedisRunId: jest.fn().mockResolvedValue(RUN_ID),
      findPopulationState: jest.fn().mockResolvedValue(POPULATED),
      findMeterWindowFingerprints: jest
        .fn()
        .mockResolvedValue(new Map([['chat', MONTHLY_FINGERPRINT]])),
      recordMeterWindowFingerprints: jest.fn().mockResolvedValue(undefined),
      pauseIngest: jest.fn().mockResolvedValue(undefined),
      resumeIngest: jest.fn().mockResolvedValue(undefined),
      markCountersPopulated: jest.fn().mockResolvedValue(undefined),
      markFullyPopulated: jest.fn().mockResolvedValue(undefined),
      markChecked: jest.fn().mockResolvedValue(undefined),
      findRefillProgress: jest.fn().mockResolvedValue(null),
      recordRefillProgress: jest.fn().mockResolvedValue(undefined),
      clearRefillProgress: jest.fn().mockResolvedValue(undefined),
    };
    refillManager = {
      findSubjectBounds: jest.fn().mockResolvedValue(['user-m']),
    };
    runner = {
      run: jest
        .fn()
        .mockResolvedValue({ counters: 3, sessions: 0, dedupeKeys: 0 }),
    };
    locksContext = { signal: undefined };
    statsd = { increment: jest.fn(), timing: jest.fn(), gauge: jest.fn() };
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        UsageRefillService,
        {
          provide: MeteringConfigurationManager,
          useValue: meteringConfigurationManager,
        },
        { provide: MeteringSweepManager, useValue: meteringSweepManager },
        { provide: MeteringSweepConfig, useValue: MockMeteringSweepConfig },
        { provide: MeteringRedisConfig, useValue: MockMeteringRedisConfig },
        {
          provide: MeteringUsageCountersConfig,
          useValue: MockMeteringUsageCountersConfig,
        },
        { provide: UsageCountersManager, useValue: countersManager },
        { provide: UsageRefillManager, useValue: refillManager },
        { provide: UsageRefillRunnerToken, useValue: runner },
        { provide: LocksContext, useValue: locksContext },
        { provide: StatsDService, useValue: statsd },
        { provide: Logger, useValue: logger },
      ],
    }).compile();

    service = moduleRef.get(UsageRefillService);
  });

  describe('when Redis is fully populated and unchanged', () => {
    it('only records the check', async () => {
      await expect(service.refillIfNeeded(NOW)).resolves.toBe('checked');

      expect(runner.run).not.toHaveBeenCalled();
      expect(countersManager.pauseIngest).not.toHaveBeenCalled();
      expect(countersManager.markChecked).toHaveBeenCalledWith(RUN_ID, NOW);
    });

    it('counts the outcome', async () => {
      await service.refillIfNeeded(NOW);

      expect(statsd.increment).toHaveBeenCalledWith('metering.refill', {
        outcome: 'checked',
      });
    });
  });

  describe('when Redis is not populated', () => {
    beforeEach(() => {
      countersManager.findPopulationState.mockResolvedValue(EMPTY);
    });

    it('refills each subject range of every configured active meter', async () => {
      await expect(service.refillIfNeeded(NOW)).resolves.toBe('refilled');

      expect(
        ranUnits(runner).filter((unit) => unit.kind === 'counters')
      ).toEqual([chatUnit(null, 'user-m'), chatUnit('user-m', null)]);
    });

    it('rebuilds the dedupe keys of the whole dedupe TTL in hour slices', async () => {
      await service.refillIfNeeded(NOW);

      const dedupe = ranUnits(runner).filter((unit) => unit.kind === 'dedupe');
      expect(dedupe[0]).toEqual({
        kind: 'dedupe',
        fromMs: NOW.getTime() - DEDUPE_TTL_MS,
        toMs: NOW.getTime() - DEDUPE_TTL_MS + HOUR_MS,
      });
      expect(dedupe).toHaveLength(DEDUPE_TTL_MS / HOUR_MS);
      expect(dedupe.at(-1)).toEqual({
        kind: 'dedupe',
        fromMs: NOW.getTime() - HOUR_MS,
        toMs: null,
      });
    });

    it('runs every unit with the time of this run', async () => {
      await service.refillIfNeeded(NOW);

      expect(runner.run.mock.calls[0][1]).toEqual({
        nowMs: NOW.getTime(),
        touchedSinceMs: null,
      });
    });

    it('rebuilds all counters before any dedupe key', async () => {
      await service.refillIfNeeded(NOW);

      const kinds = ranKinds(runner);
      expect(kinds.lastIndexOf('counters')).toBeLessThan(
        kinds.indexOf('dedupe')
      );
    });

    it('marks the counters populated before it rebuilds the dedupe keys', async () => {
      await service.refillIfNeeded(NOW);

      const firstDedupeCall = runner.run.mock.calls.findIndex(
        ([unit]) => unit.kind === 'dedupe'
      );
      expect(
        countersManager.markCountersPopulated.mock.invocationCallOrder[0]
      ).toBeLessThan(runner.run.mock.invocationCallOrder[firstDedupeCall]);
    });

    it('looks up the meters after pausing ingest', async () => {
      await service.refillIfNeeded(NOW);

      expect(
        countersManager.pauseIngest.mock.invocationCallOrder[0]
      ).toBeLessThan(
        meteringSweepManager.findActiveMeters.mock.invocationCallOrder[0]
      );
    });

    it('pauses ingest during the refill and resumes it afterwards', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.pauseIngest).toHaveBeenCalledWith(
        MockMeteringUsageCountersConfig.ingestPauseTtlSeconds,
        NOW
      );
      expect(countersManager.resumeIngest).toHaveBeenCalledTimes(1);
    });

    it('marks Redis fully populated and records the meter fingerprints once done', async () => {
      await service.refillIfNeeded(NOW);

      expect(
        countersManager.recordMeterWindowFingerprints
      ).toHaveBeenCalledWith(new Map([['chat', MONTHLY_FINGERPRINT]]));
      expect(countersManager.markFullyPopulated).toHaveBeenCalledWith(
        RUN_ID,
        NOW
      );
    });

    it('clears the progress record once done', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.clearRefillProgress).toHaveBeenCalledTimes(1);
    });

    it('records the subject bounds and each finished unit in the progress record', async () => {
      await service.refillIfNeeded(NOW);

      const last = countersManager.recordRefillProgress.mock.calls.at(-1)?.[0];
      expect(last?.subjectBounds).toEqual({ '["vpn","chat"]': ['user-m'] });
      expect(last?.finishedUnits).toHaveLength(runner.run.mock.calls.length);
    });

    it('keeps the progress record for the configured time', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.recordRefillProgress.mock.calls[0][1]).toBe(
        MockMeteringUsageCountersConfig.refillProgressTtlSeconds
      );
    });

    it('refills a meter as one unit when its subject bounds cannot be read', async () => {
      refillManager.findSubjectBounds.mockRejectedValue(
        new ClickHouseError('query', new Error('UNKNOWN_FUNCTION'))
      );

      await service.refillIfNeeded(NOW);

      expect(
        ranUnits(runner).filter((unit) => unit.kind === 'counters')
      ).toEqual([chatUnit(null, null)]);
      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.refill.bounds_error',
        { slug: 'chat' }
      );
    });

    it('does not save the bounds of a meter it could not split, so a later run tries again', async () => {
      refillManager.findSubjectBounds.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await service.refillIfNeeded(NOW);

      const saved = countersManager.recordRefillProgress.mock.calls.map(
        ([progress]) => progress.subjectBounds
      );
      expect(saved.every((bounds) => Object.keys(bounds).length === 0)).toBe(
        true
      );
    });

    it('skips a meter that is no longer configured', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await service.refillIfNeeded(NOW);

      expect(ranKinds(runner)).not.toContain('counters');
    });

    it('retries a unit that fails and goes on', async () => {
      runner.run.mockRejectedValueOnce(
        new ClickHouseError('stream', new Error('timeout'))
      );

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('refilled');
      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.refill.unit_failed',
        { kind: 'counters' }
      );
    });

    describe('when a unit fails every try', () => {
      beforeEach(() => {
        runner.run.mockRejectedValue(
          new ClickHouseError('stream', new Error('timeout'))
        );
      });

      it('stops after the configured number of tries', async () => {
        await expect(service.refillIfNeeded(NOW)).rejects.toThrow(
          ClickHouseError
        );
        expect(
          runner.run.mock.calls.filter(
            ([unit]) =>
              refillUnitId(unit) === refillUnitId(chatUnit(null, 'user-m'))
          )
        ).toHaveLength(MockMeteringUsageCountersConfig.refillUnitMaxTries);
      });

      it('resumes ingest but does not mark Redis populated', async () => {
        await expect(service.refillIfNeeded(NOW)).rejects.toThrow(
          ClickHouseError
        );
        expect(countersManager.resumeIngest).toHaveBeenCalledTimes(1);
        expect(countersManager.markCountersPopulated).not.toHaveBeenCalled();
        expect(countersManager.markFullyPopulated).not.toHaveBeenCalled();
      });

      it('keeps the progress record so the next run can resume', async () => {
        await expect(service.refillIfNeeded(NOW)).rejects.toThrow(
          ClickHouseError
        );
        expect(countersManager.clearRefillProgress).not.toHaveBeenCalled();
      });
    });

    it('stops without starting more units once the lock is lost', async () => {
      const controller = new AbortController();
      locksContext.signal = controller.signal;
      runner.run.mockImplementationOnce(() => {
        controller.abort(new Error('lock lost'));
        return Promise.resolve({ counters: 1, sessions: 0, dedupeKeys: 0 });
      });

      await expect(service.refillIfNeeded(NOW)).rejects.toThrow(
        RefillAbortedError
      );
      expect(runner.run).toHaveBeenCalledTimes(1);
    });

    describe('when the application shuts down during the refill', () => {
      let finishUnit: () => void;

      beforeEach(() => {
        runner.run.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishUnit = () =>
                resolve({ counters: 1, sessions: 0, dedupeKeys: 0 });
            })
        );
      });

      async function shutDownDuringFirstUnit(): Promise<number> {
        const refill = service.refillIfNeeded(NOW).catch(() => undefined);
        while (runner.run.mock.calls.length === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        const shutdown = service.beforeApplicationShutdown();
        const startedBeforeShutdown = runner.run.mock.calls.length;
        finishUnit();
        await shutdown;
        await refill;
        return startedBeforeShutdown;
      }

      it('starts no more units after the shutdown begins', async () => {
        const startedBeforeShutdown = await shutDownDuringFirstUnit();

        expect(runner.run).toHaveBeenCalledTimes(startedBeforeShutdown);
      });

      it('resumes ingest before it finishes shutting down', async () => {
        await shutDownDuringFirstUnit();

        expect(countersManager.resumeIngest).toHaveBeenCalledTimes(1);
      });

      it('keeps the progress record so the next run can resume', async () => {
        await shutDownDuringFirstUnit();

        expect(countersManager.clearRefillProgress).not.toHaveBeenCalled();
      });
    });

    describe('with progress left by an earlier run', () => {
      const earlier: RefillProgress = {
        id: 'progress-1',
        mode: 'refill',
        runId: RUN_ID,
        startedAtMs: NOW.getTime() - 60_000,
        touchedSinceMs: null,
        dedupeSinceMs: NOW.getTime() - DEDUPE_TTL_MS,
        subjectBounds: { '["vpn","chat"]': ['user-k'] },
        finishedUnits: [refillUnitId(chatUnit(null, 'user-k'))],
      };

      it('skips the units that the earlier run finished', async () => {
        countersManager.findRefillProgress.mockResolvedValue(earlier);

        await service.refillIfNeeded(NOW);

        expect(
          ranUnits(runner).filter((unit) => unit.kind === 'counters')
        ).toEqual([chatUnit('user-k', null)]);
      });

      it('reuses the subject bounds of the earlier run', async () => {
        countersManager.findRefillProgress.mockResolvedValue(earlier);

        await service.refillIfNeeded(NOW);

        expect(refillManager.findSubjectBounds).not.toHaveBeenCalled();
      });

      it('ignores progress from another Redis run', async () => {
        countersManager.findRefillProgress.mockResolvedValue({
          ...earlier,
          runId: 'run-old',
        });

        await service.refillIfNeeded(NOW);

        expect(
          ranUnits(runner).filter((unit) => unit.kind === 'counters')
        ).toEqual([chatUnit(null, 'user-m'), chatUnit('user-m', null)]);
      });
    });

    it('rebuilds only the dedupe keys when the counters are already populated', async () => {
      countersManager.findPopulationState.mockResolvedValue({
        ...EMPTY,
        countersPopulated: true,
        countersRunId: RUN_ID,
      });

      await service.refillIfNeeded(NOW);

      expect(new Set(ranKinds(runner))).toEqual(new Set(['dedupe']));
      expect(countersManager.markFullyPopulated).toHaveBeenCalledWith(
        RUN_ID,
        NOW
      );
    });
  });

  it('rebuilds the counters again when they were populated before Redis lost writes', async () => {
    countersManager.findPopulationState.mockResolvedValue({
      ...EMPTY,
      countersPopulated: true,
      countersRunId: 'run-before-failover',
    });

    await expect(service.refillIfNeeded(NOW)).resolves.toBe('refilled');
    expect(ranKinds(runner)).toContain('counters');
    expect(countersManager.markCountersPopulated).toHaveBeenCalledWith(RUN_ID);
  });

  describe('when the Redis run id changed', () => {
    beforeEach(() => {
      countersManager.findRedisRunId.mockResolvedValue('run-b');
    });

    it('repairs counters for subjects touched since the last check minus the margin', async () => {
      const since =
        LAST_CHECKED.getTime() - MockMeteringUsageCountersConfig.repairMarginMs;

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('repaired');

      expect(runner.run).toHaveBeenCalledWith(chatUnit(null, 'user-m'), {
        nowMs: NOW.getTime(),
        touchedSinceMs: since,
      });
    });

    it('rebuilds the dedupe keys ingested since the same point', async () => {
      const since =
        LAST_CHECKED.getTime() - MockMeteringUsageCountersConfig.repairMarginMs;

      await service.refillIfNeeded(NOW);

      expect(ranUnits(runner).find((unit) => unit.kind === 'dedupe')).toEqual({
        kind: 'dedupe',
        fromMs: since,
        toMs: null,
      });
    });

    it('rebuilds no dedupe keys older than the dedupe TTL', async () => {
      countersManager.findPopulationState.mockResolvedValue({
        ...POPULATED,
        checkedAt: new Date(NOW.getTime() - 3 * DEDUPE_TTL_MS),
      });

      await service.refillIfNeeded(NOW);

      expect(ranUnits(runner).find((unit) => unit.kind === 'dedupe')).toEqual({
        kind: 'dedupe',
        fromMs: NOW.getTime() - DEDUPE_TTL_MS,
        toMs: NOW.getTime() - DEDUPE_TTL_MS + HOUR_MS,
      });
    });

    it('records the new run id without marking a full refill', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.markChecked).toHaveBeenCalledWith('run-b', NOW);
      expect(countersManager.markFullyPopulated).not.toHaveBeenCalled();
    });

    it('clears the progress record once done', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.clearRefillProgress).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a meter window changed', () => {
    beforeEach(() => {
      countersManager.findMeterWindowFingerprints.mockResolvedValue(
        new Map([['chat', '{"kind":"sliding","durationMs":3600000}']])
      );
    });

    it('rebuilds only that meter for all subjects', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([
        CHAT,
        { clientId: 'vpn', slug: 'steady' },
      ]);
      countersManager.findMeterWindowFingerprints.mockResolvedValue(
        new Map([
          ['chat', '{"kind":"sliding","durationMs":3600000}'],
          ['steady', MONTHLY_FINGERPRINT],
        ])
      );

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('meters-rebuilt');

      expect(ranUnits(runner)).toEqual([
        chatUnit(null, 'user-m'),
        chatUnit('user-m', null),
      ]);
    });

    it('does not rebuild dedupe keys', async () => {
      await service.refillIfNeeded(NOW);

      expect(ranKinds(runner)).not.toContain('dedupe');
    });

    it('does not record progress', async () => {
      await service.refillIfNeeded(NOW);

      expect(countersManager.recordRefillProgress).not.toHaveBeenCalled();
    });

    it('records the new fingerprint', async () => {
      await service.refillIfNeeded(NOW);

      expect(
        countersManager.recordMeterWindowFingerprints
      ).toHaveBeenCalledWith(new Map([['chat', MONTHLY_FINGERPRINT]]));
    });

    it('rebuilds a meter whose lookup failed during the last refill', async () => {
      countersManager.findMeterWindowFingerprints.mockResolvedValue(
        new Map([['chat', 'unavailable']])
      );

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('meters-rebuilt');
    });
  });

  describe('when a meter is seen for the first time', () => {
    beforeEach(() => {
      countersManager.findMeterWindowFingerprints.mockResolvedValue(
        new Map([['chat', null]])
      );
    });

    it('does not rebuild it or pause ingest', async () => {
      await expect(service.refillIfNeeded(NOW)).resolves.toBe('checked');

      expect(runner.run).not.toHaveBeenCalled();
      expect(countersManager.pauseIngest).not.toHaveBeenCalled();
    });

    it('records its fingerprint', async () => {
      await service.refillIfNeeded(NOW);

      expect(
        countersManager.recordMeterWindowFingerprints
      ).toHaveBeenCalledWith(new Map([['chat', MONTHLY_FINGERPRINT]]));
    });
  });

  describe('when a meter lookup fails', () => {
    beforeEach(() => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([CHAT, BROKEN]);
      meteringConfigurationManager.getMeterBySlug.mockImplementation(
        (slug: string) =>
          slug === BROKEN.slug
            ? Promise.reject(new Error('invalid meter'))
            : Promise.resolve(StrapiMeterFactory({ slug, window: MONTHLY }))
      );
    });

    it('counts the failure for that meter', async () => {
      await service.refillIfNeeded(NOW);

      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.refill.meter_error',
        { slug: 'broken' }
      );
    });

    describe('while Redis is not populated', () => {
      beforeEach(() => {
        countersManager.findPopulationState.mockResolvedValue(EMPTY);
      });

      it('refills the other meters and marks Redis fully populated', async () => {
        await expect(service.refillIfNeeded(NOW)).resolves.toBe('refilled');

        expect(
          ranUnits(runner).filter((unit) => unit.kind === 'counters')
        ).toEqual([chatUnit(null, 'user-m'), chatUnit('user-m', null)]);
        expect(countersManager.markFullyPopulated).toHaveBeenCalledWith(
          RUN_ID,
          NOW
        );
      });

      it('records the failed meter as unavailable so a later run rebuilds it', async () => {
        await service.refillIfNeeded(NOW);

        expect(
          countersManager.recordMeterWindowFingerprints
        ).toHaveBeenCalledWith(
          new Map([
            ['broken', 'unavailable'],
            ['chat', MONTHLY_FINGERPRINT],
          ])
        );
      });
    });

    it('records the failed meter as unavailable after a repair', async () => {
      countersManager.findRedisRunId.mockResolvedValue('run-b');

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('repaired');

      expect(
        countersManager.recordMeterWindowFingerprints
      ).toHaveBeenCalledWith(new Map([['broken', 'unavailable']]));
    });

    it('leaves the failed meter fingerprint as it is while Redis is fully populated', async () => {
      countersManager.findMeterWindowFingerprints.mockResolvedValue(
        new Map([['chat', MONTHLY_FINGERPRINT]])
      );

      await expect(service.refillIfNeeded(NOW)).resolves.toBe('checked');

      const recordedSlugs =
        countersManager.recordMeterWindowFingerprints.mock.calls.flatMap(
          ([fingerprints]) => Array.from(fingerprints.keys())
        );
      expect(recordedSlugs).not.toContain('broken');
    });
  });

  it('looks for meters active within what a sweep would read back', async () => {
    await service.refillIfNeeded(NOW);

    expect(meteringSweepManager.findActiveMeters).toHaveBeenCalledWith({
      ingestedSince: new Date(
        NOW.getTime() -
          MockMeteringSweepConfig.lookbackMs -
          MockMeteringSweepConfig.watermarkLagMs
      ),
    });
  });

  it('propagates a failure to read the Redis run id', async () => {
    countersManager.findRedisRunId.mockRejectedValue(new Error('NOPERM'));

    await expect(service.refillIfNeeded(NOW)).rejects.toThrow('NOPERM');
  });
});
