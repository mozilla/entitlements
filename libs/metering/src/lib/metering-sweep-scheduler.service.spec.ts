/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Logger } from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';
import { InMemoryLockStore, LocksModule, LocksStorage } from '@nestjs/locks';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';

import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import { MeteringSweepSchedulerConfig } from './metering-scheduler.config';
import { MeteringSchedulerService } from './metering-scheduler.service';
import { MeteringSweepSchedulerService } from './metering-sweep-scheduler.service';
import { MeteringSweepService } from './metering-sweep.service';
import type { SweepAllResult } from './metering.types';

jest.mock('@nestjs/schedule', () =>
  jest
    .requireActual('../testing')
    .withSentryCronWrapper(jest.requireActual('@nestjs/schedule'))
);

const SWEEP_RESULT: SweepAllResult = { total: 3, held: 1, failed: 0 };
const OTHER_INSTANCE = 'other-instance';
const HELD_MS = 60_000;
const NEVER_DURING_TESTS: MeteringSweepSchedulerConfig = { cron: '0 0 1 1 *' };

describe('MeteringSweepSchedulerService', () => {
  let moduleRef: TestingModule;
  let service: MeteringSweepSchedulerService;
  let store: InMemoryLockStore;
  let sweepService: jest.Mocked<Pick<MeteringSweepService, 'sweepAll'>>;
  let statsd: jest.Mocked<Pick<StatsD, 'increment'>>;
  let logger: jest.Mocked<
    Pick<LoggerService, 'error' | 'log' | 'warn' | 'debug'>
  >;

  async function start(
    config: MeteringSweepSchedulerConfig = NEVER_DURING_TESTS
  ): Promise<void> {
    moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot(), LocksModule.forRoot()],
      providers: [
        MeteringSweepSchedulerService,
        MeteringSchedulerService,
        { provide: MeteringSweepSchedulerConfig, useValue: config },
        { provide: MeteringSweepService, useValue: sweepService },
        { provide: StatsDService, useValue: statsd },
        { provide: Logger, useValue: logger },
      ],
    }).compile();
    moduleRef.get(LocksStorage).registerSource(store);
    await moduleRef.init();
    service = moduleRef.get(MeteringSweepSchedulerService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    store = new InMemoryLockStore();
    sweepService = { sweepAll: jest.fn().mockResolvedValue(SWEEP_RESULT) };
    statsd = { increment: jest.fn() };
    logger = {
      error: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    };
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  describe('schedule registration', () => {
    const CONFIGURED: MeteringSweepSchedulerConfig = { cron: '0 0 1 2 *' };

    beforeEach(async () => {
      await start(CONFIGURED);
    });

    it('schedules the sweep job on its configured cron', () => {
      const registry = moduleRef.get(SchedulerRegistry);

      expect(registry.getCronJob('sweep').cronTime.source).toBe(
        CONFIGURED.cron
      );
    });

    it('starts the sweep job', () => {
      const registry = moduleRef.get(SchedulerRegistry);

      expect(registry.getCronJob('sweep').isActive).toBe(true);
    });
  });

  describe('sweep', () => {
    beforeEach(async () => {
      await start();
    });

    it('logs a summary of the sweep', async () => {
      await service.sweep();

      expect(logger.log).toHaveBeenCalledWith(
        'Swept 3 meters: 1 held, 0 failed',
        'MeteringScheduler'
      );
    });

    it('counts a sweep with no failures as ok', async () => {
      await service.sweep();

      expect(statsd.increment).toHaveBeenCalledWith('metering.scheduler.run', {
        job: 'sweep',
        outcome: 'ok',
      });
    });

    it('counts a sweep with a failed meter as failed', async () => {
      sweepService.sweepAll.mockResolvedValue({ ...SWEEP_RESULT, failed: 1 });

      await service.sweep();

      expect(statsd.increment).toHaveBeenCalledWith('metering.scheduler.run', {
        job: 'sweep',
        outcome: 'failed',
      });
    });

    it('keeps the sweep lease after the run', async () => {
      await service.sweep();

      expect(store.peek('sweep:owner')).toEqual({
        owner: expect.any(String),
        fencingToken: 1,
        expiresAt: expect.any(Number),
      });
    });

    it('releases the sweep run lock after the run', async () => {
      await service.sweep();

      expect(store.peek('sweep')).toBeUndefined();
    });

    describe('when another instance owns the sweep', () => {
      beforeEach(async () => {
        await store.acquire('sweep:owner', OTHER_INSTANCE, HELD_MS);
      });

      it('does not sweep', async () => {
        await service.sweep();

        expect(sweepService.sweepAll).not.toHaveBeenCalled();
      });

      it('counts the run as skipped', async () => {
        await service.sweep();

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.skipped',
          { job: 'sweep', reason: 'ownership-unavailable' }
        );
      });
    });

    describe('when a sweep is still running on another instance', () => {
      beforeEach(async () => {
        await store.acquire('sweep', OTHER_INSTANCE, HELD_MS);
      });

      it('does not sweep', async () => {
        await service.sweep();

        expect(sweepService.sweepAll).not.toHaveBeenCalled();
      });

      it('counts the run as skipped', async () => {
        await service.sweep();

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.skipped',
          { job: 'sweep', reason: 'run-lock-unavailable' }
        );
      });
    });

    describe('when the lock store fails', () => {
      beforeEach(() => {
        jest
          .spyOn(store, 'acquire')
          .mockRejectedValue(new Error('ECONNREFUSED'));
      });

      it('rejects with the lock store error', async () => {
        await expect(service.sweep()).rejects.toThrow(
          'the lock store failed (ECONNREFUSED)'
        );
      });

      it('does not sweep', async () => {
        await service.sweep().catch(() => undefined);

        expect(sweepService.sweepAll).not.toHaveBeenCalled();
      });
    });

    describe('when the sweep throws', () => {
      const failure = new Error('ClickHouse unavailable');

      beforeEach(() => {
        sweepService.sweepAll.mockRejectedValue(failure);
      });

      it('rethrows the error', async () => {
        await expect(service.sweep()).rejects.toBe(failure);
      });

      it('counts the run as an error', async () => {
        await service.sweep().catch(() => undefined);

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.run',
          { job: 'sweep', outcome: 'error' }
        );
      });

      it('releases the sweep run lock', async () => {
        await service.sweep().catch(() => undefined);

        expect(store.peek('sweep')).toBeUndefined();
      });
    });
  });
});
