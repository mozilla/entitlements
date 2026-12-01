/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { NestFactory } from '@nestjs/core';

import {
  UsageRefillManager,
  runUsageRefillWorker,
} from '@entitlements/metering';

import { WorkerModule } from './worker.module';

runUsageRefillWorker(async () => {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn'],
  });
  return { usageRefillManager: app.get(UsageRefillManager) };
});
