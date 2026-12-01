/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  type LoggerService,
} from '@nestjs/common';
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';

import { MeteringRefillSchedulerConfig } from './metering-scheduler.config';
import {
  MeteringSchedulerService,
  SCHEDULED_AT_BOOTSTRAP,
} from './metering-scheduler.service';
import { UsageRefillService } from './usage-refill.service';

@Injectable()
export class MeteringRefillSchedulerService implements OnApplicationBootstrap {
  constructor(
    private readonly meteringRefillSchedulerConfig: MeteringRefillSchedulerConfig,
    private readonly meteringSchedulerService: MeteringSchedulerService,
    private readonly usageRefillService: UsageRefillService,
    @Inject(Logger) private readonly logger: LoggerService
  ) {}

  onApplicationBootstrap(): void {
    this.meteringSchedulerService.schedule(
      'refill',
      this.meteringRefillSchedulerConfig.cron
    );
  }

  @OnOneInstance({ key: 'refill' })
  @WithoutOverlapping()
  @Cron(SCHEDULED_AT_BOOTSTRAP, {
    name: 'refill',
    waitForCompletion: true,
    disabled: true,
  })
  async refill(): Promise<void> {
    await this.meteringSchedulerService.run('refill', async () => {
      const outcome = await this.usageRefillService.refillIfNeeded();
      this.logger.log(`Usage refill outcome: ${outcome}`, 'UsageRefill');
      return 'ok';
    });
  }
}
