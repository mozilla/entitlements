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

import { MeteringRefillSchedulerService } from './metering-refill-scheduler.service';
import { MeteringRefillSchedulerConfig } from './metering-scheduler.config';
import { MeteringSchedulerService } from './metering-scheduler.service';
import { UsageRefillService } from './usage-refill.service';

jest.mock('@nestjs/schedule', () =>
  jest
    .requireActual('../testing')
    .withSentryCronWrapper(jest.requireActual('@nestjs/schedule'))
);

const OTHER_INSTANCE = 'other-instance';
const HELD_MS = 60_000;
const NEVER_DURING_TESTS: MeteringRefillSchedulerConfig = {
  cron: '0 0 1 1 *',
};

describe('MeteringRefillSchedulerService', () => {
  let moduleRef: TestingModule;
  let service: MeteringRefillSchedulerService;
  let store: InMemoryLockStore;
  let refillService: jest.Mocked<Pick<UsageRefillService, 'refillIfNeeded'>>;
  let statsd: jest.Mocked<Pick<StatsD, 'increment'>>;
  let logger: jest.Mocked<
    Pick<LoggerService, 'error' | 'log' | 'warn' | 'debug'>
  >;

  async function start(
    config: MeteringRefillSchedulerConfig = NEVER_DURING_TESTS
  ): Promise<void> {
    moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot(), LocksModule.forRoot()],
      providers: [
        MeteringRefillSchedulerService,
        MeteringSchedulerService,
        { provide: MeteringRefillSchedulerConfig, useValue: config },
        { provide: UsageRefillService, useValue: refillService },
        { provide: StatsDService, useValue: statsd },
        { provide: Logger, useValue: logger },
      ],
    }).compile();
    moduleRef.get(LocksStorage).registerSource(store);
    await moduleRef.init();
    service = moduleRef.get(MeteringRefillSchedulerService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    store = new InMemoryLockStore();
    refillService = { refillIfNeeded: jest.fn().mockResolvedValue('checked') };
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
    const CONFIGURED: MeteringRefillSchedulerConfig = { cron: '0 0 1 2 *' };

    beforeEach(async () => {
      await start(CONFIGURED);
    });

    it('schedules the refill job on its configured cron', () => {
      const registry = moduleRef.get(SchedulerRegistry);

      expect(registry.getCronJob('refill').cronTime.source).toBe(
        CONFIGURED.cron
      );
    });

    it('starts the refill job', () => {
      const registry = moduleRef.get(SchedulerRegistry);

      expect(registry.getCronJob('refill').isActive).toBe(true);
    });
  });

  describe('refill', () => {
    beforeEach(async () => {
      await start();
    });

    it('refills the usage counters if needed', async () => {
      await service.refill();

      expect(refillService.refillIfNeeded).toHaveBeenCalledTimes(1);
    });

    it('logs the refill outcome', async () => {
      refillService.refillIfNeeded.mockResolvedValue('refilled');

      await service.refill();

      expect(logger.log).toHaveBeenCalledWith(
        'Usage refill outcome: refilled',
        'UsageRefill'
      );
    });

    it('counts a finished refill as ok', async () => {
      await service.refill();

      expect(statsd.increment).toHaveBeenCalledWith('metering.scheduler.run', {
        job: 'refill',
        outcome: 'ok',
      });
    });

    it('releases the refill run lock after the run', async () => {
      await service.refill();

      expect(store.peek('refill')).toBeUndefined();
    });

    it('keeps the refill lease after the run', async () => {
      await service.refill();

      expect(store.peek('refill:owner')).toEqual({
        owner: expect.any(String),
        fencingToken: 1,
        expiresAt: expect.any(Number),
      });
    });

    describe('when the refill throws', () => {
      const failure = new Error('Redis unavailable');

      beforeEach(() => {
        refillService.refillIfNeeded.mockRejectedValue(failure);
      });

      it('rethrows the error', async () => {
        await expect(service.refill()).rejects.toBe(failure);
      });

      it('counts the run as an error', async () => {
        await service.refill().catch(() => undefined);

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.run',
          { job: 'refill', outcome: 'error' }
        );
      });

      it('releases the refill run lock', async () => {
        await service.refill().catch(() => undefined);

        expect(store.peek('refill')).toBeUndefined();
      });
    });

    describe('when another instance owns the refill', () => {
      beforeEach(async () => {
        await store.acquire('refill:owner', OTHER_INSTANCE, HELD_MS);
      });

      it('does not refill the usage counters', async () => {
        await service.refill();

        expect(refillService.refillIfNeeded).not.toHaveBeenCalled();
      });

      it('counts the run as skipped', async () => {
        await service.refill();

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.skipped',
          { job: 'refill', reason: 'ownership-unavailable' }
        );
      });
    });

    describe('when a refill is still running on another instance', () => {
      beforeEach(async () => {
        await store.acquire('refill', OTHER_INSTANCE, HELD_MS);
      });

      it('does not refill the usage counters', async () => {
        await service.refill();

        expect(refillService.refillIfNeeded).not.toHaveBeenCalled();
      });

      it('counts the run as skipped', async () => {
        await service.refill();

        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.scheduler.skipped',
          { job: 'refill', reason: 'run-lock-unavailable' }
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
        await expect(service.refill()).rejects.toThrow(
          'the lock store failed (ECONNREFUSED)'
        );
      });

      it('does not refill the usage counters', async () => {
        await service.refill().catch(() => undefined);

        expect(refillService.refillIfNeeded).not.toHaveBeenCalled();
      });
    });
  });
});
