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
  StrapiMeterWebhookFactory,
} from '@entitlements/shared/cms';
import type { StrapiMeterRaw } from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';
import { PrometheusRegistry } from '@entitlements/shared/metrics/prometheus';
import { PostgresError } from '@entitlements/shared/db/postgres';

import {
  MockMeteringSweepConfig,
  MeteringSweepConfig,
} from './metering-sweep.config';
import {
  CATCH_UP_SLICE_MS,
  MAX_TIMESTAMP_FUTURE_MS,
  MAX_TIMESTAMP_PAST_MS,
} from './metering.constants';
import { WindowAnchorRecordFactory } from './metering.factories';
import { MeteringSweepManager } from './metering-sweep.manager';
import { SweepMetrics } from './metering-sweep.metrics';
import { notificationKey } from './utils/notificationKey';
import { MeteringSweepService } from './metering-sweep.service';
import { MeteringWebhookManager } from './metering-webhook.manager';
import { UsageCountersManager } from './usage-counters.manager';
import { UsageGrantsManager } from './usage-grants.manager';
import { WindowAnchorsManager } from './window-anchors.manager';
import { metricValues } from '../testing';

const CLIENT_ID = 'vpn';
const SLUG = 'tokens';
const NOW = new Date('2026-05-15T12:00:00.000Z');
const WATERMARK = new Date('2026-05-15T11:55:00.000Z');

