/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PubSub, Topic } from '@google-cloud/pubsub';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';

import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import { UsageMetrics } from './usage.metrics';
import { PublishError } from './metering.error';
import type { MeteringWireEvent } from './metering.schema';
import { MeteringPubSubConfig } from './metering-pubsub.config';
import { MeteringPubSubClient } from './metering-pubsub.provider';
import { toError } from './utils/toError';

const PUBLISH_ATTEMPT_TIMEOUT_MS = 2_000;
const PUBLISH_TIMEOUT_MS = 10_000;

@Injectable()
export class MeteringPublisherManager {
  private readonly topic: Topic;

  constructor(
    meteringPubSubConfig: MeteringPubSubConfig,
    @Inject(MeteringPubSubClient) pubsub: PubSub,
    @Inject(StatsDService) private readonly statsd: StatsD,
    private readonly metrics: UsageMetrics,
    @Inject(Logger) private readonly logger: LoggerService
  ) {
    this.topic = pubsub.topic(meteringPubSubConfig.topicName, {
      batching: {
        maxMessages: meteringPubSubConfig.publishBatchSize,
        maxMilliseconds: meteringPubSubConfig.publishBatchIntervalMs,
      },
      gaxOpts: {
        retry: {
          backoffSettings: {
            initialRetryDelayMillis: 100,
            retryDelayMultiplier: 4,
            maxRetryDelayMillis: 500,
            initialRpcTimeoutMillis: PUBLISH_ATTEMPT_TIMEOUT_MS,
            rpcTimeoutMultiplier: 1,
            maxRpcTimeoutMillis: PUBLISH_ATTEMPT_TIMEOUT_MS,
            totalTimeoutMillis: PUBLISH_TIMEOUT_MS,
          },
        },
      },
    });
  }

  async publish(event: MeteringWireEvent): Promise<void> {
    try {
      await this.topic.publishMessage({ json: event });
      this.statsd.increment('metering.publisher.published');
      this.metrics.published.inc();
    } catch (err) {
      const error = toError(err);
      this.statsd.increment('metering.publisher.publish_error');
      this.metrics.publishErrors.inc();
      this.logger.warn(error);
      throw new PublishError(error);
    }
  }
}
