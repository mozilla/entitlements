/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Test } from '@nestjs/testing';

import { ClickHouseClient } from './clickhouse.client';
import {
  EVENTS_TABLE,
  NOTIFICATIONS_TABLE,
  SESSIONS_TABLE,
  WATERMARKS_TABLE,
} from './metering.constants';
import { ClickHouseError } from './metering.error';
import { MeteringSweepRepository } from './metering-sweep.repository';

describe('MeteringSweepRepository', () => {
  let repository: MeteringSweepRepository;
  let clickHouseClient: jest.Mocked<Pick<ClickHouseClient, 'query' | 'insert'>>;

  const scope = { clientId: 'vpn', slug: 'tokens' };

  beforeEach(async () => {
    clickHouseClient = { query: jest.fn(), insert: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeteringSweepRepository,
        { provide: ClickHouseClient, useValue: clickHouseClient },
      ],
    }).compile();

    repository = moduleRef.get(MeteringSweepRepository);
  });

  describe('findWindowCandidates', () => {
    const params = {
      ...scope,
      from: new Date('2026-05-01T00:00:00.000Z'),
      to: new Date('2026-06-01T00:00:00.000Z'),
      ingestedSince: new Date('2026-05-15T11:58:30.000Z'),
      ingestedUntil: new Date('2026-05-15T12:00:00.000Z'),
      eventTimeFloor: new Date('2026-05-13T11:58:30.000Z'),
      minUsage: 80,
    };

    it('binds the window, activity lookback and prefilter', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findWindowCandidates(params);

      expect(clickHouseClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            clientId: 'vpn',
            slug: 'tokens',
            from: '2026-05-01 00:00:00.000',
            to: '2026-06-01 00:00:00.000',
            ingestedSince: '2026-05-15 11:58:30.000',
            ingestedUntil: '2026-05-15 12:00:00.000',
            eventTimeFloor: '2026-05-13 11:58:30.000',
            minUsage: 80,
          },
        })
      );
    });

    it('restricts the scan to subjects with recent activity', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findWindowCandidates(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain('WITH active AS');
      expect(sql).toContain(
        "ingested_at >= {ingestedSince:DateTime64(3, 'UTC')}"
      );
      expect(sql).toContain(
        "ingested_at < {ingestedUntil:DateTime64(3, 'UTC')}"
      );
      expect(sql).toContain('subject IN (SELECT subject FROM active)');
    });

    it('sums amounts directly because duplicates are dropped at ingest', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findWindowCandidates(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain('sum(amount)');
      expect(sql).not.toContain('event_id_hash');
    });

    it('propagates a ClickHouse failure', async () => {
      clickHouseClient.query.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await expect(repository.findWindowCandidates(params)).rejects.toThrow(
        ClickHouseError
      );
    });
  });

  describe('findSessionCandidates', () => {
    const params = {
      ...scope,
      expiredBefore: new Date('2026-05-15T07:00:00.000Z'),
      to: new Date('2026-05-15T12:00:00.000Z'),
      minUsage: 80,
    };

    it('joins events to the open session so each subject gets its own window', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionCandidates(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain('WITH open_sessions AS');
      expect(sql).toContain('INNER JOIN open_sessions AS s');
      expect(sql).toContain('e.event_time >= s.started_at');
    });

    it('excludes sessions that have already expired', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionCandidates(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain(
        "HAVING started_at > {expiredBefore:DateTime64(3, 'UTC')}"
      );
    });
  });

  describe('findSessionStarts', () => {
    it('spends the shared read budget by default', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionStarts({ ...scope, subjects: ['user-1'] });

      expect(clickHouseClient.query.mock.calls[0][0].budget).toBe('read');
    });

    it('spends the budget the caller passes', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionStarts(
        { ...scope, subjects: ['user-1'] },
        'usageFallback'
      );

      expect(clickHouseClient.query.mock.calls[0][0].budget).toBe(
        'usageFallback'
      );
    });
  });

  describe('findSessionUsage', () => {
    it('binds each session subject and start as parallel arrays', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionUsage({
        ...scope,
        sessions: [
          {
            subject: 'user-1',
            sessionStart: new Date('2026-05-15T09:00:00.000Z'),
          },
          {
            subject: 'user-2',
            sessionStart: new Date('2026-05-15T08:00:00.000Z'),
          },
        ],
        to: new Date('2026-05-15T12:05:00.000Z'),
      });

      expect(clickHouseClient.query.mock.calls[0][0].params).toEqual({
        clientId: 'vpn',
        slug: 'tokens',
        subjects: "['user-1','user-2']",
        starts: "['2026-05-15 09:00:00.000','2026-05-15 08:00:00.000']",
        earliestStart: '2026-05-15 08:00:00.000',
        to: '2026-05-15 12:05:00.000',
      });
    });

    it('counts only events at or after each session start', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSessionUsage({
        ...scope,
        sessions: [
          {
            subject: 'user-1',
            sessionStart: new Date('2026-05-15T09:00:00.000Z'),
          },
        ],
        to: new Date('2026-05-15T12:05:00.000Z'),
      });

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain('sumIf(e.amount, e.event_time >= d.started_at)');
    });
  });

  describe('findLastNotifications', () => {
    it('passes subjects as a bound ClickHouse array', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findLastNotifications({
        ...scope,
        subjects: ['user-1', "o'brien"],
      });

      expect(clickHouseClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({
            subjects: "['user-1','o\\'brien']",
          }),
        })
      );
    });
  });

  describe('advanceWatermark', () => {
    it('writes the watermark row', async () => {
      clickHouseClient.insert.mockResolvedValue(undefined);

      await repository.advanceWatermark({
        ...scope,
        watermark: new Date('2026-05-15T12:00:00.000Z'),
        updatedAt: new Date('2026-05-15T12:00:01.000Z'),
      });

      expect(clickHouseClient.insert).toHaveBeenCalledWith({
        table: WATERMARKS_TABLE,
        rows: [
          {
            client_id: 'vpn',
            slug: 'tokens',
            watermark: '2026-05-15 12:00:00.000',
            updated_at: '2026-05-15 12:00:01.000',
          },
        ],
      });
    });
  });

  describe('recordNotifications', () => {
    it('writes the notification rows', async () => {
      clickHouseClient.insert.mockResolvedValue(undefined);

      await repository.recordNotifications([
        {
          clientId: 'vpn',
          slug: 'tokens',
          subject: 'user-1',
          threshold: 80,
          signingClientId: 'vpn',
          windowId: '2026-05-01T00:00:00.000Z',
          sentAt: new Date('2026-05-15T12:00:00.000Z'),
        },
      ]);

      expect(clickHouseClient.insert).toHaveBeenCalledWith({
        table: NOTIFICATIONS_TABLE,
        rows: [
          {
            client_id: 'vpn',
            slug: 'tokens',
            subject: 'user-1',
            threshold: 80,
            signing_client_id: 'vpn',
            window_id: '2026-05-01T00:00:00.000Z',
            sent_at: '2026-05-15 12:00:00.000',
          },
        ],
      });
    });

    it('stores a null window id as an empty string', async () => {
      clickHouseClient.insert.mockResolvedValue(undefined);

      await repository.recordNotifications([
        {
          clientId: 'vpn',
          slug: 'tokens',
          subject: 'user-1',
          threshold: 80,
          signingClientId: 'vpn',
          windowId: null,
          sentAt: new Date('2026-05-15T12:00:00.000Z'),
        },
      ]);

      expect(clickHouseClient.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          rows: [expect.objectContaining({ window_id: '' })],
        })
      );
    });
  });

  describe('recordSessionStarts', () => {
    it('writes the session rows', async () => {
      clickHouseClient.insert.mockResolvedValue(undefined);

      await repository.recordSessionStarts([
        {
          clientId: 'vpn',
          slug: 'tokens',
          subject: 'user-1',
          sessionStart: new Date('2026-05-15T09:00:00.000Z'),
        },
      ]);

      expect(clickHouseClient.insert).toHaveBeenCalledWith({
        table: SESSIONS_TABLE,
        rows: [
          {
            client_id: 'vpn',
            slug: 'tokens',
            subject: 'user-1',
            session_start: '2026-05-15 09:00:00.000',
          },
        ],
      });
    });
  });

  describe('findWatermark', () => {
    it('binds the meter key', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findWatermark(scope);

      expect(clickHouseClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { clientId: 'vpn', slug: 'tokens' },
        })
      );
    });

    it('breaks updated_at ties on the watermark itself', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findWatermark(scope);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain('argMax(watermark, (updated_at, watermark))');
    });

    it('returns null when no watermark has been recorded', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await expect(repository.findWatermark(scope)).resolves.toBeNull();
    });

    it('returns the recorded watermark', async () => {
      clickHouseClient.query.mockResolvedValue([
        { watermark: '2026-05-15T11:55:00.000Z' },
      ]);

      await expect(repository.findWatermark(scope)).resolves.toBe(
        '2026-05-15T11:55:00.000Z'
      );
    });
  });

  describe('findAnchoredCandidates', () => {
    const params = {
      ...scope,
      windows: [
        {
          subject: 'user-1',
          windowStart: new Date('2026-05-10T00:00:00.000Z'),
          windowEnd: new Date('2026-06-10T00:00:00.000Z'),
        },
        {
          subject: "o'brien",
          windowStart: new Date('2026-05-01T00:00:00.000Z'),
          windowEnd: new Date('2026-06-01T00:00:00.000Z'),
        },
      ],
      earliestWindowStart: new Date('2026-04-15T00:00:00.000Z'),
      minUsage: 80,
    };

    it('binds each subject’s window as parallel arrays', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findAnchoredCandidates(params);

      expect(clickHouseClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          params: {
            clientId: 'vpn',
            slug: 'tokens',
            subjects: "['user-1','o\\'brien']",
            windowStarts:
              "['2026-05-10 00:00:00.000','2026-05-01 00:00:00.000']",
            windowEnds: "['2026-06-10 00:00:00.000','2026-06-01 00:00:00.000']",
            earliestWindowStart: '2026-04-15 00:00:00.000',
            minUsage: 80,
          },
        })
      );
    });

    it('sums the events inside each subject’s window', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findAnchoredCandidates(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain(`FROM ${EVENTS_TABLE} AS e`);
      expect(sql).toContain('e.event_time >= w.window_start');
      expect(sql).toContain('e.event_time < w.window_end');
    });

    it('returns the candidate rows', async () => {
      clickHouseClient.query.mockResolvedValue([
        { subject: 'user-1', usage: 90 },
      ]);

      await expect(repository.findAnchoredCandidates(params)).resolves.toEqual([
        { subject: 'user-1', usage: 90 },
      ]);
    });

    it('propagates a ClickHouse failure', async () => {
      clickHouseClient.query.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await expect(repository.findAnchoredCandidates(params)).rejects.toThrow(
        ClickHouseError
      );
    });
  });

  describe('findActiveMeters', () => {
    const params = { ingestedSince: new Date('2026-05-14T12:00:00.000Z') };

    it('binds the ingest lookback', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findActiveMeters(params);

      expect(clickHouseClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { ingestedSince: '2026-05-14 12:00:00.000' },
        })
      );
    });

    it('reads recent events and every recorded watermark', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findActiveMeters(params);

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain(`FROM ${EVENTS_TABLE}`);
      expect(sql).toContain(`FROM ${WATERMARKS_TABLE}`);
      expect(sql).toContain(
        "ingested_at >= {ingestedSince:DateTime64(3, 'UTC')}"
      );
    });

    it('maps rows to meter keys', async () => {
      clickHouseClient.query.mockResolvedValue([
        { client_id: 'relay', slug: 'bandwidth' },
        { client_id: 'vpn', slug: 'tokens' },
      ]);

      await expect(repository.findActiveMeters(params)).resolves.toEqual([
        { clientId: 'relay', slug: 'bandwidth' },
        { clientId: 'vpn', slug: 'tokens' },
      ]);
    });

    it('propagates a ClickHouse failure', async () => {
      clickHouseClient.query.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await expect(repository.findActiveMeters(params)).rejects.toThrow(
        ClickHouseError
      );
    });
  });

  describe('findSweptMeters', () => {
    it('reads only recorded watermarks', async () => {
      clickHouseClient.query.mockResolvedValue([]);

      await repository.findSweptMeters();

      const { sql } = clickHouseClient.query.mock.calls[0][0];
      expect(sql).toContain(`FROM ${WATERMARKS_TABLE}`);
      expect(sql).not.toContain(`FROM ${EVENTS_TABLE}`);
    });

    it('maps rows to meter keys', async () => {
      clickHouseClient.query.mockResolvedValue([
        { client_id: 'relay', slug: 'bandwidth' },
        { client_id: 'vpn', slug: 'tokens' },
      ]);

      await expect(repository.findSweptMeters()).resolves.toEqual([
        { clientId: 'relay', slug: 'bandwidth' },
        { clientId: 'vpn', slug: 'tokens' },
      ]);
    });

    it('propagates a ClickHouse failure', async () => {
      clickHouseClient.query.mockRejectedValue(
        new ClickHouseError('query', new Error('timeout'))
      );

      await expect(repository.findSweptMeters()).rejects.toThrow(
        ClickHouseError
      );
    });
  });
});
