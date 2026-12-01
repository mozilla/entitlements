/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Test } from '@nestjs/testing';

import {
  MeteringUsageCountersConfig,
  MockMeteringUsageCountersConfig,
} from './metering-usage-counters.config';
import { UsageRefillManager } from './usage-refill.manager';
import {
  UsageRefillRunnerToken,
  usageRefillRunnerProvider,
  type UsageRefillRunner,
} from './usage-refill.runner';
import { UsageRefillWorkerPool } from './usage-refill.workers';
import type { RefillContext, RefillUnit } from './utils/refillUnits';

const UNIT: RefillUnit = { kind: 'dedupe', fromMs: 0, toMs: null };
const CONTEXT: RefillContext = {
  nowMs: 1_796_000_000_000,
  touchedSinceMs: null,
};

describe('usageRefillRunnerProvider', () => {
  let refillManager: jest.Mocked<Pick<UsageRefillManager, 'refillUnit'>>;

  async function runnerFor(refillWorkers: number): Promise<UsageRefillRunner> {
    const moduleRef = await Test.createTestingModule({
      providers: [
        usageRefillRunnerProvider('/app/dist/apps/metering-refill/worker.js'),
        {
          provide: MeteringUsageCountersConfig,
          useValue: { ...MockMeteringUsageCountersConfig, refillWorkers },
        },
        { provide: UsageRefillManager, useValue: refillManager },
      ],
    }).compile();
    return moduleRef.get(UsageRefillRunnerToken);
  }

  beforeEach(() => {
    refillManager = {
      refillUnit: jest
        .fn()
        .mockResolvedValue({ counters: 1, sessions: 0, dedupeKeys: 2 }),
    };
  });

  it('runs units in this process when no workers are configured', async () => {
    const runner = await runnerFor(0);

    await expect(runner.run(UNIT, CONTEXT)).resolves.toEqual({
      counters: 1,
      sessions: 0,
      dedupeKeys: 2,
    });
    expect(refillManager.refillUnit).toHaveBeenCalledWith(UNIT, CONTEXT);
  });

  it('uses a worker pool when workers are configured', async () => {
    const runner = await runnerFor(4);

    expect(runner).toBeInstanceOf(UsageRefillWorkerPool);
  });
});
