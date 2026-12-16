/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Logger } from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Registry } from '@prometheus-io/client';

import {
  MeterBySlugResultUtil,
  MeteringConfigurationManager,
  StrapiMeterRawFactory,
} from '@entitlements/shared/cms';
import type { StrapiMeterRaw } from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';
import { PrometheusRegistry } from '@entitlements/shared/metrics/prometheus';

import { ClickHouseError, UsageCountersError } from './metering.error';
import { MeteringMetricsManager } from './metering-metrics.manager';
import { MeteringMetricsService } from './metering-metrics.service';
import { MeteringSweepManager } from './metering-sweep.manager';
import { MetricsReportMetrics } from './metering-metrics.metrics';
import { UsageCountersManager } from './usage-counters.manager';
import { metricValues } from '../testing';

const CLIENT_ID = 'vpn';
const SLUG = 'tokens';
const NOW = new Date('2026-05-15T12:00:00.000Z');
const TAGS = { clientId: CLIENT_ID, slug: SLUG };

describe('MeteringMetricsService', () => {
  let service: MeteringMetricsService;
  let meteringConfigurationManager: jest.Mocked<
    Pick<MeteringConfigurationManager, 'getMeterResultUtil'>
  >;
  let meteringMetricsManager: jest.Mocked<
    Pick<MeteringMetricsManager, 'findNotifiedSubjectCounts'>
  >;
  let meteringSweepManager: jest.Mocked<
    Pick<MeteringSweepManager, 'findSweptMeters'>
  >;
  let usageCountersManager: jest.Mocked<
    Pick<UsageCountersManager, 'findActiveSubjectCount'>
  >;
  let statsd: jest.Mocked<Pick<StatsD, 'increment' | 'timing' | 'gauge'>>;
  let registry: Registry;
  let logger: jest.Mocked<Pick<LoggerService, 'error' | 'log' | 'warn'>>;

  function utilFor(raw: StrapiMeterRaw): MeterBySlugResultUtil {
    return new MeterBySlugResultUtil({ meters: [raw] }, raw.slug);
  }

  function meter(override: Partial<StrapiMeterRaw> = {}): StrapiMeterRaw {
    return StrapiMeterRawFactory({
      slug: SLUG,
      limit: 100,
      unit: 'tokens',
      windowKind: 'calendar',
      windowPeriod: 'monthly',
      notificationThresholds: '80, 100',
      ...override,
    });
  }

  function gaugesNamed(name: string) {
    return statsd.gauge.mock.calls.filter(([metric]) => metric === name);
  }

  async function histogramCount(name: string) {
    return (await metricValues(registry, name)).find(
      ({ metricName }) => metricName === `${name}_count`
    );
  }

  const params = { clientId: CLIENT_ID, slug: SLUG };
  const LABELS = { client_id: CLIENT_ID, slug: SLUG };

  beforeEach(async () => {
    registry = new Registry();
    meteringConfigurationManager = {
      getMeterResultUtil: jest.fn().mockResolvedValue(utilFor(meter())),
    };
    meteringMetricsManager = {
      findNotifiedSubjectCounts: jest.fn().mockResolvedValue([
        { threshold: 80, subjectCount: 12 },
        { threshold: 100, subjectCount: 3 },
      ]),
    };
    meteringSweepManager = {
      findSweptMeters: jest.fn().mockResolvedValue([]),
    };
    usageCountersManager = {
      findActiveSubjectCount: jest.fn().mockResolvedValue(42),
    };
    statsd = { increment: jest.fn(), timing: jest.fn(), gauge: jest.fn() };
    logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeteringMetricsService,
        {
          provide: MeteringConfigurationManager,
          useValue: meteringConfigurationManager,
        },
        { provide: MeteringMetricsManager, useValue: meteringMetricsManager },
        { provide: MeteringSweepManager, useValue: meteringSweepManager },
        { provide: UsageCountersManager, useValue: usageCountersManager },
        { provide: StatsDService, useValue: statsd },
        { provide: PrometheusRegistry, useValue: registry },
        MetricsReportMetrics,
        { provide: Logger, useValue: logger },
      ],
    }).compile();

    service = moduleRef.get(MeteringMetricsService);
  });

  describe('subjects today', () => {
    it('counts the active subjects of the meter as of now', async () => {
      await service.report(params, NOW);

      expect(usageCountersManager.findActiveSubjectCount).toHaveBeenCalledWith(
        params,
        NOW
      );
    });
  });

  describe('subjects notified', () => {
    it('counts the notifications sent since the start of the calendar window', async () => {
      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith({
        clientId: CLIENT_ID,
        slug: SLUG,
        from: new Date('2026-05-01T00:00:00.000Z'),
        to: NOW,
        thresholds: [80, 100],
      });
    });

    it('counts the notifications sent within a sliding window that includes the current hour', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            windowKind: 'sliding',
            windowPeriod: null,
            windowDurationMinutes: 120,
          })
        )
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          from: new Date('2026-05-15T11:00:00.000Z'),
          to: NOW,
        })
      );
    });

    it('counts the notifications sent within one session length', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            windowKind: 'session',
            windowPeriod: null,
            windowDurationMinutes: 30,
          })
        )
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          from: new Date('2026-05-15T11:30:00.000Z'),
          to: NOW,
        })
      );
    });

    it('counts the notifications sent since UTC midnight one month ago for an anchored meter', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            windowKind: 'anchored',
            windowPeriod: null,
            windowDurationMinutes: null,
          })
        )
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          from: new Date('2026-04-15T00:00:00.000Z'),
          to: NOW,
        })
      );
    });

    it('leaves out a zero threshold', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ notificationThresholds: '0, 80' }))
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(expect.objectContaining({ thresholds: [80] }));
    });

    it('counts no thresholds for a meter without webhooks, since the sweep never notifies it', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ webhooks: [] }))
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(expect.objectContaining({ thresholds: [] }));
    });

    it('counts no thresholds for a meter with a non-positive limit, since the sweep never notifies it', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ limit: 0 }))
      );

      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).toHaveBeenCalledWith(expect.objectContaining({ thresholds: [] }));
    });
  });

  describe('meter not configured', () => {
    beforeEach(() => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );
    });

    it('reports meter-not-configured for an unknown slug', async () => {
      await expect(service.report(params, NOW)).resolves.toBe(
        'meter-not-configured'
      );
    });

    it('does not query ClickHouse', async () => {
      await service.report(params, NOW);

      expect(
        meteringMetricsManager.findNotifiedSubjectCounts
      ).not.toHaveBeenCalled();
    });

    it('does not query Redis', async () => {
      await service.report(params, NOW);

      expect(
        usageCountersManager.findActiveSubjectCount
      ).not.toHaveBeenCalled();
    });

    it('sends no gauges', async () => {
      await service.report(params, NOW);

      expect(statsd.gauge).not.toHaveBeenCalled();
    });

    it('sets no Prometheus gauges', async () => {
      await service.report(params, NOW);

      expect(await metricValues(registry, 'metering_meter_limit')).toEqual([]);
    });
  });

  describe('gauges', () => {
    it('reports the meter limit tagged with its unit', async () => {
      await service.report(params, NOW);

      expect(gaugesNamed('metering.metrics.meter_limit')).toEqual([
        ['metering.metrics.meter_limit', 100, { ...TAGS, unit: 'tokens' }],
      ]);
    });

    it('reports how many subjects have usage today', async () => {
      await service.report(params, NOW);

      expect(gaugesNamed('metering.metrics.active_subjects_today')).toEqual([
        ['metering.metrics.active_subjects_today', 42, TAGS],
      ]);
    });

    it('reports how many subjects were notified at each threshold', async () => {
      await service.report(params, NOW);

      expect(gaugesNamed('metering.metrics.notified_subjects')).toEqual([
        [
          'metering.metrics.notified_subjects',
          12,
          { ...TAGS, threshold: '80' },
        ],
        [
          'metering.metrics.notified_subjects',
          3,
          { ...TAGS, threshold: '100' },
        ],
      ]);
    });

    it('sets the meter limit gauge labelled with its unit in Prometheus', async () => {
      await service.report(params, NOW);

      expect(await metricValues(registry, 'metering_meter_limit')).toEqual([
        { value: 100, labels: { ...LABELS, unit: 'tokens' } },
      ]);
    });

    it('sets the active-subjects-today gauge in Prometheus', async () => {
      await service.report(params, NOW);

      expect(
        await metricValues(registry, 'metering_active_subjects_today')
      ).toEqual([{ value: 42, labels: LABELS }]);
    });

    it('sends no active-subjects-today gauge while Redis is not fully populated', async () => {
      usageCountersManager.findActiveSubjectCount.mockResolvedValue(undefined);

      await service.report(params, NOW);

      expect(gaugesNamed('metering.metrics.active_subjects_today')).toEqual([]);
    });

    it('sets no active-subjects-today gauge in Prometheus while Redis is not fully populated', async () => {
      usageCountersManager.findActiveSubjectCount.mockResolvedValue(undefined);

      await service.report(params, NOW);

      expect(
        await metricValues(registry, 'metering_active_subjects_today')
      ).toEqual([]);
    });

    it('still reports the meter limit while Redis is not fully populated', async () => {
      usageCountersManager.findActiveSubjectCount.mockResolvedValue(undefined);

      await service.report(params, NOW);

      expect(gaugesNamed('metering.metrics.meter_limit')).toEqual([
        ['metering.metrics.meter_limit', 100, { ...TAGS, unit: 'tokens' }],
      ]);
    });

    it('sets the notified-subjects gauge for each threshold in Prometheus', async () => {
      await service.report(params, NOW);

      expect(
        await metricValues(registry, 'metering_notified_subjects')
      ).toEqual([
        { value: 12, labels: { ...LABELS, threshold: '80' } },
        { value: 3, labels: { ...LABELS, threshold: '100' } },
      ]);
    });

    it('keeps the gauges of two clients that share a slug apart', async () => {
      await service.report(params, NOW);
      await service.report({ clientId: 'relay', slug: SLUG }, NOW);

      expect(gaugesNamed('metering.metrics.meter_limit')).toEqual([
        ['metering.metrics.meter_limit', 100, { ...TAGS, unit: 'tokens' }],
        [
          'metering.metrics.meter_limit',
          100,
          { clientId: 'relay', slug: SLUG, unit: 'tokens' },
        ],
      ]);
    });

    it('keeps the Prometheus gauges of two clients that share a slug apart', async () => {
      await service.report(params, NOW);
      await service.report({ clientId: 'relay', slug: SLUG }, NOW);

      expect(await metricValues(registry, 'metering_meter_limit')).toEqual([
        { value: 100, labels: { ...LABELS, unit: 'tokens' } },
        {
          value: 100,
          labels: { client_id: 'relay', slug: SLUG, unit: 'tokens' },
        },
      ]);
    });
  });

  describe('outcome metric', () => {
    it('counts a reported meter by slug', async () => {
      await service.report(params, NOW);

      expect(statsd.increment).toHaveBeenCalledWith('metering.metrics_report', {
        outcome: 'reported',
        slug: SLUG,
      });
    });

    it('records a reported meter by slug in Prometheus', async () => {
      await service.report(params, NOW);

      expect(
        await metricValues(registry, 'metering_metrics_report_total')
      ).toEqual([{ value: 1, labels: { outcome: 'reported', slug: SLUG } }]);
    });

    it('counts a meter that is not configured', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );

      await service.report(params, NOW);

      expect(statsd.increment).toHaveBeenCalledWith('metering.metrics_report', {
        outcome: 'meter-not-configured',
        slug: SLUG,
      });
    });

    it('records a meter that is not configured in Prometheus', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );

      await service.report(params, NOW);

      expect(
        await metricValues(registry, 'metering_metrics_report_total')
      ).toEqual([
        { value: 1, labels: { outcome: 'meter-not-configured', slug: SLUG } },
      ]);
    });

    it('rethrows when a ClickHouse query fails', async () => {
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await expect(service.report(params, NOW)).rejects.toThrow(
        ClickHouseError
      );
    });

    it('counts an error outcome when a ClickHouse query fails', async () => {
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(statsd.increment).toHaveBeenCalledWith('metering.metrics_report', {
        outcome: 'error',
        slug: SLUG,
      });
    });

    it('records an error outcome in Prometheus when a ClickHouse query fails', async () => {
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(
        await metricValues(registry, 'metering_metrics_report_total')
      ).toEqual([{ value: 1, labels: { outcome: 'error', slug: SLUG } }]);
    });

    it('rethrows when the active subjects count fails', async () => {
      usageCountersManager.findActiveSubjectCount.mockRejectedValue(
        new UsageCountersError('findActiveSubjectCount', new Error('down'))
      );

      await expect(service.report(params, NOW)).rejects.toThrow(
        UsageCountersError
      );
    });

    it('counts an error outcome when the active subjects count fails', async () => {
      usageCountersManager.findActiveSubjectCount.mockRejectedValue(
        new UsageCountersError('findActiveSubjectCount', new Error('down'))
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(statsd.increment).toHaveBeenCalledWith('metering.metrics_report', {
        outcome: 'error',
        slug: SLUG,
      });
    });

    it('rethrows when the meter lookup fails', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockRejectedValue(
        new Error('strapi unavailable')
      );

      await expect(service.report(params, NOW)).rejects.toThrow(
        'strapi unavailable'
      );
    });

    it('counts an error outcome when the meter lookup fails', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockRejectedValue(
        new Error('strapi unavailable')
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(statsd.increment).toHaveBeenCalledWith('metering.metrics_report', {
        outcome: 'error',
        slug: SLUG,
      });
    });

    it('records how long the meter took, tagged by slug', async () => {
      await service.report(params, NOW);

      expect(statsd.timing).toHaveBeenCalledWith(
        'metering.metrics_report.duration',
        expect.any(Number),
        { slug: SLUG }
      );
    });

    it('records the duration of a meter that failed', async () => {
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(statsd.timing).toHaveBeenCalledWith(
        'metering.metrics_report.duration',
        expect.any(Number),
        { slug: SLUG }
      );
    });

    it('times the meter by slug in Prometheus', async () => {
      await service.report(params, NOW);

      expect(
        await histogramCount('metering_metrics_report_duration_seconds')
      ).toEqual({
        metricName: 'metering_metrics_report_duration_seconds_count',
        value: 1,
        labels: { slug: SLUG },
      });
    });

    it('times a meter that failed in Prometheus', async () => {
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await service.report(params, NOW).catch(() => undefined);

      expect(
        await histogramCount('metering_metrics_report_duration_seconds')
      ).toEqual({
        metricName: 'metering_metrics_report_duration_seconds_count',
        value: 1,
        labels: { slug: SLUG },
      });
    });
  });

  describe('reportAll', () => {
    it('reports every swept meter', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([
        params,
        { clientId: 'relay', slug: 'bandwidth' },
      ]);

      await service.reportAll(NOW);

      const reported =
        meteringMetricsManager.findNotifiedSubjectCounts.mock.calls.map(
          ([countParams]) => [countParams.clientId, countParams.slug]
        );
      expect(reported).toEqual([
        [CLIENT_ID, SLUG],
        ['relay', 'bandwidth'],
      ]);
    });

    it('logs one line per reported meter', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([params]);

      await service.reportAll(NOW);

      expect(logger.log).toHaveBeenCalledWith(
        `Reported metrics for ${CLIENT_ID}/${SLUG}`
      );
    });

    it('warns about a meter that is no longer configured in the CMS', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([params]);
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );

      await service.reportAll(NOW);

      expect(logger.warn).toHaveBeenCalledWith(
        `Meter ${CLIENT_ID}/${SLUG} is not configured in the CMS and was skipped`
      );
    });

    it('counts a meter whose lookup failed as failed', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([params]);
      meteringConfigurationManager.getMeterResultUtil.mockRejectedValue(
        new Error('strapi unavailable')
      );

      await expect(service.reportAll(NOW)).resolves.toEqual({
        total: 1,
        failed: 1,
      });
    });

    describe('when one meter throws', () => {
      beforeEach(() => {
        meteringSweepManager.findSweptMeters.mockResolvedValue([
          params,
          { clientId: 'relay', slug: SLUG },
        ]);
        meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValueOnce(
          new ClickHouseError('query', new Error('down'))
        );
      });

      it('keeps reporting the next meter', async () => {
        await service.reportAll(NOW);

        expect(gaugesNamed('metering.metrics.meter_limit')).toEqual([
          [
            'metering.metrics.meter_limit',
            100,
            { clientId: 'relay', slug: SLUG, unit: 'tokens' },
          ],
        ]);
      });

      it('counts the meter as failed', async () => {
        await expect(service.reportAll(NOW)).resolves.toEqual({
          total: 2,
          failed: 1,
        });
      });

      it('logs the error', async () => {
        await service.reportAll(NOW);

        expect(logger.error).toHaveBeenCalledWith(expect.any(ClickHouseError));
      });
    });

    it('records how long the run took', async () => {
      await service.reportAll(NOW);

      expect(statsd.timing).toHaveBeenCalledWith(
        'metering.metrics_report_all.duration',
        expect.any(Number)
      );
    });

    it('times the run in Prometheus', async () => {
      await service.reportAll(NOW);

      expect(
        await histogramCount('metering_metrics_report_all_duration_seconds')
      ).toEqual({
        metricName: 'metering_metrics_report_all_duration_seconds_count',
        value: 1,
        labels: {},
      });
    });

    describe('when a threshold is no longer reported', () => {
      beforeEach(async () => {
        meteringSweepManager.findSweptMeters.mockResolvedValue([params]);
        await service.reportAll(NOW);
        meteringMetricsManager.findNotifiedSubjectCounts.mockResolvedValue([
          { threshold: 80, subjectCount: 15 },
        ]);
        await service.reportAll(NOW);
      });

      it('drops the gauge left over from the previous pass', async () => {
        expect(
          await metricValues(registry, 'metering_notified_subjects')
        ).toEqual([{ value: 15, labels: { ...LABELS, threshold: '80' } }]);
      });
    });

    it('drops the gauges of a meter that is no longer swept', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValueOnce([params]);
      await service.reportAll(NOW);

      await service.reportAll(NOW);

      expect(await metricValues(registry, 'metering_meter_limit')).toEqual([]);
    });

    it('drops the active-subjects-today gauge of a meter that is no longer swept', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValueOnce([params]);
      await service.reportAll(NOW);

      await service.reportAll(NOW);

      expect(
        await metricValues(registry, 'metering_active_subjects_today')
      ).toEqual([]);
    });

    it('drops the active-subjects-today gauge while Redis is not fully populated', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([params]);
      await service.reportAll(NOW);
      usageCountersManager.findActiveSubjectCount.mockResolvedValueOnce(
        undefined
      );

      await service.reportAll(NOW);

      expect(
        await metricValues(registry, 'metering_active_subjects_today')
      ).toEqual([]);
    });

    it('keeps the previous gauges of a meter whose report fails', async () => {
      meteringSweepManager.findSweptMeters.mockResolvedValue([params]);
      await service.reportAll(NOW);
      meteringMetricsManager.findNotifiedSubjectCounts.mockRejectedValueOnce(
        new ClickHouseError('query', new Error('down'))
      );

      await service.reportAll(NOW);

      expect(
        await metricValues(registry, 'metering_notified_subjects')
      ).toEqual([
        { value: 12, labels: { ...LABELS, threshold: '80' } },
        { value: 3, labels: { ...LABELS, threshold: '100' } },
      ]);
    });

    it('serves the previous gauges of every meter while a run is in progress', async () => {
      const relay = { clientId: 'relay', slug: SLUG };
      meteringSweepManager.findSweptMeters.mockResolvedValue([params, relay]);
      await service.reportAll(NOW);
      let duringRun: unknown;
      meteringMetricsManager.findNotifiedSubjectCounts.mockImplementation(
        async () => {
          duringRun ??= structuredClone(
            await metricValues(registry, 'metering_meter_limit')
          );
          return [];
        }
      );

      await service.reportAll(NOW);

      expect(duringRun).toEqual([
        { value: 100, labels: { ...LABELS, unit: 'tokens' } },
        {
          value: 100,
          labels: { client_id: 'relay', slug: SLUG, unit: 'tokens' },
        },
      ]);
    });

    it('returns zero counts when no meter has been swept', async () => {
      await expect(service.reportAll(NOW)).resolves.toEqual({
        total: 0,
        failed: 0,
      });
    });

    it('propagates a failure to list the swept meters', async () => {
      meteringSweepManager.findSweptMeters.mockRejectedValue(
        new ClickHouseError('query', new Error('down'))
      );

      await expect(service.reportAll(NOW)).rejects.toThrow(ClickHouseError);
    });
  });
});
