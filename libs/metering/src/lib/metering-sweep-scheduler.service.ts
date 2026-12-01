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

import { MeteringSweepSchedulerConfig } from './metering-scheduler.config';
import {
  MeteringSchedulerService,
  SCHEDULED_AT_BOOTSTRAP,
} from './metering-scheduler.service';
import { MeteringSweepService } from './metering-sweep.service';

@Injectable()
export class MeteringSweepSchedulerService implements OnApplicationBootstrap {
  constructor(
    private readonly meteringSweepSchedulerConfig: MeteringSweepSchedulerConfig,
    private readonly meteringSchedulerService: MeteringSchedulerService,
    private readonly meteringSweepService: MeteringSweepService,
    @Inject(Logger) private readonly logger: LoggerService
  ) {}

  onApplicationBootstrap(): void {
    this.meteringSchedulerService.schedule(
      'sweep',
      this.meteringSweepSchedulerConfig.cron
    );
  }

  @OnOneInstance({ key: 'sweep' })
  @WithoutOverlapping()
  @Cron(SCHEDULED_AT_BOOTSTRAP, {
    name: 'sweep',
    waitForCompletion: true,
    disabled: true,
  })
  async sweep(): Promise<void> {
    await this.meteringSchedulerService.run('sweep', async () => {
      const result = await this.meteringSweepService.sweepAll();
      this.logger.log(
        `Swept ${result.total} meters: ${result.held} held, ${result.failed} failed`,
        'MeteringScheduler'
      );
      return result.failed > 0 ? 'failed' : 'ok';
    });
  }
}
