/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Logger, type LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Registry } from '@prometheus-io/client';

import {
  MeteringConfigurationManager,
  StrapiMeterFactory,
} from '@entitlements/shared/cms';
import {
  StatsDService,
  type StatsD,
} from '@entitlements/shared/metrics/statsd';
import { PrometheusRegistry } from '@entitlements/shared/metrics/prometheus';
import { PostgresError } from '@entitlements/shared/db/postgres';

import {
  IngestUsageRequestFactory,
  UsageQueryParamsFactory,
  WindowAnchorRecordFactory,
} from './metering.factories';
import { MeteringEventsManager } from './metering-events.manager';
import { MeteringPublisherManager } from './metering-publisher.manager';
import { MeteringSweepManager } from './metering-sweep.manager';
import {
  ClickHouseRateLimitError,
  ClientNotAuthorizedForMeterError,
  MeterNotConfiguredError,
  PublishError,
  TimestampOutOfRangeError,
  UsageCountersError,
} from './metering.error';
import { UsageMetrics } from './usage.metrics';
import { UsageCountersManager } from './usage-counters.manager';
import { UsageGrantsManager } from './usage-grants.manager';
import { UsageService } from './usage.service';
import { WindowAnchorsManager } from './window-anchors.manager';
import { incrementedMetricValues } from '../testing';

const CLIENT_ID = 'vpn';
const AUTHORIZED_CLIENTS = [{ clientId: CLIENT_ID }, { clientId: 'relay' }];
const NOW = new Date('2026-05-15T12:00:00.000Z');