describe('MeteringSweepService', () => {
  let service: MeteringSweepService;
  let meteringConfigurationManager: jest.Mocked<
    Pick<MeteringConfigurationManager, 'getMeterResultUtil'>
  >;
  let meteringSweepManager: jest.Mocked<
    Pick<
      MeteringSweepManager,
      | 'findActiveMeters'
      | 'findWindowCandidates'
      | 'findAnchoredCandidates'
      | 'findSessionCandidates'
      | 'findLastNotifications'
      | 'findSessionStarts'
      | 'recordNotifications'
      | 'findNewSessionStarts'
      | 'recordSessionStarts'
      | 'findSessionUsage'
      | 'findWatermark'
      | 'advanceWatermark'
    >
  >;
  let meteringWebhookManager: jest.Mocked<
    Pick<MeteringWebhookManager, 'dispatch'>
  >;
  let usageCountersManager: jest.Mocked<
    Pick<UsageCountersManager, 'findSessionStarts' | 'writeSessions'>
  >;
  let usageGrantsManager: jest.Mocked<
    Pick<UsageGrantsManager, 'getActiveGrantedAmount'>
  >;
  let windowAnchorsManager: jest.Mocked<
    Pick<WindowAnchorsManager, 'findAnchors'>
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
      notificationThresholds: '80',
      webhooks: [StrapiMeterWebhookFactory({ signingClientId: 'wh-a' })],
      ...override,
    });
  }

  const params = { clientId: CLIENT_ID, slug: SLUG };

  beforeEach(async () => {
    meteringConfigurationManager = {
      getMeterResultUtil: jest.fn().mockResolvedValue(utilFor(meter())),
    };
    meteringSweepManager = {
      findActiveMeters: jest.fn().mockResolvedValue([]),
      findWindowCandidates: jest.fn().mockResolvedValue([]),
      findAnchoredCandidates: jest.fn().mockResolvedValue([]),
      findSessionCandidates: jest.fn().mockResolvedValue([]),
      findLastNotifications: jest.fn().mockResolvedValue(new Map()),
      findSessionStarts: jest.fn().mockResolvedValue(new Map()),
      recordNotifications: jest.fn().mockResolvedValue(undefined),
      findNewSessionStarts: jest.fn().mockResolvedValue([]),
      recordSessionStarts: jest.fn().mockResolvedValue(undefined),
      findSessionUsage: jest.fn().mockResolvedValue([]),
      findWatermark: jest.fn().mockResolvedValue(WATERMARK),
      advanceWatermark: jest.fn().mockResolvedValue(undefined),
    };
    meteringWebhookManager = {
      dispatch: jest.fn().mockResolvedValue(undefined),
    };
    usageCountersManager = {
      findSessionStarts: jest.fn().mockResolvedValue(new Map()),
      writeSessions: jest.fn().mockResolvedValue(undefined),
    };
    usageGrantsManager = {
      getActiveGrantedAmount: jest.fn().mockResolvedValue(0),
    };
    windowAnchorsManager = {
      findAnchors: jest.fn().mockResolvedValue(new Map()),
    };
    registry = new Registry();
    statsd = { increment: jest.fn(), timing: jest.fn(), gauge: jest.fn() };
    logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeteringSweepService,
        { provide: MeteringSweepConfig, useValue: MockMeteringSweepConfig },
        {
          provide: MeteringConfigurationManager,
          useValue: meteringConfigurationManager,
        },
        { provide: MeteringSweepManager, useValue: meteringSweepManager },
        { provide: MeteringWebhookManager, useValue: meteringWebhookManager },
        { provide: UsageGrantsManager, useValue: usageGrantsManager },
        { provide: WindowAnchorsManager, useValue: windowAnchorsManager },
        { provide: UsageCountersManager, useValue: usageCountersManager },
        { provide: StatsDService, useValue: statsd },
        { provide: PrometheusRegistry, useValue: registry },
        SweepMetrics,
        { provide: Logger, useValue: logger },
      ],
    }).compile();

    service = moduleRef.get(MeteringSweepService);
  });

  describe('watermark', () => {
    it('uses the stored watermark to scope candidate discovery', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          ingestedSince: new Date(
            WATERMARK.getTime() - MockMeteringSweepConfig.watermarkLagMs
          ),
        })
      );
    });

    it('falls back to the configured lookback on the first ever sweep', async () => {
      meteringSweepManager.findWatermark.mockResolvedValue(null);

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          ingestedSince: new Date(
            NOW.getTime() -
              MockMeteringSweepConfig.lookbackMs -
              MockMeteringSweepConfig.watermarkLagMs
          ),
        })
      );
    });

    it('floors the event_time scan below the watermark so a late backfill is visible', async () => {
      await service.sweep(params, NOW);

      const call = meteringSweepManager.findWindowCandidates.mock.calls[0][0];
      expect(call.eventTimeFloor.getTime()).toBeLessThan(WATERMARK.getTime());
    });

    it('advances the watermark to now after a successful sweep', async () => {
      const result = await service.sweep(params, NOW);

      expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledWith({
        clientId: CLIENT_ID,
        slug: SLUG,
        watermark: NOW,
        updatedAt: NOW,
      });
      expect(result.watermark).toBe(NOW.toISOString());
    });

    it('does not advance the watermark when the sweep throws', async () => {
      meteringSweepManager.findWindowCandidates.mockRejectedValue(
        new Error('clickhouse')
      );

      await expect(service.sweep(params, NOW)).rejects.toThrow('clickhouse');
      expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
    });

    it('bounds the ingest scan at now', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ ingestedUntil: NOW })
      );
    });

    it('reports how far behind now the watermark is', async () => {
      await service.sweep(params, NOW);

      expect(statsd.gauge).toHaveBeenCalledWith(
        'metering.sweep.watermark_age',
        NOW.getTime() - WATERMARK.getTime(),
        { slug: SLUG }
      );
    });

    it('sets the watermark age in seconds in Prometheus', async () => {
      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_watermark_age_seconds')
      ).toEqual([
        {
          value: (NOW.getTime() - WATERMARK.getTime()) / 1000,
          labels: { slug: SLUG },
        },
      ]);
    });

    describe('catching up a stale watermark', () => {
      const SLICE_MS = CATCH_UP_SLICE_MS;
      const LAG_MS = MockMeteringSweepConfig.watermarkLagMs;
      const STALE = new Date(NOW.getTime() - 2.5 * SLICE_MS);

      beforeEach(() => {
        meteringSweepManager.findWatermark.mockResolvedValue(STALE);
      });

      it('scans the ingest range one slice at a time', async () => {
        await service.sweep(params, NOW);

        expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledTimes(
          3
        );
        expect(
          meteringSweepManager.findWindowCandidates
        ).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            ingestedSince: new Date(STALE.getTime() - LAG_MS),
            ingestedUntil: new Date(STALE.getTime() + SLICE_MS),
          })
        );
        expect(
          meteringSweepManager.findWindowCandidates
        ).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            ingestedSince: new Date(STALE.getTime() + SLICE_MS - LAG_MS),
            ingestedUntil: new Date(STALE.getTime() + 2 * SLICE_MS),
          })
        );
        expect(
          meteringSweepManager.findWindowCandidates
        ).toHaveBeenNthCalledWith(
          3,
          expect.objectContaining({
            ingestedSince: new Date(STALE.getTime() + 2 * SLICE_MS - LAG_MS),
            ingestedUntil: NOW,
          })
        );
      });

      it('records each slice end as its own watermark', async () => {
        await service.sweep(params, NOW);

        expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledTimes(3);
        expect(meteringSweepManager.advanceWatermark).toHaveBeenNthCalledWith(
          1,
          {
            ...params,
            watermark: new Date(STALE.getTime() + SLICE_MS),
            updatedAt: NOW,
          }
        );
        expect(meteringSweepManager.advanceWatermark).toHaveBeenNthCalledWith(
          2,
          {
            ...params,
            watermark: new Date(STALE.getTime() + 2 * SLICE_MS),
            updatedAt: NOW,
          }
        );
        expect(meteringSweepManager.advanceWatermark).toHaveBeenNthCalledWith(
          3,
          { ...params, watermark: NOW, updatedAt: NOW }
        );
      });

      it('ends at now', async () => {
        const result = await service.sweep(params, NOW);

        expect(result.watermark).toBe(NOW.toISOString());
      });

      it('keeps the progress of earlier slices when a later slice fails', async () => {
        meteringSweepManager.findWindowCandidates
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error('clickhouse'));

        await expect(service.sweep(params, NOW)).rejects.toThrow('clickhouse');

        expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledTimes(1);
        expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledWith({
          ...params,
          watermark: new Date(STALE.getTime() + SLICE_MS),
          updatedAt: NOW,
        });
      });

      it('stops at the slice whose dispatch failed and holds its start', async () => {
        meteringSweepManager.findWindowCandidates.mockResolvedValue([
          { subject: 'user-1', usage: 90 },
        ]);
        meteringWebhookManager.dispatch.mockRejectedValue(new Error('down'));

        const result = await service.sweep(params, NOW);

        expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledTimes(
          1
        );
        expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
        expect(result).toEqual({
          outcome: 'dispatch-failed',
          candidates: 1,
          dispatched: 0,
          held: true,
          watermark: STALE.toISOString(),
        });
      });
    });

    it('starts catch-up no earlier than the current window could have received events', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ windowPeriod: 'daily' }))
      );
      meteringSweepManager.findWatermark.mockResolvedValue(
        new Date(NOW.getTime() - 3 * 24 * 60 * 60 * 1000)
      );

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          ingestedSince: new Date(
            new Date('2026-05-14T23:55:00.000Z').getTime() -
              MockMeteringSweepConfig.watermarkLagMs
          ),
        })
      );
    });

    it('advances the watermark even when the meter has no webhooks', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ webhooks: [] }))
      );

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('no-webhooks');
      expect(meteringSweepManager.advanceWatermark).toHaveBeenCalled();
    });
  });

  describe('early exits', () => {
    it('reports meter-not-configured for an unknown slug', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('meter-not-configured');
      expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
    });

    it('ignores a zero threshold', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ notificationThresholds: '0' }))
      );

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('no-thresholds');
      expect(meteringSweepManager.findWindowCandidates).not.toHaveBeenCalled();
    });

    it('refuses to sweep a meter with a non-positive limit', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter({ limit: 0 }))
      );

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('no-thresholds');
      expect(meteringSweepManager.findWindowCandidates).not.toHaveBeenCalled();
    });
  });

  describe('dispatch', () => {
    const NOTIFIED_80_VIA_WH_A = new Map([
      [
        notificationKey('user-1', 80, 'wh-a'),
        {
          windowId: 'calendar:monthly:2026-05-01T00:00:00.000Z',
          sentAt: new Date('2026-05-10T00:00:00.000Z'),
        },
      ],
    ]);

    beforeEach(() => {
      meteringSweepManager.findWindowCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);
    });

    it('dispatches and records a crossing', async () => {
      const result = await service.sweep(params, NOW);

      expect(result).toEqual({
        outcome: 'dispatched',
        candidates: 1,
        dispatched: 1,
        held: false,
        watermark: NOW.toISOString(),
      });
      expect(meteringWebhookManager.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          signingClientId: 'wh-a',
          subject: 'user-1',
          threshold: 80,
          currentUsage: 90,
          limit: 100,
        })
      );
      expect(meteringSweepManager.recordNotifications).toHaveBeenCalledWith([
        expect.objectContaining({
          subject: 'user-1',
          threshold: 80,
          signingClientId: 'wh-a',
        }),
      ]);
    });

    it('scopes the idempotency key by client, meter, subject, window and threshold', async () => {
      await service.sweep(params, NOW);

      const call = meteringWebhookManager.dispatch.mock.calls[0][0];
      expect(call.idempotencyKey).toBe(
        `${CLIENT_ID}:${SLUG}:user-1:calendar:monthly:2026-05-01T00:00:00.000Z:80`
      );
    });

    it('skips the grants lookup when every threshold was already notified', async () => {
      meteringSweepManager.findLastNotifications.mockResolvedValue(
        NOTIFIED_80_VIA_WH_A
      );

      await service.sweep(params, NOW);

      expect(usageGrantsManager.getActiveGrantedAmount).not.toHaveBeenCalled();
    });

    it('still looks up grants when another webhook has not been notified', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'wh-a' }),
              StrapiMeterWebhookFactory({ signingClientId: 'wh-b' }),
            ],
          })
        )
      );
      meteringSweepManager.findLastNotifications.mockResolvedValue(
        NOTIFIED_80_VIA_WH_A
      );

      await service.sweep(params, NOW);

      expect(usageGrantsManager.getActiveGrantedAmount).toHaveBeenCalledTimes(
        1
      );
    });

    it('dispatches only to the webhook that has not been notified', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'wh-a' }),
              StrapiMeterWebhookFactory({ signingClientId: 'wh-b' }),
            ],
          })
        )
      );
      meteringSweepManager.findLastNotifications.mockResolvedValue(
        NOTIFIED_80_VIA_WH_A
      );

      await service.sweep(params, NOW);

      expect(meteringWebhookManager.dispatch).toHaveBeenCalledTimes(1);
      expect(meteringWebhookManager.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ signingClientId: 'wh-b' })
      );
    });

    it('suppresses a crossing already notified for that webhook', async () => {
      meteringSweepManager.findLastNotifications.mockResolvedValue(
        NOTIFIED_80_VIA_WH_A
      );

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('no-crossings');
      expect(meteringWebhookManager.dispatch).not.toHaveBeenCalled();
    });

    it('still delivers to a healthy webhook when another one fails', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'broken' }),
              StrapiMeterWebhookFactory({ signingClientId: 'healthy' }),
            ],
          })
        )
      );
      meteringWebhookManager.dispatch.mockImplementation(async (payload) => {
        if (payload.signingClientId === 'broken') {
          throw new Error('502');
        }
      });

      const result = await service.sweep(params, NOW);

      expect(meteringWebhookManager.dispatch).toHaveBeenCalledTimes(2);
      expect(result.dispatched).toBe(1);
      expect(meteringSweepManager.recordNotifications).toHaveBeenCalledWith([
        expect.objectContaining({ signingClientId: 'healthy' }),
      ]);
    });

    it('counts a delivered webhook by client, slug and threshold', async () => {
      await service.sweep(params, NOW);

      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.sweep.dispatched',
        { clientId: CLIENT_ID, slug: SLUG, threshold: '80' }
      );
    });

    it('records a delivered webhook by client, slug and threshold in Prometheus', async () => {
      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_dispatched_total')
      ).toEqual([
        {
          value: 1,
          labels: { client_id: CLIENT_ID, slug: SLUG, threshold: '80' },
        },
      ]);
    });

    it('counts each webhook that receives the crossing', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'wh-a' }),
              StrapiMeterWebhookFactory({ signingClientId: 'wh-b' }),
            ],
          })
        )
      );

      await service.sweep(params, NOW);

      const dispatched = statsd.increment.mock.calls.filter(
        ([metric]) => metric === 'metering.sweep.dispatched'
      );
      expect(dispatched).toEqual([
        [
          'metering.sweep.dispatched',
          { clientId: CLIENT_ID, slug: SLUG, threshold: '80' },
        ],
        [
          'metering.sweep.dispatched',
          { clientId: CLIENT_ID, slug: SLUG, threshold: '80' },
        ],
      ]);
    });

    it('records each webhook that receives the crossing in Prometheus', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'wh-a' }),
              StrapiMeterWebhookFactory({ signingClientId: 'wh-b' }),
            ],
          })
        )
      );

      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_dispatched_total')
      ).toEqual([
        {
          value: 2,
          labels: { client_id: CLIENT_ID, slug: SLUG, threshold: '80' },
        },
      ]);
    });

    it('does not count a webhook whose delivery failed', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      await service.sweep(params, NOW);

      expect(statsd.increment).not.toHaveBeenCalledWith(
        'metering.sweep.dispatched',
        { clientId: CLIENT_ID, slug: SLUG, threshold: '80' }
      );
    });

    it('records no delivery in Prometheus for a webhook whose delivery failed', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_dispatched_total')
      ).toEqual([]);
    });

    it('records the failed delivery in Prometheus', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_dispatch_errors_total')
      ).toEqual([{ value: 1, labels: {} }]);
    });

    it('does not count a delivered webhook whose notification failed to save', async () => {
      meteringSweepManager.recordNotifications.mockRejectedValue(
        new Error('clickhouse')
      );

      await service.sweep(params, NOW).catch(() => undefined);

      expect(statsd.increment).not.toHaveBeenCalledWith(
        'metering.sweep.dispatched',
        { clientId: CLIENT_ID, slug: SLUG, threshold: '80' }
      );
    });

    it('records no delivery in Prometheus when the notification failed to save', async () => {
      meteringSweepManager.recordNotifications.mockRejectedValue(
        new Error('clickhouse')
      );

      await service.sweep(params, NOW).catch(() => undefined);

      expect(
        await metricValues(registry, 'metering_sweep_dispatched_total')
      ).toEqual([]);
    });

    it('records nothing when the only webhook fails, so the next sweep retries', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      const result = await service.sweep(params, NOW);

      expect(result.outcome).toBe('dispatch-failed');
      expect(meteringSweepManager.recordNotifications).not.toHaveBeenCalled();
    });

    it('holds the watermark when a dispatch fails so the crossing is retried', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      const result = await service.sweep(params, NOW);

      expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
      expect(result.watermark).toBe(WATERMARK.toISOString());
      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.sweep.watermark_held',
        { slug: SLUG }
      );
    });

    it('records the held watermark in Prometheus', async () => {
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('502'));

      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_watermark_held_total')
      ).toEqual([{ value: 1, labels: { slug: SLUG } }]);
    });

    it('holds the watermark when another webhook still succeeds', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            webhooks: [
              StrapiMeterWebhookFactory({ signingClientId: 'broken' }),
              StrapiMeterWebhookFactory({ signingClientId: 'healthy' }),
            ],
          })
        )
      );
      meteringWebhookManager.dispatch.mockImplementation(async (payload) => {
        if (payload.signingClientId === 'broken') {
          throw new Error('502');
        }
      });

      await service.sweep(params, NOW);

      expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
    });

    it('records each chunk of notifications as it completes', async () => {
      meteringSweepManager.findWindowCandidates.mockResolvedValue(
        Array.from({ length: 45 }, (_, index) => ({
          subject: `user-${index}`,
          usage: 90,
        }))
      );

      const result = await service.sweep(params, NOW);

      expect(result.dispatched).toBe(45);
      expect(meteringSweepManager.recordNotifications).toHaveBeenCalledTimes(
        Math.ceil(45 / MockMeteringSweepConfig.dispatchConcurrency)
      );
    });

    it('keeps sweeping other subjects when one subject throws', async () => {
      meteringSweepManager.findWindowCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
        { subject: 'user-2', usage: 90 },
      ]);
      usageGrantsManager.getActiveGrantedAmount.mockImplementation(
        async (subject) => {
          if (subject === 'user-1') {
            throw new Error('firestore');
          }
          return 0;
        }
      );

      const result = await service.sweep(params, NOW);

      expect(result.dispatched).toBe(1);
      expect(statsd.increment).toHaveBeenCalledWith(
        'metering.sweep.subject_error'
      );
      expect(logger.error).toHaveBeenCalled();
      expect(meteringSweepManager.advanceWatermark).not.toHaveBeenCalled();
    });

    it('records a subject that throws in Prometheus', async () => {
      meteringSweepManager.findWindowCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
        { subject: 'user-2', usage: 90 },
      ]);
      usageGrantsManager.getActiveGrantedAmount.mockImplementation(
        async (subject) => {
          if (subject === 'user-1') {
            throw new Error('firestore');
          }
          return 0;
        }
      );

      await service.sweep(params, NOW);

      expect(
        await metricValues(registry, 'metering_sweep_subject_errors_total')
      ).toEqual([{ value: 1, labels: {} }]);
    });
  });

  describe('observability', () => {
    it('tags the outcome metric with the slug', async () => {
      await service.sweep(params, NOW);

      expect(statsd.increment).toHaveBeenCalledWith('metering.sweep', {
        outcome: 'no-candidates',
        slug: SLUG,
      });
    });

    it('emits an error outcome and a duration when the sweep fails', async () => {
      meteringSweepManager.findWindowCandidates.mockRejectedValue(
        new Error('clickhouse')
      );

      await expect(service.sweep(params, NOW)).rejects.toThrow('clickhouse');

      expect(statsd.increment).toHaveBeenCalledWith('metering.sweep', {
        outcome: 'error',
        slug: SLUG,
      });
      expect(statsd.timing).toHaveBeenCalledWith(
        'metering.sweep.duration',
        expect.any(Number),
        { slug: SLUG }
      );
    });

    it('records the outcome by slug in Prometheus', async () => {
      await service.sweep(params, NOW);

      expect(await metricValues(registry, 'metering_sweep_total')).toEqual([
        { value: 1, labels: { outcome: 'no-candidates', slug: SLUG } },
      ]);
    });

    it('records an error outcome in Prometheus when the sweep fails', async () => {
      meteringSweepManager.findWindowCandidates.mockRejectedValue(
        new Error('clickhouse')
      );

      await service.sweep(params, NOW).catch(() => undefined);

      expect(await metricValues(registry, 'metering_sweep_total')).toEqual([
        { value: 1, labels: { outcome: 'error', slug: SLUG } },
      ]);
    });

    it('times a failed sweep by slug in Prometheus', async () => {
      meteringSweepManager.findWindowCandidates.mockRejectedValue(
        new Error('clickhouse')
      );

      await service.sweep(params, NOW).catch(() => undefined);

      expect(
        (await metricValues(registry, 'metering_sweep_duration_seconds')).find(
          ({ metricName }) =>
            metricName === 'metering_sweep_duration_seconds_count'
        )
      ).toEqual({
        metricName: 'metering_sweep_duration_seconds_count',
        value: 1,
        labels: { slug: SLUG },
      });
    });

    it('times a sweep over every meter in Prometheus', async () => {
      await service.sweepAll(NOW);

      expect(
        (
          await metricValues(registry, 'metering_sweep_all_duration_seconds')
        ).find(
          ({ metricName }) =>
            metricName === 'metering_sweep_all_duration_seconds_count'
        )
      ).toEqual({
        metricName: 'metering_sweep_all_duration_seconds_count',
        value: 1,
        labels: {},
      });
    });
  });

  describe('session start detection', () => {
    const SESSION_MINUTES = 300;

    function sessionMeter(): ReturnType<typeof utilFor> {
      return utilFor(
        meter({
          windowKind: 'session',
          windowPeriod: null,
          windowDurationMinutes: SESSION_MINUTES,
        })
      );
    }

    it('detects session starts in every catch-up slice', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        sessionMeter()
      );
      meteringSweepManager.findWatermark.mockResolvedValue(
        new Date(NOW.getTime() - 2.5 * CATCH_UP_SLICE_MS)
      );

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findNewSessionStarts).toHaveBeenCalledTimes(
        3
      );
    });

    it('evaluates session candidates once after the last slice', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        sessionMeter()
      );
      meteringSweepManager.findWatermark.mockResolvedValue(
        new Date(NOW.getTime() - 2.5 * CATCH_UP_SLICE_MS)
      );

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findSessionCandidates).toHaveBeenCalledTimes(
        1
      );
      expect(meteringSweepManager.findWindowCandidates).not.toHaveBeenCalled();
    });

    it('keeps the advanced watermark when a session dispatch fails, since open sessions retry on their own', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        sessionMeter()
      );
      meteringSweepManager.findSessionCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('down'));

      const result = await service.sweep(params, NOW);

      expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledWith({
        ...params,
        watermark: NOW,
        updatedAt: NOW,
      });
      expect(result).toEqual({
        outcome: 'dispatch-failed',
        candidates: 1,
        dispatched: 0,
        held: true,
        watermark: NOW.toISOString(),
      });
    });

    it('does not look for session starts on a calendar meter', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findNewSessionStarts).not.toHaveBeenCalled();
      expect(meteringSweepManager.recordSessionStarts).not.toHaveBeenCalled();
    });

    it.each([
      {
        outcome: 'no-webhooks',
        override: { webhooks: [] },
      },
      {
        outcome: 'no-thresholds',
        override: { notificationThresholds: '' },
      },
    ])(
      'records session starts for a meter with $outcome',
      async ({ outcome, override }) => {
        meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
          utilFor(
            meter({
              windowKind: 'session',
              windowPeriod: null,
              windowDurationMinutes: SESSION_MINUTES,
              ...override,
            })
          )
        );
        meteringSweepManager.findNewSessionStarts.mockResolvedValue([
          { ...params, subject: 'user-1', sessionStart: NOW },
        ]);

        const result = await service.sweep(params, NOW);

        expect(meteringSweepManager.recordSessionStarts).toHaveBeenCalledWith([
          { ...params, subject: 'user-1', sessionStart: NOW },
        ]);
        expect(result.outcome).toBe(outcome);
        expect(
          meteringSweepManager.findSessionCandidates
        ).not.toHaveBeenCalled();
      }
    );

    describe('correcting the counted session in Redis', () => {
      const durationMs = SESSION_MINUTES * 60 * 1000;
      const startedAt = new Date(NOW.getTime() - 60 * 60 * 1000);
      const opened = { ...params, subject: 'user-1', sessionStart: startedAt };

      beforeEach(() => {
        meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
          sessionMeter()
        );
        meteringSweepManager.findNewSessionStarts.mockResolvedValue([opened]);
      });

      it('leaves Redis alone when it counted the same start', async () => {
        usageCountersManager.findSessionStarts.mockResolvedValue(
          new Map([['user-1', startedAt]])
        );

        await service.sweep(params, NOW);

        expect(meteringSweepManager.findSessionUsage).not.toHaveBeenCalled();
        expect(usageCountersManager.writeSessions).not.toHaveBeenCalled();
      });

      it('overwrites Redis with the ClickHouse start and usage when they differ', async () => {
        usageCountersManager.findSessionStarts.mockResolvedValue(
          new Map([['user-1', new Date(startedAt.getTime() + 60_000)]])
        );
        meteringSweepManager.findSessionUsage.mockResolvedValue([
          { subject: 'user-1', sessionStart: startedAt, usage: 9 },
        ]);

        await service.sweep(params, NOW);

        expect(meteringSweepManager.findSessionUsage).toHaveBeenCalledWith({
          ...params,
          sessions: [opened],
          to: new Date(NOW.getTime() + 5 * 60 * 1000),
        });
        expect(usageCountersManager.writeSessions).toHaveBeenCalledWith([
          {
            ...params,
            subject: 'user-1',
            sessionStart: startedAt,
            usage: 9,
            expireAtSeconds: Math.ceil(
              (startedAt.getTime() + durationMs + 60 * 60 * 1000) / 1000
            ),
          },
        ]);
        expect(statsd.increment).toHaveBeenCalledWith(
          'metering.sweep.sessions_corrected',
          1,
          { slug: SLUG }
        );
      });

      it('records the opened session in Prometheus', async () => {
        await service.sweep(params, NOW);

        expect(
          await metricValues(registry, 'metering_sweep_sessions_opened_total')
        ).toEqual([{ value: 1, labels: { slug: SLUG } }]);
      });

      it('records the corrected session in Prometheus', async () => {
        usageCountersManager.findSessionStarts.mockResolvedValue(
          new Map([['user-1', new Date(startedAt.getTime() + 60_000)]])
        );
        meteringSweepManager.findSessionUsage.mockResolvedValue([
          { subject: 'user-1', sessionStart: startedAt, usage: 9 },
        ]);

        await service.sweep(params, NOW);

        expect(
          await metricValues(
            registry,
            'metering_sweep_sessions_corrected_total'
          )
        ).toEqual([{ value: 1, labels: { slug: SLUG } }]);
      });

      it('writes a session Redis has not counted at all', async () => {
        meteringSweepManager.findSessionUsage.mockResolvedValue([
          { subject: 'user-1', sessionStart: startedAt, usage: 9 },
        ]);

        await service.sweep(params, NOW);

        expect(usageCountersManager.writeSessions).toHaveBeenCalledTimes(1);
      });

      it('skips a detected session that has already ended', async () => {
        meteringSweepManager.findNewSessionStarts.mockResolvedValue([
          {
            ...opened,
            sessionStart: new Date(NOW.getTime() - durationMs),
          },
        ]);

        await service.sweep(params, NOW);

        expect(usageCountersManager.findSessionStarts).not.toHaveBeenCalled();
      });
    });
  });

  describe('window bounds', () => {
    it('passes a calendar window from its period start to its period end', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          from: new Date('2026-05-01T00:00:00.000Z'),
          to: new Date('2026-06-01T00:00:00.000Z'),
        })
      );
    });

    it('passes a sliding window that ends at the end of the current hour', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(
          meter({
            windowKind: 'sliding',
            windowPeriod: null,
            windowDurationMinutes: 3 * 24 * 60,
          })
        )
      );

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          from: new Date('2026-05-12T13:00:00.000Z'),
          to: new Date('2026-05-15T13:00:00.000Z'),
        })
      );
    });
  });

  describe('anchored meters', () => {
    const ANCHOR = new Date('2026-02-10T00:00:00.000Z');
    const SLICE = {
      ingestedSince: new Date(
        WATERMARK.getTime() - MockMeteringSweepConfig.watermarkLagMs
      ),
      ingestedUntil: NOW,
      eventTimeFloor: new Date(
        WATERMARK.getTime() -
          MockMeteringSweepConfig.watermarkLagMs -
          MAX_TIMESTAMP_PAST_MS
      ),
    };

    function anchoredMeter(): ReturnType<typeof utilFor> {
      return utilFor(
        meter({
          windowKind: 'anchored',
          windowPeriod: null,
          windowDurationMinutes: null,
        })
      );
    }

    function anchorsFor(subject: string) {
      return new Map([
        [
          subject,
          WindowAnchorRecordFactory({
            clientId: CLIENT_ID,
            slug: SLUG,
            subject,
            anchorDate: ANCHOR,
          }),
        ],
      ]);
    }

    beforeEach(() => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        anchoredMeter()
      );
      meteringSweepManager.findWindowCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 85 },
      ]);
    });

    it('uses the anchored candidate query for the exact windows', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findAnchoredCandidates).toHaveBeenCalledTimes(
        1
      );
    });

    it('first finds the active subjects with enough usage since the earliest anchored window started', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findWindowCandidates).toHaveBeenCalledWith({
        ...params,
        ...SLICE,
        from: new Date('2026-04-15T00:00:00.000Z'),
        to: new Date(NOW.getTime() + MAX_TIMESTAMP_FUTURE_MS),
        minUsage: 80,
      });
    });

    it('looks up the anchors of only the subjects with enough usage', async () => {
      await service.sweep(params, NOW);

      expect(windowAnchorsManager.findAnchors).toHaveBeenCalledWith({
        ...params,
        subjects: ['user-1'],
      });
    });

    it('passes each subject’s window from its anchor, bounded to windows that started in the last month', async () => {
      windowAnchorsManager.findAnchors.mockResolvedValue(anchorsFor('user-1'));

      await service.sweep(params, NOW);

      expect(meteringSweepManager.findAnchoredCandidates).toHaveBeenCalledWith({
        ...params,
        windows: [
          {
            subject: 'user-1',
            windowStart: new Date('2026-05-10T00:00:00.000Z'),
            windowEnd: new Date('2026-06-10T00:00:00.000Z'),
          },
        ],
        earliestWindowStart: new Date('2026-04-15T00:00:00.000Z'),
        minUsage: 80,
      });
    });

    it('passes the calendar month for a subject without an anchor', async () => {
      await service.sweep(params, NOW);

      expect(meteringSweepManager.findAnchoredCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          windows: [
            {
              subject: 'user-1',
              windowStart: new Date('2026-05-01T00:00:00.000Z'),
              windowEnd: new Date('2026-06-01T00:00:00.000Z'),
            },
          ],
        })
      );
    });

    it('skips the anchor lookup and the candidate query when no active subject has enough usage', async () => {
      meteringSweepManager.findWindowCandidates.mockResolvedValue([]);

      await service.sweep(params, NOW);

      expect(windowAnchorsManager.findAnchors).not.toHaveBeenCalled();
      expect(
        meteringSweepManager.findAnchoredCandidates
      ).not.toHaveBeenCalled();
    });

    it('dispatches with the window that the subject’s anchor puts now in', async () => {
      windowAnchorsManager.findAnchors.mockResolvedValue(anchorsFor('user-1'));
      meteringSweepManager.findAnchoredCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);

      await service.sweep(params, NOW);

      expect(meteringWebhookManager.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: 'user-1',
          windowStart: new Date('2026-05-10T00:00:00.000Z'),
          windowEnd: new Date('2026-06-10T00:00:00.000Z'),
          idempotencyKey: `${CLIENT_ID}:${SLUG}:user-1:anchored:2026-05-10T00:00:00.000Z:80`,
        })
      );
    });

    it('dispatches with the calendar month for a subject without an anchor', async () => {
      meteringSweepManager.findAnchoredCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);

      await service.sweep(params, NOW);

      expect(meteringWebhookManager.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          subject: 'user-1',
          windowStart: new Date('2026-05-01T00:00:00.000Z'),
          windowEnd: new Date('2026-06-01T00:00:00.000Z'),
          idempotencyKey: `${CLIENT_ID}:${SLUG}:user-1:anchored:2026-05-01T00:00:00.000Z:80`,
        })
      );
    });

    it.each([
      {
        name: 'no webhooks',
        override: { webhooks: [] },
        outcome: 'no-webhooks',
      },
      {
        name: 'no thresholds',
        override: { notificationThresholds: '0' },
        outcome: 'no-thresholds',
      },
    ])(
      'skips the anchored queries for an anchored meter with $name',
      async ({ override, outcome }) => {
        meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
          utilFor(
            meter({
              windowKind: 'anchored',
              windowPeriod: null,
              windowDurationMinutes: null,
              ...override,
            })
          )
        );

        const result = await service.sweep(params, NOW);

        expect(result.outcome).toBe(outcome);
        expect(
          meteringSweepManager.findWindowCandidates
        ).not.toHaveBeenCalled();
        expect(
          meteringSweepManager.findAnchoredCandidates
        ).not.toHaveBeenCalled();
      }
    );

    it('propagates a failure to look up anchors and dispatches nothing', async () => {
      windowAnchorsManager.findAnchors.mockRejectedValue(
        new PostgresError('findAnchors', new Error('postgres down'))
      );

      await expect(service.sweep(params, NOW)).rejects.toThrow(PostgresError);
      expect(
        meteringSweepManager.findAnchoredCandidates
      ).not.toHaveBeenCalled();
      expect(meteringWebhookManager.dispatch).not.toHaveBeenCalled();
    });

    it('propagates a failure to find anchored candidates', async () => {
      meteringSweepManager.findAnchoredCandidates.mockRejectedValue(
        new Error('clickhouse down')
      );

      await expect(service.sweep(params, NOW)).rejects.toThrow(
        'clickhouse down'
      );
      expect(meteringWebhookManager.dispatch).not.toHaveBeenCalled();
    });

    it('does not use the anchored queries for a calendar meter', async () => {
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        utilFor(meter())
      );

      await service.sweep(params, NOW);

      expect(
        meteringSweepManager.findAnchoredCandidates
      ).not.toHaveBeenCalled();
    });
  });

  describe('sweepAll', () => {
    it('sweeps every active meter', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([
        { clientId: CLIENT_ID, slug: SLUG },
        { clientId: 'relay', slug: 'bandwidth' },
      ]);

      const result = await service.sweepAll(NOW);

      expect(result).toEqual({ total: 2, held: 0, failed: 0 });
      expect(meteringSweepManager.findWatermark).toHaveBeenCalledWith({
        clientId: CLIENT_ID,
        slug: SLUG,
      });
      expect(meteringSweepManager.findWatermark).toHaveBeenCalledWith({
        clientId: 'relay',
        slug: 'bandwidth',
      });
    });

    it('looks for meters active within what a first sweep would read back', async () => {
      await service.sweepAll(NOW);

      expect(meteringSweepManager.findActiveMeters).toHaveBeenCalledWith({
        ingestedSince: new Date(
          NOW.getTime() -
            MockMeteringSweepConfig.lookbackMs -
            MockMeteringSweepConfig.watermarkLagMs
        ),
      });
    });

    it('counts a meter whose watermark was held without failing the run', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([params]);
      meteringSweepManager.findWindowCandidates.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);
      meteringWebhookManager.dispatch.mockRejectedValue(new Error('down'));

      await expect(service.sweepAll(NOW)).resolves.toEqual({
        total: 1,
        held: 1,
        failed: 0,
      });
    });

    it('logs one line per swept meter', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([params]);

      await service.sweepAll(NOW);

      expect(logger.log).toHaveBeenCalledWith(
        expect.stringContaining(`Swept ${CLIENT_ID}/${SLUG}: no-candidates`)
      );
    });

    it('warns about a meter that is no longer configured in the CMS', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([params]);
      meteringConfigurationManager.getMeterResultUtil.mockResolvedValue(
        new MeterBySlugResultUtil({ meters: [] }, SLUG)
      );

      await service.sweepAll(NOW);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`${CLIENT_ID}/${SLUG}`)
      );
    });

    it('keeps sweeping after one meter throws and counts it as failed', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([
        { clientId: CLIENT_ID, slug: SLUG },
        { clientId: 'relay', slug: 'bandwidth' },
      ]);
      meteringSweepManager.findWatermark
        .mockRejectedValueOnce(new Error('clickhouse'))
        .mockResolvedValueOnce(WATERMARK);

      const result = await service.sweepAll(NOW);

      expect(result).toEqual({ total: 2, held: 0, failed: 1 });
      expect(meteringSweepManager.advanceWatermark).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(expect.any(Error));
    });

    it('drops the watermark age of a meter that is no longer active', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValueOnce([params]);
      await service.sweepAll(NOW);

      await service.sweepAll(NOW);

      expect(
        await metricValues(registry, 'metering_sweep_watermark_age_seconds')
      ).toEqual([]);
    });

    it('keeps the previous watermark age of a meter whose sweep fails', async () => {
      meteringSweepManager.findActiveMeters.mockResolvedValue([params]);
      await service.sweepAll(NOW);
      meteringSweepManager.findWatermark.mockRejectedValueOnce(
        new Error('clickhouse')
      );

      await service.sweepAll(NOW);

      expect(
        await metricValues(registry, 'metering_sweep_watermark_age_seconds')
      ).toEqual([
        {
          value: (NOW.getTime() - WATERMARK.getTime()) / 1000,
          labels: { slug: SLUG },
        },
      ]);
    });

    it('returns zero counts when no meter is active', async () => {
      await expect(service.sweepAll(NOW)).resolves.toEqual({
        total: 0,
        held: 0,
        failed: 0,
      });
    });
  });
});
