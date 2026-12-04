/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PubSub } from '@google-cloud/pubsub';
import { Logger, type LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Registry } from '@prometheus-io/client';

import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';
import { PrometheusRegistry } from '@entitlements/shared/metrics/prometheus';

import {
  MockMeteringPubSubConfig,
  MeteringPubSubConfig,
} from './metering-pubsub.config';
import { MeteringPublisherManager } from './metering-publisher.manager';
import { PublishError } from './metering.error';
import { UsageMetrics } from './usage.metrics';
import type { MeteringWireEvent } from './metering.schema';
import { MeteringPubSubClient } from './metering-pubsub.provider';
import { metricValues } from '../testing';

const EVENT: MeteringWireEvent = {
  id: 'event-1',
  clientId: 'vpn',
  slug: 'tokens',
  subject: 'user-1',
  amount: 5,
  timestamp: '2026-05-07T15:23:45.123Z',
};

describe('MeteringPublisherManager', () => {
  let manager: MeteringPublisherManager;
  let publishMessage: jest.Mock;
  let topic: jest.Mock;
  let statsd: jest.Mocked<Pick<StatsD, 'increment'>>;
  let logger: jest.Mocked<Pick<LoggerService, 'warn'>>;
  let registry: Registry;

  beforeEach(async () => {
    registry = new Registry();
    publishMessage = jest.fn().mockResolvedValue('message-id');
    topic = jest.fn().mockReturnValue({ publishMessage });
    statsd = { increment: jest.fn() };
    logger = { warn: jest.fn() };

    const pubsub: Pick<PubSub, 'topic'> = { topic };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeteringPublisherManager,
        { provide: MeteringPubSubConfig, useValue: MockMeteringPubSubConfig },
        { provide: MeteringPubSubClient, useValue: pubsub },
        { provide: StatsDService, useValue: statsd },
        { provide: Logger, useValue: logger },
        { provide: PrometheusRegistry, useValue: registry },
        UsageMetrics,
      ],
    }).compile();

    manager = moduleRef.get(MeteringPublisherManager);
  });

  it('configures publisher batching from config', () => {
    expect(topic).toHaveBeenCalledWith(
      MockMeteringPubSubConfig.topicName,
      expect.objectContaining({
        batching: {
          maxMessages: MockMeteringPubSubConfig.publishBatchSize,
          maxMilliseconds: MockMeteringPubSubConfig.publishBatchIntervalMs,
        },
      })
    );
  });

  it('caps how long a publish may block the ingest request', () => {
    expect(topic).toHaveBeenCalledWith(
      MockMeteringPubSubConfig.topicName,
      expect.objectContaining({
        gaxOpts: {
          retry: {
            backoffSettings: expect.objectContaining({
              maxRetryDelayMillis: 500,
              totalTimeoutMillis: 10_000,
            }),
          },
        },
      })
    );
  });

  it('gives each publish attempt 2 seconds before retrying', () => {
    expect(topic).toHaveBeenCalledWith(
      MockMeteringPubSubConfig.topicName,
      expect.objectContaining({
        gaxOpts: {
          retry: {
            backoffSettings: expect.objectContaining({
              initialRpcTimeoutMillis: 2_000,
              rpcTimeoutMultiplier: 1,
              maxRpcTimeoutMillis: 2_000,
            }),
          },
        },
      })
    );
  });

  it('publishes the event as JSON', async () => {
    await manager.publish(EVENT);

    expect(publishMessage).toHaveBeenCalledWith({ json: EVENT });
  });

  it('resolves only once Pub/Sub has accepted the message', async () => {
    let release: (value: string) => void = () => undefined;
    publishMessage.mockReturnValue(
      new Promise<string>((resolve) => {
        release = resolve;
      })
    );
    let settled = false;

    const publishing = manager.publish(EVENT).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release('message-id');
    await publishing;
    expect(settled).toBe(true);
  });

  it('counts a successful publish', async () => {
    await manager.publish(EVENT);

    expect(statsd.increment).toHaveBeenCalledWith(
      'metering.publisher.published'
    );
  });

  it('records a successful publish in Prometheus', async () => {
    await manager.publish(EVENT);

    expect(
      await metricValues(registry, 'metering_publisher_published_total')
    ).toEqual([{ value: 1, labels: {} }]);
  });

  it('does not record a successful publish as an error', async () => {
    await manager.publish(EVENT);

    expect(
      await metricValues(registry, 'metering_publisher_errors_total')
    ).toEqual([{ value: 0, labels: {} }]);
  });

  it('wraps a publish failure in PublishError', async () => {
    publishMessage.mockRejectedValue(new Error('pubsub unavailable'));

    await expect(manager.publish(EVENT)).rejects.toThrow(PublishError);
  });

  it('counts a failed publish', async () => {
    publishMessage.mockRejectedValue(new Error('pubsub unavailable'));

    await expect(manager.publish(EVENT)).rejects.toThrow(PublishError);
    expect(statsd.increment).toHaveBeenCalledWith(
      'metering.publisher.publish_error'
    );
  });

  it('logs the publish failure as a warning', async () => {
    const failure = new Error('4 DEADLINE_EXCEEDED: publish timed out');
    publishMessage.mockRejectedValue(failure);

    await expect(manager.publish(EVENT)).rejects.toThrow(PublishError);
    expect(logger.warn).toHaveBeenCalledWith(failure);
  });

  it('does not log a successful publish', async () => {
    await manager.publish(EVENT);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('records a failed publish in Prometheus', async () => {
    publishMessage.mockRejectedValue(new Error('pubsub unavailable'));

    await manager.publish(EVENT).catch(() => undefined);

    expect(
      await metricValues(registry, 'metering_publisher_errors_total')
    ).toEqual([{ value: 1, labels: {} }]);
  });

  it('wraps a non-Error rejection in PublishError', async () => {
    publishMessage.mockRejectedValue('boom');

    await expect(manager.publish(EVENT)).rejects.toThrow(PublishError);
  });
});
