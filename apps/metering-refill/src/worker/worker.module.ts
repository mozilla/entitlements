/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Logger, Module } from '@nestjs/common';

import {
  ClickHouseClient,
  ClickHouseRateLimitersProvider,
  MeteringRefillRedisClientProvider,
  UsageCountersManager,
  UsageRefillManager,
  UsageRefillRepository,
} from '@entitlements/metering';
import { StatsDProvider } from '@entitlements/shared/metrics/statsd';

import { RootConfigModule } from '../config/config.module';

@Module({
  imports: [RootConfigModule],
  providers: [
    Logger,
    ClickHouseClient,
    ClickHouseRateLimitersProvider,
    MeteringRefillRedisClientProvider,
    StatsDProvider,
    UsageCountersManager,
    UsageRefillManager,
    UsageRefillRepository,
  ],
})
export class WorkerModule {}
