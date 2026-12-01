/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Test } from '@nestjs/testing';

import {
  recordingRedisPipeline,
  rejectingRedisPipeline,
  type RecordedRedisCommand,
} from '../testing';
import {
  MockMeteringRedisConfig,
  MeteringRedisConfig,
} from './metering-redis.config';
import { MeteringRedisClient } from './metering-redis.provider';
import { UsageCountersError } from './metering.error';
import type { CounterWrites, MeteringRedis } from './metering.types';
import { UsageCountersManager } from './usage-counters.manager';
import type { RefillProgress } from './utils/refillUnits';

const KEY = { clientId: 'vpn', slug: 'chat', subject: 'user-1' };
const NOW = new Date('2026-11-05T13:37:00.000Z');
const POPULATED = '2026-11-05T00:00:00.000Z';
const SESSION_DURATION_MS = 5 * 60 * 60 * 1000;
const NO_COUNTER_WRITES: CounterWrites = {
  increments: [],
  expiries: [],
  sessionEvents: [],
};

describe('UsageCountersManager', () => {
  let manager: UsageCountersManager;
  let redis: jest.Mocked<
    Pick<
      MeteringRedis,
      'pipeline' | 'multi' | 'del' | 'info' | 'quit' | 'disconnect'
    >
  >;
  let commands: RecordedRedisCommand[];

  function replyWith(replies: Array<[Error | null, unknown]>) {
    redis.pipeline.mockReturnValueOnce(
      recordingRedisPipeline(replies, commands)
    );
  }

  function replyToMultiWith(replies: Array<[Error | null, unknown]>) {
    redis.multi.mockReturnValueOnce(recordingRedisPipeline(replies, commands));
  }

  beforeEach(async () => {
    commands = [];
    redis = {
      pipeline: jest.fn(),
      multi: jest.fn(),
      del: jest.fn().mockResolvedValue(1),
      info: jest.fn(),
      quit: jest.fn().mockResolvedValue('OK'),
      disconnect: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        UsageCountersManager,
        { provide: MeteringRedisConfig, useValue: MockMeteringRedisConfig },
        { provide: MeteringRedisClient, useValue: redis },
      ],
    }).compile();

    manager = moduleRef.get(UsageCountersManager);
  });

  describe('findWindowUsage', () => {
    describe('calendar windows', () => {
      it('sums the day fields of the month', async () => {
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, ['3', null, '4']],
        ]);

        await expect(
          manager.findWindowUsage(
            KEY,
            { kind: 'calendar', period: 'monthly' },
            NOW
          )
        ).resolves.toEqual({
          usage: 7,
          windowStart: new Date('2026-11-01T00:00:00.000Z'),
          windowEnd: new Date('2026-12-01T00:00:00.000Z'),
        });
      });

      it('reads both readiness markers and every day of the month in one round trip', async () => {
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, []],
        ]);

        await manager.findWindowUsage(
          KEY,
          { kind: 'calendar', period: 'monthly' },
          NOW
        );

        expect(redis.pipeline).toHaveBeenCalledTimes(1);
        expect(commands.slice(0, 2)).toEqual([
          { command: 'get', args: ['redis-counters-populated'] },
          { command: 'get', args: ['redis-fully-populated'] },
        ]);
        expect(commands[2].command).toBe('hmget');
        expect(commands[2].args).toHaveLength(31);
        expect(commands[2].args.slice(0, 3)).toEqual([
          'usage-days:["vpn","chat","user-1","2026-11"]',
          'd1',
          'd2',
        ]);
      });

      it('returns zero usage for a subject with no counters', async () => {
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, [null, null]],
        ]);

        const result = await manager.findWindowUsage(
          KEY,
          { kind: 'calendar', period: 'daily' },
          NOW
        );

        expect(result?.usage).toBe(0);
      });

      it('returns undefined while neither readiness marker is set', async () => {
        replyWith([
          [null, null],
          [null, null],
          [null, ['3']],
        ]);

        await expect(
          manager.findWindowUsage(
            KEY,
            { kind: 'calendar', period: 'daily' },
            NOW
          )
        ).resolves.toBeUndefined();
      });

      it('reads the counters when only the marker of older pods is set', async () => {
        replyWith([
          [null, null],
          [null, POPULATED],
          [null, ['3']],
        ]);

        const result = await manager.findWindowUsage(
          KEY,
          { kind: 'calendar', period: 'daily' },
          NOW
        );

        expect(result?.usage).toBe(3);
      });
    });

    describe('sliding windows', () => {
      it('sums the hour fields of the window', async () => {
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, ['1', '2', null, '4', '5']],
        ]);

        const result = await manager.findWindowUsage(
          KEY,
          { kind: 'sliding', durationMs: 5 * 60 * 60 * 1000 },
          NOW
        );

        expect(result).toEqual({
          usage: 12,
          windowStart: new Date('2026-11-05T09:00:00.000Z'),
          windowEnd: new Date('2026-11-05T14:00:00.000Z'),
        });
        expect(commands[2]).toEqual({
          command: 'hmget',
          args: [
            'usage-hours:["vpn","chat","user-1","2026-11-05"]',
            'h9',
            'h10',
            'h11',
            'h12',
            'h13',
          ],
        });
      });
    });

    describe('session windows', () => {
      it('returns the usage of an open session', async () => {
        const start = Date.parse('2026-11-05T12:00:00.000Z');
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, [String(start), '9']],
        ]);

        await expect(
          manager.findWindowUsage(
            KEY,
            { kind: 'session', durationMs: SESSION_DURATION_MS },
            NOW
          )
        ).resolves.toEqual({
          usage: 9,
          windowStart: new Date(start),
          windowEnd: new Date(start + SESSION_DURATION_MS),
        });
        expect(commands[2]).toEqual({
          command: 'hmget',
          args: ['session:["vpn","chat","user-1"]', 'start', 'usage'],
        });
      });

      it('returns an empty window starting now when the session has ended', async () => {
        const start = Date.parse('2026-11-05T06:00:00.000Z');
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, [String(start), '9']],
        ]);

        await expect(
          manager.findWindowUsage(
            KEY,
            { kind: 'session', durationMs: SESSION_DURATION_MS },
            NOW
          )
        ).resolves.toEqual({
          usage: 0,
          windowStart: NOW,
          windowEnd: new Date(NOW.getTime() + SESSION_DURATION_MS),
        });
      });

      it('returns an empty window starting now when the subject has no session', async () => {
        replyWith([
          [null, POPULATED],
          [null, null],
          [null, [null, null]],
        ]);

        const result = await manager.findWindowUsage(
          KEY,
          { kind: 'session', durationMs: SESSION_DURATION_MS },
          NOW
        );

        expect(result?.usage).toBe(0);
        expect(result?.windowStart).toEqual(NOW);
      });

      it('returns undefined while neither readiness marker is set', async () => {
        replyWith([
          [null, null],
          [null, null],
          [null, [null, null]],
        ]);

        await expect(
          manager.findWindowUsage(
            KEY,
            { kind: 'session', durationMs: SESSION_DURATION_MS },
            NOW
          )
        ).resolves.toBeUndefined();
      });
    });

    it('wraps a Redis failure in UsageCountersError', async () => {
      redis.pipeline.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('timeout'))
      );

      await expect(
        manager.findWindowUsage(KEY, { kind: 'calendar', period: 'daily' }, NOW)
      ).rejects.toThrow(UsageCountersError);
    });
  });

  describe('findSessionStarts', () => {
    const meterKey = { clientId: 'vpn', slug: 'chat' };

    it('returns the counted start of each subject that has a session', async () => {
      const start = Date.parse('2026-11-05T12:00:00.000Z');
      replyWith([
        [null, [String(start)]],
        [null, [null]],
      ]);

      await expect(
        manager.findSessionStarts(meterKey, ['user-1', 'user-2'])
      ).resolves.toEqual(new Map([['user-1', new Date(start)]]));
      expect(commands).toEqual([
        {
          command: 'hmget',
          args: ['session:["vpn","chat","user-1"]', 'start'],
        },
        {
          command: 'hmget',
          args: ['session:["vpn","chat","user-2"]', 'start'],
        },
      ]);
    });

    it('makes no Redis call for no subjects', async () => {
      await expect(manager.findSessionStarts(meterKey, [])).resolves.toEqual(
        new Map()
      );
      expect(redis.pipeline).not.toHaveBeenCalled();
    });

    it('wraps a Redis failure in UsageCountersError', async () => {
      redis.pipeline.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('timeout'))
      );

      await expect(
        manager.findSessionStarts(meterKey, ['user-1'])
      ).rejects.toThrow(UsageCountersError);
    });
  });

  describe('isIngestAllowed', () => {
    const RUN_ID = 'abc123';

    beforeEach(() => {
      redis.info.mockResolvedValue(`# Server\r\nrun_id:${RUN_ID}\r\n`);
    });

    function markers(
      counters: string | null,
      dedupe: string | null,
      fully: string | null,
      paused: string | null,
      runId: string | null
    ): void {
      replyWith([
        [null, counters],
        [null, dedupe],
        [null, fully],
        [null, paused],
        [null, runId],
      ]);
    }

    it('allows ingest when counters and dedupe keys are populated, not paused, and the run id is recorded', async () => {
      markers(POPULATED, POPULATED, null, null, RUN_ID);

      await expect(manager.isIngestAllowed()).resolves.toBe(true);
    });

    it('allows ingest when only the marker of older pods is set', async () => {
      markers(null, null, POPULATED, null, RUN_ID);

      await expect(manager.isIngestAllowed()).resolves.toBe(true);
    });

    it('refuses ingest while only the counters are populated', async () => {
      markers(POPULATED, null, null, null, RUN_ID);

      await expect(manager.isIngestAllowed()).resolves.toBe(false);
    });

    it('refuses ingest while Redis is not populated', async () => {
      markers(null, null, null, null, null);

      await expect(manager.isIngestAllowed()).resolves.toBe(false);
    });

    it('refuses ingest while a refill has paused it', async () => {
      markers(POPULATED, POPULATED, null, '2026-05-15T12:01:00.000Z', RUN_ID);

      await expect(manager.isIngestAllowed()).resolves.toBe(false);
    });

    it('refuses ingest when the Redis run id differs from the recorded one, as after a failover', async () => {
      markers(POPULATED, POPULATED, null, null, 'old-run-id');

      await expect(manager.isIngestAllowed()).resolves.toBe(false);
    });

    it('refuses ingest when INFO server has no run id', async () => {
      redis.info.mockResolvedValue('# Server\r\nredis_version:7.2.17\r\n');
      markers(POPULATED, POPULATED, null, null, RUN_ID);

      await expect(manager.isIngestAllowed()).resolves.toBe(false);
    });

    it('reads the markers in one round trip', async () => {
      markers(null, null, null, null, null);

      await manager.isIngestAllowed();

      expect(commands).toEqual([
        { command: 'get', args: ['redis-counters-populated'] },
        { command: 'get', args: ['redis-dedupe-populated'] },
        { command: 'get', args: ['redis-fully-populated'] },
        { command: 'get', args: ['ingest-paused'] },
        { command: 'get', args: ['redis-run-id'] },
      ]);
    });

    it('reads the run id from INFO server', async () => {
      markers(null, null, null, null, null);

      await manager.isIngestAllowed();

      expect(redis.info).toHaveBeenCalledWith('server');
    });

    it('wraps a rejected pipeline in UsageCountersError', async () => {
      redis.pipeline.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('connection closed'))
      );

      await expect(manager.isIngestAllowed()).rejects.toThrow(
        UsageCountersError
      );
    });

    it('wraps a rejected INFO in UsageCountersError', async () => {
      redis.info.mockRejectedValue(new Error('connection closed'));
      markers(POPULATED, POPULATED, null, null, RUN_ID);

      await expect(manager.isIngestAllowed()).rejects.toThrow(
        UsageCountersError
      );
    });
  });

  describe('claim', () => {
    it('returns claimed for keys that were newly set', async () => {
      replyWith([
        [null, 'OK'],
        [null, 'claimed'],
        [null, 'OK'],
        [null, 'claimed'],
      ]);

      await expect(manager.claim(['vpn:e1', 'vpn:e2'])).resolves.toEqual([
        'claimed',
        'claimed',
      ]);
    });

    it('claims and reads each key in a single round trip', async () => {
      replyWith([
        [null, 'OK'],
        [null, 'claimed'],
      ]);

      await manager.claim(['vpn:e1']);

      expect(redis.pipeline).toHaveBeenCalledTimes(1);
      expect(commands).toEqual([
        {
          command: 'set',
          args: [
            'vpn:e1',
            'claimed',
            'EX',
            MockMeteringRedisConfig.claimTtlSeconds,
            'NX',
          ],
        },
        { command: 'get', args: ['vpn:e1'] },
      ]);
    });

    it('marks an already-stored key as a duplicate', async () => {
      replyWith([
        [null, null],
        [null, 'stored'],
      ]);

      await expect(manager.claim(['vpn:e1'])).resolves.toEqual(['duplicate']);
    });

    it('marks a key claimed by an unfinished batch as pending', async () => {
      replyWith([
        [null, null],
        [null, 'claimed'],
      ]);

      await expect(manager.claim(['vpn:e1'])).resolves.toEqual(['pending']);
    });

    it('keeps statuses aligned when claims and duplicates are mixed', async () => {
      replyWith([
        [null, null],
        [null, 'stored'],
        [null, 'OK'],
        [null, 'claimed'],
        [null, null],
        [null, 'claimed'],
      ]);

      await expect(
        manager.claim(['vpn:e1', 'vpn:e2', 'vpn:e3'])
      ).resolves.toEqual(['duplicate', 'claimed', 'pending']);
    });

    it('makes no redis calls for an empty key list', async () => {
      await expect(manager.claim([])).resolves.toEqual([]);

      expect(redis.pipeline).not.toHaveBeenCalled();
    });

    it('wraps a rejected pipeline in UsageCountersError', async () => {
      redis.pipeline.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('connection closed'))
      );

      await expect(manager.claim(['vpn:e1'])).rejects.toThrow(
        UsageCountersError
      );
    });

    it('wraps a per-command redis error in UsageCountersError', async () => {
      replyWith([[new Error('OOM'), null]]);

      await expect(manager.claim(['vpn:e1'])).rejects.toThrow(
        UsageCountersError
      );
    });
  });

  describe('confirm', () => {
    it('re-sets each key as stored with the full dedupe TTL', async () => {
      replyToMultiWith([[null, 'OK']]);

      await manager.confirm(['vpn:e1'], NO_COUNTER_WRITES);

      expect(commands).toEqual([
        {
          command: 'set',
          args: [
            'vpn:e1',
            'stored',
            'EX',
            MockMeteringRedisConfig.dedupeTtlSeconds,
          ],
        },
      ]);
    });

    it('writes the counters in the same transaction as the dedupe keys', async () => {
      replyToMultiWith([
        [null, 'OK'],
        [null, 7],
        [null, 1],
      ]);

      await manager.confirm(['vpn:e1'], {
        increments: [{ key: 'usage-days:k', field: 'd15', amount: 7 }],
        expiries: [{ key: 'usage-days:k', expireAtSeconds: 1_780_000_000 }],
        sessionEvents: [],
      });

      expect(redis.multi).toHaveBeenCalledTimes(1);
      expect(commands.slice(1)).toEqual([
        { command: 'hincrby', args: ['usage-days:k', 'd15', 7] },
        { command: 'expireat', args: ['usage-days:k', 1_780_000_000] },
      ]);
    });

    it('applies session events in one script call with keys first and three values per event', async () => {
      replyToMultiWith([
        [null, 'OK'],
        [null, 1],
      ]);

      await manager.confirm(['vpn:e1'], {
        ...NO_COUNTER_WRITES,
        sessionEvents: [
          {
            key: 'session:k',
            eventTimeMs: 1_779_000_000_000,
            amount: 3,
            durationMs: 18_000_000,
          },
        ],
      });

      const evalCommand = commands.find(({ command }) => command === 'eval');
      expect(evalCommand?.args.slice(1)).toEqual([
        1,
        'session:k',
        1_779_000_000_000,
        3,
        18_000_000,
      ]);
    });

    it('makes no redis calls for an empty key list', async () => {
      await manager.confirm([], NO_COUNTER_WRITES);

      expect(redis.multi).not.toHaveBeenCalled();
    });

    it('wraps a rejected transaction in UsageCountersError', async () => {
      redis.multi.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('EXECABORT'))
      );

      await expect(
        manager.confirm(['vpn:e1'], NO_COUNTER_WRITES)
      ).rejects.toThrow(UsageCountersError);
    });
  });

  describe('release', () => {
    it('deletes the claimed keys', async () => {
      await manager.release(['vpn:e1', 'vpn:e2']);

      expect(redis.del).toHaveBeenCalledWith('vpn:e1', 'vpn:e2');
    });

    it('makes no redis calls for an empty key list', async () => {
      await manager.release([]);

      expect(redis.del).not.toHaveBeenCalled();
    });

    it('wraps a redis failure in UsageCountersError', async () => {
      redis.del.mockRejectedValue(new Error('connection closed'));

      await expect(manager.release(['vpn:e1'])).rejects.toThrow(
        UsageCountersError
      );
    });
  });

  describe('findRedisRunId', () => {
    it('reads the run id from INFO server', async () => {
      redis.info.mockResolvedValue(
        '# Server\r\nredis_version:7.2.17\r\nrun_id:abc123\r\ntcp_port:6379\r\n'
      );

      await expect(manager.findRedisRunId()).resolves.toBe('abc123');
      expect(redis.info).toHaveBeenCalledWith('server');
    });

    it('fails when INFO server has no run id', async () => {
      redis.info.mockResolvedValue('# Server\r\nredis_version:7.2.17\r\n');

      await expect(manager.findRedisRunId()).rejects.toThrow(
        UsageCountersError
      );
    });

    it('wraps a Redis failure in UsageCountersError', async () => {
      redis.info.mockRejectedValue(new Error('connection closed'));

      await expect(manager.findRedisRunId()).rejects.toThrow(
        UsageCountersError
      );
    });
  });

  describe('findPopulationState', () => {
    it('reads the markers', async () => {
      replyWith([
        [null, 'abc123'],
        [null, null],
        [null, null],
        [null, 'abc123'],
        [null, '2026-11-05T13:36:00.000Z'],
      ]);

      await expect(manager.findPopulationState()).resolves.toEqual({
        countersPopulated: true,
        countersRunId: 'abc123',
        dedupePopulated: false,
        runId: 'abc123',
        checkedAt: new Date('2026-11-05T13:36:00.000Z'),
      });
    });

    it('treats the marker of older pods as both counters and dedupe keys populated', async () => {
      replyWith([
        [null, null],
        [null, null],
        [null, POPULATED],
        [null, 'abc123'],
        [null, null],
      ]);

      await expect(manager.findPopulationState()).resolves.toEqual({
        countersPopulated: true,
        countersRunId: null,
        dedupePopulated: true,
        runId: 'abc123',
        checkedAt: null,
      });
    });

    it('reports an empty Redis', async () => {
      replyWith([
        [null, null],
        [null, null],
        [null, null],
        [null, null],
        [null, null],
      ]);

      await expect(manager.findPopulationState()).resolves.toEqual({
        countersPopulated: false,
        countersRunId: null,
        dedupePopulated: false,
        runId: null,
        checkedAt: null,
      });
    });
  });

  describe('findMeterWindowFingerprints', () => {
    it('maps each slug to its stored fingerprint', async () => {
      replyWith([
        [null, '{"kind":"calendar","period":"monthly"}'],
        [null, null],
      ]);

      await expect(
        manager.findMeterWindowFingerprints(['chat', 'new'])
      ).resolves.toEqual(
        new Map([
          ['chat', '{"kind":"calendar","period":"monthly"}'],
          ['new', null],
        ])
      );
    });

    it('makes no Redis call for no slugs', async () => {
      await expect(manager.findMeterWindowFingerprints([])).resolves.toEqual(
        new Map()
      );
      expect(redis.pipeline).not.toHaveBeenCalled();
    });
  });

  describe('state writes', () => {
    it('records meter window fingerprints without a TTL', async () => {
      replyWith([[null, 'OK']]);

      await manager.recordMeterWindowFingerprints(
        new Map([['chat', '{"kind":"calendar","period":"monthly"}']])
      );

      expect(commands).toEqual([
        {
          command: 'set',
          args: [
            'meter-window:["chat"]',
            '{"kind":"calendar","period":"monthly"}',
          ],
        },
      ]);
    });

    it('pauses ingest with a safety TTL', async () => {
      replyWith([[null, 'OK']]);

      await manager.pauseIngest(3600, NOW);

      expect(commands).toEqual([
        {
          command: 'set',
          args: ['ingest-paused', NOW.toISOString(), 'EX', 3600],
        },
      ]);
    });

    it('resumes ingest by deleting the pause marker', async () => {
      replyWith([[null, 1]]);

      await manager.resumeIngest();

      expect(commands).toEqual([{ command: 'del', args: ['ingest-paused'] }]);
    });

    it('marks the counters populated with the run id they were built in', async () => {
      replyWith([[null, 'OK']]);

      await manager.markCountersPopulated('abc123');

      expect(commands).toEqual([
        { command: 'set', args: ['redis-counters-populated', 'abc123'] },
      ]);
    });

    it('marks Redis fully populated for current and older pods together with the run id and check time', async () => {
      replyWith([
        [null, 'OK'],
        [null, 'OK'],
        [null, 'OK'],
        [null, 'OK'],
        [null, 'OK'],
      ]);

      await manager.markFullyPopulated('abc123', NOW);

      expect(commands).toEqual([
        { command: 'set', args: ['redis-counters-populated', 'abc123'] },
        {
          command: 'set',
          args: ['redis-dedupe-populated', NOW.toISOString()],
        },
        { command: 'set', args: ['redis-fully-populated', NOW.toISOString()] },
        { command: 'set', args: ['redis-run-id', 'abc123'] },
        { command: 'set', args: ['redis-checked-at', NOW.toISOString()] },
      ]);
    });

    it('records the run id and check time', async () => {
      replyWith([
        [null, 'OK'],
        [null, 'OK'],
      ]);

      await manager.markChecked('abc123', NOW);

      expect(commands).toEqual([
        { command: 'set', args: ['redis-run-id', 'abc123'] },
        { command: 'set', args: ['redis-checked-at', NOW.toISOString()] },
      ]);
    });

    it('wraps a Redis failure in UsageCountersError', async () => {
      redis.pipeline.mockReturnValueOnce(
        rejectingRedisPipeline(new Error('OOM'))
      );

      await expect(manager.resumeIngest()).rejects.toThrow(UsageCountersError);
    });
  });

  describe('refill progress', () => {
    const PROGRESS: RefillProgress = {
      id: 'progress-1',
      mode: 'refill',
      runId: 'abc123',
      startedAtMs: NOW.getTime(),
      touchedSinceMs: null,
      dedupeSinceMs: NOW.getTime() - 90_000_000,
      subjectBounds: { '["vpn","chat"]': ['user-m'] },
      finishedUnits: ['dedupe:1'],
    };

    it('records the progress with a TTL', async () => {
      replyWith([[null, 'OK']]);

      await manager.recordRefillProgress(PROGRESS, 21_600);

      expect(commands).toEqual([
        {
          command: 'set',
          args: ['refill-progress', JSON.stringify(PROGRESS), 'EX', 21_600],
        },
      ]);
    });

    it('reads back recorded progress', async () => {
      replyWith([[null, JSON.stringify(PROGRESS)]]);

      await expect(manager.findRefillProgress()).resolves.toEqual(PROGRESS);
    });

    it('returns null when there is no progress', async () => {
      replyWith([[null, null]]);

      await expect(manager.findRefillProgress()).resolves.toBeNull();
    });

    it('returns null for progress that does not match its schema', async () => {
      replyWith([[null, JSON.stringify({ id: 'progress-1' })]]);

      await expect(manager.findRefillProgress()).resolves.toBeNull();
    });

    it('returns null for progress that is not JSON', async () => {
      replyWith([[null, 'not json']]);

      await expect(manager.findRefillProgress()).resolves.toBeNull();
    });

    it('clears the progress', async () => {
      replyWith([[null, 1]]);

      await manager.clearRefillProgress();

      expect(commands).toEqual([{ command: 'del', args: ['refill-progress'] }]);
    });
  });

  describe('rebuild writes', () => {
    it('sets counter totals and their expiries', async () => {
      replyWith([
        [null, 1],
        [null, 1],
      ]);

      await manager.writeCounterTotals(
        [{ key: 'usage-days:k', field: 'd5', amount: 12 }],
        [{ key: 'usage-days:k', expireAtSeconds: 1_780_000_000 }]
      );

      expect(commands).toEqual([
        { command: 'hset', args: ['usage-days:k', 'd5', 12] },
        { command: 'expireat', args: ['usage-days:k', 1_780_000_000] },
      ]);
    });

    it('sets session state and its expiry', async () => {
      replyWith([
        [null, 2],
        [null, 1],
      ]);

      await manager.writeSessions([
        {
          ...KEY,
          sessionStart: new Date('2026-11-05T12:00:00.000Z'),
          usage: 9,
          expireAtSeconds: 1_780_000_000,
        },
      ]);

      expect(commands).toEqual([
        {
          command: 'hset',
          args: [
            'session:["vpn","chat","user-1"]',
            'start',
            Date.parse('2026-11-05T12:00:00.000Z'),
            'usage',
            9,
          ],
        },
        {
          command: 'expireat',
          args: ['session:["vpn","chat","user-1"]', 1_780_000_000],
        },
      ]);
    });

    it('sets dedupe keys as stored with their remaining TTL', async () => {
      replyWith([[null, 'OK']]);

      await manager.writeDedupeKeys([
        { key: 'dedupe:["vpn","1"]', ttlSeconds: 500 },
      ]);

      expect(commands).toEqual([
        { command: 'set', args: ['dedupe:["vpn","1"]', 'stored', 'EX', 500] },
      ]);
    });

    it.each([
      [
        'counter totals',
        (m: UsageCountersManager) => m.writeCounterTotals([], []),
      ],
      ['sessions', (m: UsageCountersManager) => m.writeSessions([])],
      ['dedupe keys', (m: UsageCountersManager) => m.writeDedupeKeys([])],
    ])('makes no Redis call for empty %s', async (_, write) => {
      await write(manager);

      expect(redis.pipeline).not.toHaveBeenCalled();
    });
  });

  describe('onApplicationShutdown', () => {
    it('quits the redis connection', async () => {
      await manager.onApplicationShutdown();

      expect(redis.quit).toHaveBeenCalled();
    });

    it('force-disconnects when quit fails', async () => {
      redis.quit.mockRejectedValue(new Error('connection closed'));

      await manager.onApplicationShutdown();

      expect(redis.disconnect).toHaveBeenCalled();
    });
  });
});
