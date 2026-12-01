/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Provider } from '@nestjs/common';

import { MeteringUsageCountersConfig } from './metering-usage-counters.config';
import { UsageRefillManager, type RefillCounts } from './usage-refill.manager';
import { UsageRefillWorkerPool } from './usage-refill.workers';
import type { RefillContext, RefillUnit } from './utils/refillUnits';

export interface UsageRefillRunner {
  run(unit: RefillUnit, context: RefillContext): Promise<RefillCounts>;
}

export const UsageRefillRunnerToken = Symbol('USAGE_REFILL_RUNNER');

function inProcessRunner(
  usageRefillManager: UsageRefillManager
): UsageRefillRunner {
  return {
    run: (unit, context) => usageRefillManager.refillUnit(unit, context),
  };
}

export const InProcessUsageRefillRunnerProvider: Provider<UsageRefillRunner> = {
  provide: UsageRefillRunnerToken,
  useFactory: inProcessRunner,
  inject: [UsageRefillManager],
};

export function usageRefillRunnerProvider(
  workerScriptPath: string
): Provider<UsageRefillRunner> {
  return {
    provide: UsageRefillRunnerToken,
    useFactory: (
      usageCountersConfig: MeteringUsageCountersConfig,
      usageRefillManager: UsageRefillManager
    ): UsageRefillRunner =>
      usageCountersConfig.refillWorkers > 0
        ? new UsageRefillWorkerPool(
            workerScriptPath,
            usageCountersConfig.refillWorkers
          )
        : inProcessRunner(usageRefillManager),
    inject: [MeteringUsageCountersConfig, UsageRefillManager],
  };
}