describe('UsageService', () => {
  let usageService: UsageService;
  let meteringConfigurationManager: jest.Mocked<
    Pick<MeteringConfigurationManager, 'getMeterBySlug'>
  >;
  let meteringPublisherManager: jest.Mocked<
    Pick<MeteringPublisherManager, 'publish'>
  >;
  let meteringEventsManager: jest.Mocked<
    Pick<MeteringEventsManager, 'sumUsage'>
  >;
  let meteringSweepManager: jest.Mocked<
    Pick<MeteringSweepManager, 'findSessionStarts'>
  >;
  let usageCountersManager: jest.Mocked<
    Pick<UsageCountersManager, 'findWindowUsage'>
  >;
  let usageGrantsManager: jest.Mocked<
    Pick<UsageGrantsManager, 'getActiveGrantedAmount'>
  >;
  let windowAnchorsManager: jest.Mocked<
    Pick<WindowAnchorsManager, 'findAnchor'>
  >;
  let statsd: jest.Mocked<Pick<StatsD, 'increment'>>;
  let registry: Registry;
  let logger: jest.Mocked<Pick<LoggerService, 'error'>>;

  beforeEach(async () => {
    registry = new Registry();
    meteringConfigurationManager = { getMeterBySlug: jest.fn() };
    meteringPublisherManager = {
      publish: jest.fn().mockResolvedValue(undefined),
    };
    meteringEventsManager = {
      sumUsage: jest.fn().mockResolvedValue(0),
    };
    meteringSweepManager = {
      findSessionStarts: jest.fn().mockResolvedValue(new Map()),
    };
    usageCountersManager = {
      findWindowUsage: jest.fn().mockResolvedValue(undefined),
    };
    usageGrantsManager = {
      getActiveGrantedAmount: jest.fn().mockResolvedValue(0),
    };
    windowAnchorsManager = {
      findAnchor: jest.fn().mockResolvedValue(null),
    };
    statsd = { increment: jest.fn() };
    logger = { error: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        UsageService,
        {
          provide: MeteringConfigurationManager,
          useValue: meteringConfigurationManager,
        },
        {
          provide: MeteringPublisherManager,
          useValue: meteringPublisherManager,
        },
        { provide: MeteringEventsManager, useValue: meteringEventsManager },
        { provide: MeteringSweepManager, useValue: meteringSweepManager },
        { provide: UsageCountersManager, useValue: usageCountersManager },
        { provide: UsageGrantsManager, useValue: usageGrantsManager },
        { provide: WindowAnchorsManager, useValue: windowAnchorsManager },
        { provide: StatsDService, useValue: statsd },
        { provide: PrometheusRegistry, useValue: registry },
        UsageMetrics,
        { provide: Logger, useValue: logger },
      ],
    }).compile();

    usageService = moduleRef.get(UsageService);
  });

  describe('ingestUsage', () => {
    it('publishes the event for a configured slug', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      const timestamp = '2026-05-15T11:34:56.000Z';
      const ingestUsageRequest = IngestUsageRequestFactory({
        slug: meter.slug,
        timestamp,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

      await usageService.ingestUsage(CLIENT_ID, ingestUsageRequest, NOW);

      expect(meteringConfigurationManager.getMeterBySlug).toHaveBeenCalledWith(
        meter.slug
      );
      expect(meteringPublisherManager.publish).toHaveBeenCalledWith({
        id: ingestUsageRequest.id,
        clientId: CLIENT_ID,
        slug: meter.slug,
        subject: ingestUsageRequest.subject,
        amount: ingestUsageRequest.amount,
        timestamp,
      });
    });

    it('attributes the event to the authenticated client', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

      await usageService.ingestUsage(
        'relay',
        IngestUsageRequestFactory({ slug: meter.slug }),
        NOW
      );

      expect(meteringPublisherManager.publish).toHaveBeenCalledWith(
        expect.objectContaining({ clientId: 'relay' })
      );
    });

    it('stamps the current time when the request omits a timestamp', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

      await usageService.ingestUsage(
        CLIENT_ID,
        IngestUsageRequestFactory({ slug: meter.slug, timestamp: undefined }),
        NOW
      );

      expect(meteringPublisherManager.publish).toHaveBeenCalledWith(
        expect.objectContaining({ timestamp: '2026-05-15T12:00:00.000Z' })
      );
    });

    it('rejects unknown slugs with MeterNotConfiguredError and publishes nothing', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await expect(
        usageService.ingestUsage(CLIENT_ID, IngestUsageRequestFactory(), NOW)
      ).rejects.toThrow(MeterNotConfiguredError);
      expect(meteringPublisherManager.publish).not.toHaveBeenCalled();
    });

    it('rejects a client the meter does not authorize with ClientNotAuthorizedForMeterError and publishes nothing', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(
        StrapiMeterFactory({ authorizedClients: [{ clientId: 'relay' }] })
      );

      await expect(
        usageService.ingestUsage(CLIENT_ID, IngestUsageRequestFactory(), NOW)
      ).rejects.toThrow(ClientNotAuthorizedForMeterError);
      expect(meteringPublisherManager.publish).not.toHaveBeenCalled();
    });

    it('rejects a far-future timestamp that ClickHouse would silently saturate', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

      await expect(
        usageService.ingestUsage(
          CLIENT_ID,
          IngestUsageRequestFactory({
            slug: meter.slug,
            timestamp: '9999-01-01T00:00:00.000Z',
          }),
          NOW
        )
      ).rejects.toThrow(TimestampOutOfRangeError);
      expect(meteringPublisherManager.publish).not.toHaveBeenCalled();
    });

    it('rejects a timestamp older than the accepted backfill window', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

      await expect(
        usageService.ingestUsage(
          CLIENT_ID,
          IngestUsageRequestFactory({
            slug: meter.slug,
            timestamp: '2026-05-01T00:00:00.000Z',
          }),
          NOW
        )
      ).rejects.toThrow(TimestampOutOfRangeError);
    });

    it('rejects before looking the meter up, so a bad timestamp costs no CMS call', async () => {
      await expect(
        usageService.ingestUsage(
          CLIENT_ID,
          IngestUsageRequestFactory({ timestamp: '9999-01-01T00:00:00.000Z' }),
          NOW
        )
      ).rejects.toThrow(TimestampOutOfRangeError);
      expect(
        meteringConfigurationManager.getMeterBySlug
      ).not.toHaveBeenCalled();
    });

    it('propagates a publish failure so the caller can retry', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: AUTHORIZED_CLIENTS,
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
      meteringPublisherManager.publish.mockRejectedValue(
        new PublishError(new Error('pubsub down'))
      );

      await expect(
        usageService.ingestUsage(
          CLIENT_ID,
          IngestUsageRequestFactory({ slug: meter.slug }),
          NOW
        )
      ).rejects.toThrow(PublishError);
    });
  });

  describe('queryUsage', () => {
    const MONTHLY_WINDOW = {
      windowStart: new Date('2026-05-01T00:00:00.000Z'),
      windowEnd: new Date('2026-06-01T00:00:00.000Z'),
    };

    function monthlyMeter() {
      return StrapiMeterFactory({
        unit: 'tokens',
        limit: 1000,
        window: { kind: 'calendar', period: 'monthly' },
        authorizedClients: AUTHORIZED_CLIENTS,
      });
    }

    describe('when Redis is fully populated', () => {
      it('returns the usage counted in Redis', async () => {
        const meter = monthlyMeter();
        const params = UsageQueryParamsFactory({ slug: meter.slug });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        usageCountersManager.findWindowUsage.mockResolvedValue({
          ...MONTHLY_WINDOW,
          usage: 250,
        });

        await expect(
          usageService.queryUsage(CLIENT_ID, params, NOW)
        ).resolves.toEqual({
          usage: 250,
          limit: 1000,
          grantedAmount: 0,
          unit: 'tokens',
          windowStart: '2026-05-01T00:00:00.000Z',
          windowEnd: '2026-06-01T00:00:00.000Z',
          anchorDate: null,
        });
      });

      it('reads the counters for the authenticated client, meter and subject', async () => {
        const meter = monthlyMeter();
        const params = UsageQueryParamsFactory({ slug: meter.slug });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage('relay', params, NOW);

        expect(usageCountersManager.findWindowUsage).toHaveBeenCalledWith(
          { clientId: 'relay', slug: params.slug, subject: params.subject },
          meter.window,
          NOW,
          undefined
        );
      });

      it('does not query ClickHouse', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        usageCountersManager.findWindowUsage.mockResolvedValue({
          ...MONTHLY_WINDOW,
          usage: 250,
        });

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(meteringEventsManager.sumUsage).not.toHaveBeenCalled();
        expect(statsd.increment).toHaveBeenCalledWith('metering.usage.source', {
          source: 'redis',
        });
      });

      it('records Redis as the usage source in Prometheus', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        usageCountersManager.findWindowUsage.mockResolvedValue({
          ...MONTHLY_WINDOW,
          usage: 250,
        });

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(
          await incrementedMetricValues(registry, 'metering_usage_source_total')
        ).toEqual([{ value: 1, labels: { source: 'redis' } }]);
      });

      it('raises the reported limit by the active granted amount', async () => {
        const meter = monthlyMeter();
        const params = UsageQueryParamsFactory({ slug: meter.slug });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        usageCountersManager.findWindowUsage.mockResolvedValue({
          ...MONTHLY_WINDOW,
          usage: 250,
        });
        usageGrantsManager.getActiveGrantedAmount.mockResolvedValue(500);

        const result = await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(usageGrantsManager.getActiveGrantedAmount).toHaveBeenCalledWith(
          params.subject,
          params.slug,
          NOW
        );
        expect(result.limit).toBe(1500);
        expect(result.grantedAmount).toBe(500);
      });

      it('propagates a failure from the grants manager', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        usageGrantsManager.getActiveGrantedAmount.mockRejectedValue(
          new Error('firestore unavailable')
        );

        await expect(
          usageService.queryUsage(
            CLIENT_ID,
            UsageQueryParamsFactory({ slug: meter.slug }),
            NOW
          )
        ).rejects.toThrow('firestore unavailable');
      });
    });

    describe('when Redis is not fully populated', () => {
      it('sums the window from ClickHouse', async () => {
        const meter = monthlyMeter();
        const params = UsageQueryParamsFactory({ slug: meter.slug });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        meteringEventsManager.sumUsage.mockResolvedValue(250);

        const result = await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(meteringEventsManager.sumUsage).toHaveBeenCalledWith({
          clientId: CLIENT_ID,
          slug: params.slug,
          subject: params.subject,
          from: MONTHLY_WINDOW.windowStart,
          to: MONTHLY_WINDOW.windowEnd,
        });
        expect(result.usage).toBe(250);
      });

      it('returns a null anchor date for a meter that is not anchored', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(result.anchorDate).toBeNull();
      });

      it('counts the ClickHouse read in the source metric', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(statsd.increment).toHaveBeenCalledWith('metering.usage.source', {
          source: 'clickhouse-not-populated',
        });
      });

      it('records the ClickHouse read as the usage source in Prometheus', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(
          await incrementedMetricValues(registry, 'metering_usage_source_total')
        ).toEqual([
          { value: 1, labels: { source: 'clickhouse-not-populated' } },
        ]);
      });

      it('reads a sliding window that ends at the end of the current hour', async () => {
        const meter = StrapiMeterFactory({
          window: { kind: 'sliding', durationMs: 5 * 60 * 60 * 1000 },
          authorizedClients: AUTHORIZED_CLIENTS,
        });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(meteringEventsManager.sumUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            from: new Date('2026-05-15T08:00:00.000Z'),
            to: new Date('2026-05-15T13:00:00.000Z'),
          })
        );
        expect(result.windowStart).toBe('2026-05-15T08:00:00.000Z');
        expect(result.windowEnd).toBe('2026-05-15T13:00:00.000Z');
      });

      it('uses the open session as the window for a session meter', async () => {
        const meter = StrapiMeterFactory({
          window: { kind: 'session', durationMs: 30 * 60 * 1000 },
          authorizedClients: AUTHORIZED_CLIENTS,
        });
        const params = UsageQueryParamsFactory({ slug: meter.slug });
        const sessionStart = new Date('2026-05-15T11:50:00.000Z');
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        meteringSweepManager.findSessionStarts.mockResolvedValue(
          new Map([[params.subject, sessionStart]])
        );

        const result = await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(meteringSweepManager.findSessionStarts).toHaveBeenCalledWith(
          {
            clientId: CLIENT_ID,
            slug: params.slug,
            subjects: [params.subject],
          },
          'usageFallback'
        );
        expect(meteringEventsManager.sumUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            from: sessionStart,
            to: new Date('2026-05-15T12:20:00.000Z'),
          })
        );
        expect(result.windowStart).toBe('2026-05-15T11:50:00.000Z');
      });

      it('starts an empty window at now when a session meter subject has no open session', async () => {
        const meter = StrapiMeterFactory({
          window: { kind: 'session', durationMs: 30 * 60 * 1000 },
          authorizedClients: AUTHORIZED_CLIENTS,
        });
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(meteringEventsManager.sumUsage).toHaveBeenCalledWith(
          expect.objectContaining({ from: NOW })
        );
      });

      it('does not look up session starts for a calendar meter', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(meteringSweepManager.findSessionStarts).not.toHaveBeenCalled();
      });

      it('does not look up anchors for a calendar meter', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(windowAnchorsManager.findAnchor).not.toHaveBeenCalled();
      });

      it('propagates a ClickHouse failure such as the fallback rate limit', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        meteringEventsManager.sumUsage.mockRejectedValue(
          new ClickHouseRateLimitError('query')
        );

        await expect(
          usageService.queryUsage(
            CLIENT_ID,
            UsageQueryParamsFactory({ slug: meter.slug }),
            NOW
          )
        ).rejects.toThrow(ClickHouseRateLimitError);
      });
    });

    describe('for an anchored meter', () => {
      const ANCHORED_METER = StrapiMeterFactory({
        window: { kind: 'anchored' },
      });
      const ANCHOR = new Date('2026-02-10T00:00:00.000Z');

      beforeEach(() => {
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(
          ANCHORED_METER
        );
      });

      it('looks up the anchor for the authenticated client, meter, and subject', async () => {
        const params = UsageQueryParamsFactory({ slug: ANCHORED_METER.slug });

        await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(windowAnchorsManager.findAnchor).toHaveBeenCalledWith({
          clientId: CLIENT_ID,
          slug: params.slug,
          subject: params.subject,
        });
      });

      it('reads the Redis counters for the window the subject’s anchor puts now in', async () => {
        const params = UsageQueryParamsFactory({ slug: ANCHORED_METER.slug });
        windowAnchorsManager.findAnchor.mockResolvedValue(
          WindowAnchorRecordFactory({ anchorDate: ANCHOR })
        );

        await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(usageCountersManager.findWindowUsage).toHaveBeenCalledWith(
          { clientId: CLIENT_ID, slug: params.slug, subject: params.subject },
          ANCHORED_METER.window,
          NOW,
          ANCHOR
        );
      });

      it('reads the Redis counters without an anchor when the subject has none', async () => {
        const params = UsageQueryParamsFactory({ slug: ANCHORED_METER.slug });

        await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(usageCountersManager.findWindowUsage).toHaveBeenCalledWith(
          { clientId: CLIENT_ID, slug: params.slug, subject: params.subject },
          ANCHORED_METER.window,
          NOW,
          undefined
        );
      });

      it('returns the usage counted in Redis and the subject’s anchor date', async () => {
        windowAnchorsManager.findAnchor.mockResolvedValue(
          WindowAnchorRecordFactory({ anchorDate: ANCHOR })
        );
        usageCountersManager.findWindowUsage.mockResolvedValue({
          windowStart: new Date('2026-05-10T00:00:00.000Z'),
          windowEnd: new Date('2026-06-10T00:00:00.000Z'),
          usage: 40,
        });

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(result).toEqual({
          usage: 40,
          limit: ANCHORED_METER.limit,
          grantedAmount: 0,
          unit: ANCHORED_METER.unit,
          windowStart: '2026-05-10T00:00:00.000Z',
          windowEnd: '2026-06-10T00:00:00.000Z',
          anchorDate: '2026-02-10',
        });
      });

      it('looks up the anchor once when it falls back to ClickHouse', async () => {
        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(windowAnchorsManager.findAnchor).toHaveBeenCalledTimes(1);
      });

      it('sums the usage in ClickHouse over the window the anchor puts now in when Redis is not populated', async () => {
        const params = UsageQueryParamsFactory({ slug: ANCHORED_METER.slug });
        windowAnchorsManager.findAnchor.mockResolvedValue(
          WindowAnchorRecordFactory({ anchorDate: ANCHOR })
        );

        await usageService.queryUsage(CLIENT_ID, params, NOW);

        expect(meteringEventsManager.sumUsage).toHaveBeenCalledWith({
          clientId: CLIENT_ID,
          slug: params.slug,
          subject: params.subject,
          from: new Date('2026-05-10T00:00:00.000Z'),
          to: new Date('2026-06-10T00:00:00.000Z'),
        });
      });

      it('returns the window the anchor puts now in', async () => {
        windowAnchorsManager.findAnchor.mockResolvedValue(
          WindowAnchorRecordFactory({ anchorDate: ANCHOR })
        );

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(result.windowStart).toBe('2026-05-10T00:00:00.000Z');
        expect(result.windowEnd).toBe('2026-06-10T00:00:00.000Z');
      });

      it('returns the subject’s anchor date', async () => {
        windowAnchorsManager.findAnchor.mockResolvedValue(
          WindowAnchorRecordFactory({ anchorDate: ANCHOR })
        );

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(result.anchorDate).toBe('2026-02-10');
      });

      it('uses the calendar month when the subject has no anchor', async () => {
        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(result.windowStart).toBe('2026-05-01T00:00:00.000Z');
        expect(result.windowEnd).toBe('2026-06-01T00:00:00.000Z');
      });

      it('returns a null anchor date when the subject has no anchor', async () => {
        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
          NOW
        );

        expect(result.anchorDate).toBeNull();
      });

      it('propagates a failure to resolve the anchor', async () => {
        windowAnchorsManager.findAnchor.mockRejectedValue(
          new PostgresError('findAnchors', new Error('timeout'))
        );

        await expect(
          usageService.queryUsage(
            CLIENT_ID,
            UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
            NOW
          )
        ).rejects.toThrow(PostgresError);
      });

      it('does not read Redis when the anchor lookup fails', async () => {
        windowAnchorsManager.findAnchor.mockRejectedValue(
          new PostgresError('findAnchors', new Error('timeout'))
        );

        await expect(
          usageService.queryUsage(
            CLIENT_ID,
            UsageQueryParamsFactory({ slug: ANCHORED_METER.slug }),
            NOW
          )
        ).rejects.toThrow(PostgresError);
        expect(usageCountersManager.findWindowUsage).not.toHaveBeenCalled();
      });
    });

    describe('when the Redis read fails', () => {
      beforeEach(() => {
        usageCountersManager.findWindowUsage.mockRejectedValue(
          new UsageCountersError('findWindowUsage', new Error('timeout'))
        );
      });

      it('falls back to ClickHouse', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
        meteringEventsManager.sumUsage.mockResolvedValue(250);

        const result = await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(result.usage).toBe(250);
      });

      it('logs the Redis failure and counts it in the source metric', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(logger.error).toHaveBeenCalledWith(
          expect.any(UsageCountersError)
        );
        expect(statsd.increment).toHaveBeenCalledWith('metering.usage.source', {
          source: 'clickhouse-redis-error',
        });
      });

      it('records the Redis failure as the usage source in Prometheus', async () => {
        const meter = monthlyMeter();
        meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);

        await usageService.queryUsage(
          CLIENT_ID,
          UsageQueryParamsFactory({ slug: meter.slug }),
          NOW
        );

        expect(
          await incrementedMetricValues(registry, 'metering_usage_source_total')
        ).toEqual([{ value: 1, labels: { source: 'clickhouse-redis-error' } }]);
      });
    });

    it('rejects unknown slugs with MeterNotConfiguredError', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await expect(
        usageService.queryUsage(CLIENT_ID, UsageQueryParamsFactory(), NOW)
      ).rejects.toThrow(MeterNotConfiguredError);
    });

    it('returns usage to a client the meter does not authorize', async () => {
      const meter = StrapiMeterFactory({
        authorizedClients: [{ clientId: 'relay' }],
      });
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(meter);
      usageCountersManager.findWindowUsage.mockResolvedValue({
        ...MONTHLY_WINDOW,
        usage: 250,
      });

      const result = await usageService.queryUsage(
        CLIENT_ID,
        UsageQueryParamsFactory({ slug: meter.slug }),
        NOW
      );

      expect(result.usage).toBe(250);
    });
  });
});
