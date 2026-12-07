/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Inject, Injectable, Logger, type LoggerService } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';

import {
  MeteringConfigurationManager,
  type MeterBySlugResultUtil,
  type StrapiMeter,
} from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';

import { MetricsReportMetrics } from './metering-metrics.metrics';
import type {
  MeterKey,
  MetricsReportAllResult,
  MetricsReportOutcome,
  NotifiedSubjectCount,
} from './metering.types';
import { MeteringMetricsManager } from './metering-metrics.manager';
import { MeteringSweepManager } from './metering-sweep.manager';
import { UsageCountersManager } from './usage-counters.manager';
import { resolveWindow } from './utils/resolveWindow';

const meterId = (
  clientId: string | number | undefined,
  slug: string | number | undefined
): string => JSON.stringify([clientId, slug]);

@Injectable()
export class MeteringMetricsService {
  constructor(
    private readonly meteringConfigurationManager: MeteringConfigurationManager,
    private readonly meteringMetricsManager: MeteringMetricsManager,
    private readonly meteringSweepManager: MeteringSweepManager,
    private readonly usageCountersManager: UsageCountersManager,
    @Inject(StatsDService) private readonly statsd: StatsD,
    private readonly metrics: MetricsReportMetrics,
    @Inject(Logger) private readonly logger: LoggerService
  ) {}

  async reportAll(now: Date = new Date()): Promise<MetricsReportAllResult> {
    const startedAt = Date.now();
    const meters = await this.meteringSweepManager.findSweptMeters();

    const failedMeters = new Set<string>();
    for (const meter of meters) {
      try {
        const outcome = await this.report(meter, now);
        this.logMeter(meter, outcome);
      } catch (err) {
        failedMeters.add(meterId(meter.clientId, meter.slug));
        Sentry.withScope((scope) => {
          scope.setTag('clientId', meter.clientId);
          scope.setTag('slug', meter.slug);
          Sentry.captureException(err);
        });
        this.logger.error(err);
      }
    }
    await this.metrics.pruneGauges((labels) =>
      failedMeters.has(meterId(labels['client_id'], labels['slug']))
    );

    this.statsd.timing(
      'metering.metrics_report_all.duration',
      Date.now() - startedAt
    );
    this.metrics.allDuration.observe((Date.now() - startedAt) / 1000);
    return { total: meters.length, failed: failedMeters.size };
  }

  private logMeter(meter: MeterKey, outcome: MetricsReportOutcome): void {
    const label = `${meter.clientId}/${meter.slug}`;
    if (outcome === 'meter-not-configured') {
      this.logger.warn(
        `Meter ${label} is not configured in the CMS and was skipped`
      );
      return;
    }
    this.logger.log(`Reported metrics for ${label}`);
  }

  async report(
    params: MeterKey,
    now: Date = new Date()
  ): Promise<MetricsReportOutcome> {
    const startedAt = Date.now();
    let outcome: MetricsReportOutcome | 'error' = 'error';
    try {
      outcome = await this.runReport(params, now);
      return outcome;
    } finally {
      this.statsd.increment('metering.metrics_report', {
        outcome,
        slug: params.slug,
      });
      this.statsd.timing(
        'metering.metrics_report.duration',
        Date.now() - startedAt,
        { slug: params.slug }
      );
      this.metrics.reports.inc({ outcome, slug: params.slug });
      this.metrics.duration.observe(
        { slug: params.slug },
        (Date.now() - startedAt) / 1000
      );
    }
  }

  private async runReport(
    params: MeterKey,
    now: Date
  ): Promise<MetricsReportOutcome> {
    const meterResult =
      await this.meteringConfigurationManager.getMeterResultUtil(params.slug);
    const meter = meterResult.meters.at(0);
    if (!meter) {
      return 'meter-not-configured';
    }

    const [activeSubjectCountToday, notifiedSubjectCounts] = await Promise.all([
      this.usageCountersManager.findActiveSubjectCount(params, now),
      this.meteringMetricsManager.findNotifiedSubjectCounts({
        ...params,
        from: this.currentWindowStart(meter, now),
        to: now,
        thresholds: this.notifiedThresholds(meterResult, meter),
      }),
    ]);

    this.sendGauges(
      params,
      meter,
      activeSubjectCountToday,
      notifiedSubjectCounts
    );
    return 'reported';
  }

  private notifiedThresholds(
    meterResult: MeterBySlugResultUtil,
    meter: StrapiMeter
  ): number[] {
    if (meter.webhooks.length === 0 || meter.limit <= 0) {
      return [];
    }
    return meterResult
      .getNotificationThresholds()
      .filter((threshold) => threshold > 0);
  }

  private currentWindowStart(meter: StrapiMeter, now: Date): Date {
    if (meter.window.kind === 'session') {
      return new Date(now.getTime() - meter.window.durationMs);
    }
    return resolveWindow(meter.window, now).windowStart;
  }

  private sendGauges(
    params: MeterKey,
    meter: StrapiMeter,
    activeSubjectCountToday: number | undefined,
    notifiedSubjectCounts: NotifiedSubjectCount[]
  ): void {
    const tags = { clientId: params.clientId, slug: params.slug };
    this.statsd.gauge('metering.metrics.meter_limit', meter.limit, {
      ...tags,
      unit: meter.unit,
    });
    if (activeSubjectCountToday !== undefined) {
      this.statsd.gauge(
        'metering.metrics.active_subjects_today',
        activeSubjectCountToday,
        tags
      );
    }
    const labels = { client_id: params.clientId, slug: params.slug };
    const { series } = this.metrics;
    series.set(
      this.metrics.meterLimit,
      { ...labels, unit: meter.unit },
      meter.limit
    );
    if (activeSubjectCountToday !== undefined) {
      series.set(
        this.metrics.activeSubjectsToday,
        labels,
        activeSubjectCountToday
      );
    }
    for (const { threshold, subjectCount } of notifiedSubjectCounts) {
      this.statsd.gauge('metering.metrics.notified_subjects', subjectCount, {
        ...tags,
        threshold: String(threshold),
      });
      series.set(
        this.metrics.notifiedSubjects,
        { ...labels, threshold: String(threshold) },
        subjectCount
      );
    }
  }
}
