/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Inject, Injectable, Logger, type LoggerService } from '@nestjs/common';

import {
  MeteringConfigurationManager,
  type MeteringWindow,
} from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import { UsageMetrics } from './usage.metrics';
import { MeteringEventsManager } from './metering-events.manager';
import { MeteringPublisherManager } from './metering-publisher.manager';
import { MeteringSweepManager } from './metering-sweep.manager';
import {
  ClientNotAuthorizedForMeterError,
  TimestampOutOfRangeError,
} from './metering.error';
import type { MeterSubjectKey, WindowUsage } from './metering.types';
import { isClientAuthorizedForMeter } from './utils/isClientAuthorizedForMeter';
import { isTimestampInRange } from './utils/isTimestampInRange';
import {
  type IngestUsageRequest,
  type UsageQueryParams,
  type UsageQueryResponse,
} from './metering.schema';
import { UsageCountersManager } from './usage-counters.manager';
import { UsageGrantsManager } from './usage-grants.manager';
import { WindowAnchorsManager } from './window-anchors.manager';
import { requireMeterBySlug } from './utils/requireMeterBySlug';
import { resolveWindow } from './utils/resolveWindow';
import { dayOf } from './utils/usageBuckets';

@Injectable()
export class UsageService {
  constructor(
    private readonly meteringConfigurationManager: MeteringConfigurationManager,
    private readonly meteringPublisherManager: MeteringPublisherManager,
    private readonly meteringEventsManager: MeteringEventsManager,
    private readonly meteringSweepManager: MeteringSweepManager,
    private readonly usageCountersManager: UsageCountersManager,
    private readonly usageGrantsManager: UsageGrantsManager,
    private readonly windowAnchorsManager: WindowAnchorsManager,
    @Inject(StatsDService) private readonly statsd: StatsD,
    private readonly metrics: UsageMetrics,
    @Inject(Logger) private readonly logger: LoggerService
  ) {}

  async ingestUsage(
    clientId: string,
    ingestUsageRequest: IngestUsageRequest,
    now: Date = new Date()
  ): Promise<void> {
    if (
      ingestUsageRequest.timestamp !== undefined &&
      !isTimestampInRange(ingestUsageRequest.timestamp, now)
    ) {
      throw new TimestampOutOfRangeError(ingestUsageRequest.timestamp);
    }

    const meter = await requireMeterBySlug(
      this.meteringConfigurationManager,
      ingestUsageRequest.slug
    );
    if (!isClientAuthorizedForMeter(meter, clientId)) {
      throw new ClientNotAuthorizedForMeterError(
        ingestUsageRequest.slug,
        clientId
      );
    }

    await this.meteringPublisherManager.publish({
      id: ingestUsageRequest.id,
      clientId,
      slug: meter.slug,
      subject: ingestUsageRequest.subject,
      amount: ingestUsageRequest.amount,
      timestamp: ingestUsageRequest.timestamp ?? now.toISOString(),
    });
  }

  async queryUsage(
    clientId: string,
    params: UsageQueryParams,
    now: Date = new Date()
  ): Promise<UsageQueryResponse> {
    const meter = await requireMeterBySlug(
      this.meteringConfigurationManager,
      params.slug
    );

    const [{ windowUsage, anchorDate }, grantedAmount] = await Promise.all([
      this.findWindowUsageWithAnchor(
        { clientId, slug: params.slug, subject: params.subject },
        meter.window,
        now
      ),
      this.usageGrantsManager.getActiveGrantedAmount(
        params.subject,
        params.slug,
        now
      ),
    ]);

    return {
      usage: windowUsage.usage,
      limit: meter.limit + grantedAmount,
      grantedAmount,
      unit: meter.unit,
      windowStart: windowUsage.windowStart.toISOString(),
      windowEnd: windowUsage.windowEnd.toISOString(),
      anchorDate: anchorDate ? dayOf(anchorDate) : null,
    };
  }

  private async findWindowUsageWithAnchor(
    key: MeterSubjectKey,
    window: MeteringWindow,
    now: Date
  ): Promise<{ windowUsage: WindowUsage; anchorDate: Date | undefined }> {
    const anchorDate =
      window.kind === 'anchored' ? await this.findAnchorDate(key) : undefined;
    return {
      windowUsage: await this.findWindowUsage(key, window, now, anchorDate),
      anchorDate,
    };
  }

  private async findWindowUsage(
    key: MeterSubjectKey,
    window: MeteringWindow,
    now: Date,
    anchorDate: Date | undefined
  ): Promise<WindowUsage> {
    try {
      const counted = await this.usageCountersManager.findWindowUsage(
        key,
        window,
        now,
        anchorDate
      );
      if (counted) {
        this.statsd.increment('metering.usage.source', { source: 'redis' });
        this.metrics.source.inc({ source: 'redis' });
        return counted;
      }
      this.statsd.increment('metering.usage.source', {
        source: 'clickhouse-not-populated',
      });
      this.metrics.source.inc({ source: 'clickhouse-not-populated' });
    } catch (err) {
      this.statsd.increment('metering.usage.source', {
        source: 'clickhouse-redis-error',
      });
      this.metrics.source.inc({ source: 'clickhouse-redis-error' });
      this.logger.error(err);
    }
    return this.findWindowUsageInClickHouse(key, window, now, anchorDate);
  }

  private async findWindowUsageInClickHouse(
    key: MeterSubjectKey,
    window: MeteringWindow,
    now: Date,
    anchorDate: Date | undefined
  ): Promise<WindowUsage> {
    const sessionStartOrAnchorDate =
      window.kind === 'session' ? await this.findSessionStart(key) : anchorDate;
    const bounds = resolveWindow(window, now, sessionStartOrAnchorDate);
    const usage = await this.meteringEventsManager.sumUsage({
      ...key,
      from: bounds.windowStart,
      to: bounds.windowEnd,
    });
    return { ...bounds, usage };
  }

  private async findSessionStart(
    key: MeterSubjectKey
  ): Promise<Date | undefined> {
    const starts = await this.meteringSweepManager.findSessionStarts(
      { clientId: key.clientId, slug: key.slug, subjects: [key.subject] },
      'usageFallback'
    );
    return starts.get(key.subject);
  }

  private async findAnchorDate(
    key: MeterSubjectKey
  ): Promise<Date | undefined> {
    const anchor = await this.windowAnchorsManager.findAnchor(key);
    return anchor?.anchorDate;
  }
}
