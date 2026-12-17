/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'reflect-metadata';

import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';

import { Logger } from '@nestjs/common';
import type { Registry } from '@prometheus-io/client';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { z } from 'zod';

import { StatsD } from '@entitlements/shared/metrics/statsd';

import { ClickHouseClient } from './clickhouse.client';
import { ClickHouseConfig } from './clickhouse.config';
import { ClickHouseMetrics } from './clickhouse.metrics';
import {
  ClickHouseError,
  ClickHouseRateLimitError,
  ClickHouseTableNameError,
} from './metering.error';
import type { ClickHouseRateLimiters } from './metering.types';
import { incrementedMetricValues, testMetrics } from '../testing';

const rowSchema = z.object({ subject: z.string(), usage: z.number() });

describe('ClickHouseClient', () => {
  let client: ClickHouseClient;
  let fetchMock: jest.SpyInstance;
  let statsd: StatsD;
  let increment: jest.SpyInstance;
  let logger: Logger;
  let warn: jest.SpyInstance;
  let rateLimiters: ClickHouseRateLimiters;
  let registry: Registry;
  let metrics: ClickHouseMetrics;

  const config: ClickHouseConfig = {
    url: 'https://clickhouse.example.com:8443',
    database: 'metering',
    username: 'metering_rw',
    password: 'secret-value',
    requestTimeoutMs: 5_000,
    maxExecutionTimeSeconds: 7,
    maxThreads: 3,
    maxMemoryUsageBytes: 111_000,
    maxBytesBeforeExternalGroupBy: 55_000,
    maxReadsPerSecond: 2,
    maxWritesPerSecond: 1,
    maxUsageFallbackReadsPerSecond: 1,
  };

  function respondWith(body: string, status = 200): void {
    fetchMock.mockResolvedValue(
      new Response(body, { status, statusText: status === 200 ? 'OK' : 'Bad' })
    );
  }

  function requestUrl(): URL {
    return new URL(String(fetchMock.mock.calls[0][0]));
  }

  function requestInit(): RequestInit {
    return fetchMock.mock.calls[0][1];
  }

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
    statsd = new StatsD({ mock: true });
    increment = jest.spyOn(statsd, 'increment');
    logger = new Logger();
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    rateLimiters = {
      read: new RateLimiterMemory({
        points: config.maxReadsPerSecond,
        duration: 60,
      }),
      write: new RateLimiterMemory({
        points: config.maxWritesPerSecond,
        duration: 60,
      }),
      usageFallback: new RateLimiterMemory({
        points: config.maxUsageFallbackReadsPerSecond,
        duration: 60,
      }),
    };
    ({ registry, metrics } = testMetrics(ClickHouseMetrics));
    client = new ClickHouseClient(
      config,
      statsd,
      metrics,
      rateLimiters,
      logger
    );
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  describe('query', () => {
    it('parses JSONEachRow output into validated rows', async () => {
      respondWith(
        '{"subject":"user-1","usage":10}\n{"subject":"user-2","usage":4}\n'
      );

      const rows = await client.query({ sql: 'SELECT 1', rowSchema });

      expect(rows).toEqual([
        { subject: 'user-1', usage: 10 },
        { subject: 'user-2', usage: 4 },
      ]);
    });

    it('returns an empty array for an empty result', async () => {
      respondWith('');

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).resolves.toEqual([]);
    });

    it('requests JSONEachRow and applies the configured execution settings', async () => {
      respondWith('');

      await client.query({ sql: 'SELECT 1', rowSchema });

      const url = requestUrl();
      expect(url.searchParams.get('default_format')).toBe('JSONEachRow');
      expect(url.searchParams.get('max_execution_time')).toBe('7');
      expect(url.searchParams.get('max_threads')).toBe('3');
      expect(url.searchParams.get('max_memory_usage')).toBe('111000');
      expect(url.searchParams.get('max_bytes_before_external_group_by')).toBe(
        '55000'
      );
    });

    it('sends the sql as the request body', async () => {
      respondWith('');

      await client.query({ sql: 'SELECT sum(amount) FROM t', rowSchema });

      expect(requestInit().body).toBe('SELECT sum(amount) FROM t');
    });

    it('passes bound parameters as param_ query arguments', async () => {
      respondWith('');

      await client.query({
        sql: 'SELECT 1 WHERE slug = {slug:String}',
        rowSchema,
        params: { slug: 'tokens', limit: 5 },
      });

      const url = requestUrl();
      expect(url.searchParams.get('param_slug')).toBe('tokens');
      expect(url.searchParams.get('param_limit')).toBe('5');
    });

    it('sends the credentials as ClickHouse headers', async () => {
      respondWith('');

      await client.query({ sql: 'SELECT 1', rowSchema });

      expect(requestInit().headers).toEqual(
        expect.objectContaining({
          'X-ClickHouse-User': 'metering_rw',
          'X-ClickHouse-Key': 'secret-value',
          'X-ClickHouse-Database': 'metering',
        })
      );
    });

    it('omits the key header when no password is configured', async () => {
      respondWith('');
      const noPassword = new ClickHouseClient(
        {
          ...config,
          password: undefined,
        },
        statsd,
        metrics,
        rateLimiters,
        logger
      );

      await noPassword.query({ sql: 'SELECT 1', rowSchema });

      expect(requestInit().headers).not.toHaveProperty('X-ClickHouse-Key');
    });

    it('throws ClickHouseError on a non-2xx response', async () => {
      respondWith('Code: 62. DB::Exception: Syntax error', 400);

      await expect(
        client.query({ sql: 'SELECT bad', rowSchema })
      ).rejects.toThrow(ClickHouseError);
    });

    it('throws ClickHouseError when the transport fails', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseError);
    });

    it('throws ClickHouseError when a row fails schema validation', async () => {
      respondWith('{"subject":"user-1","usage":"not-a-number"}\n');

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseError);
    });

    it('throws ClickHouseError when a row is not valid JSON', async () => {
      respondWith('{"subject":\n');

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseError);
    });
  });

  describe('insert', () => {
    it('sends rows as newline-delimited JSON', async () => {
      respondWith('');

      await client.insert({
        table: 'metering.events',
        rows: [{ subject: 'user-1' }, { subject: 'user-2' }],
      });

      expect(requestInit().body).toBe(
        '{"subject":"user-1"}\n{"subject":"user-2"}'
      );
    });

    it('declares the insert format in the query argument', async () => {
      respondWith('');

      await client.insert({
        table: 'metering.events',
        rows: [{ subject: 'user-1' }],
      });

      expect(requestUrl().searchParams.get('query')).toBe(
        'INSERT INTO metering.events FORMAT JSONEachRow'
      );
    });

    it('makes no request for an empty batch', async () => {
      await client.insert({ table: 'metering.events', rows: [] });

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a table name that is not a plain identifier', async () => {
      await expect(
        client.insert({
          table: 'metering.events; DROP TABLE metering.events',
          rows: [{ subject: 'user-1' }],
        })
      ).rejects.toThrow(ClickHouseTableNameError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws ClickHouseError on a non-2xx response', async () => {
      respondWith('Code: 60. DB::Exception: Unknown table', 404);

      await expect(
        client.insert({ table: 'metering.events', rows: [{ subject: 'a' }] })
      ).rejects.toThrow(ClickHouseError);
    });
  });

  describe('command', () => {
    it('sends the statement as the request body', async () => {
      respondWith('');

      await client.command(
        'CREATE TABLE metering.events (x UInt8) ENGINE = Memory'
      );

      expect(requestInit().body).toBe(
        'CREATE TABLE metering.events (x UInt8) ENGINE = Memory'
      );
    });

    it('throws ClickHouseError on a non-2xx response', async () => {
      respondWith('Code: 57. DB::Exception: Table already exists', 400);

      await expect(client.command('CREATE TABLE t (x UInt8)')).rejects.toThrow(
        ClickHouseError
      );
    });
  });

  describe('rate limit', () => {
    beforeEach(() => {
      fetchMock.mockImplementation(async () => new Response(''));
    });

    async function spendReadBudget(): Promise<void> {
      await client.query({ sql: 'SELECT 1', rowSchema });
      await client.query({ sql: 'SELECT 1', rowSchema });
    }

    it('throws ClickHouseRateLimitError once the read budget is spent', async () => {
      await spendReadBudget();

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('makes no request when the rate limit rejects', async () => {
      await spendReadBudget();

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('counts a rejection with its operation and budget tags', async () => {
      await spendReadBudget();

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(increment).toHaveBeenCalledWith(
        'metering.clickhouse.limit_rejected',
        { operation: 'query', budget: 'read' }
      );
    });

    it('records a rejection in Prometheus with its operation and budget', async () => {
      await spendReadBudget();

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(
        await incrementedMetricValues(
          registry,
          'metering_clickhouse_limit_rejected_total'
        )
      ).toEqual([{ value: 1, labels: { operation: 'query', budget: 'read' } }]);
    });

    it('draws usage fallback reads from their own budget, independent of reads', async () => {
      await spendReadBudget();

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema, budget: 'usageFallback' })
      ).resolves.toEqual([]);
    });

    it('throws ClickHouseRateLimitError once the usage fallback budget is spent', async () => {
      await client.query({
        sql: 'SELECT 1',
        rowSchema,
        budget: 'usageFallback',
      });

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema, budget: 'usageFallback' })
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('draws inserts from the write budget, independent of reads', async () => {
      await spendReadBudget();

      await expect(
        client.insert({ table: 'metering.events', rows: [{ subject: 'a' }] })
      ).resolves.toBeUndefined();
    });

    it('throws ClickHouseRateLimitError once the write budget is spent', async () => {
      await client.insert({
        table: 'metering.events',
        rows: [{ subject: 'a' }],
      });

      await expect(
        client.insert({ table: 'metering.events', rows: [{ subject: 'b' }] })
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('rejects a read with ClickHouseRateLimitError when the limiter store fails', async () => {
      jest
        .spyOn(rateLimiters.read, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('makes no read request when the limiter store fails', async () => {
      jest
        .spyOn(rateLimiters.read, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a usage fallback read when the limiter store fails', async () => {
      jest
        .spyOn(rateLimiters.usageFallback, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema, budget: 'usageFallback' })
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('still sends an insert when the limiter store fails', async () => {
      respondWith('');
      jest
        .spyOn(rateLimiters.write, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await client.insert({
        table: 'metering.events',
        rows: [{ subject: 'a' }],
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('counts a limiter store failure with its operation and budget tags', async () => {
      jest
        .spyOn(rateLimiters.read, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(increment).toHaveBeenCalledWith(
        'metering.clickhouse.limiter_error',
        { operation: 'query', budget: 'read' }
      );
    });

    it('logs a limiter store failure as a warning', async () => {
      const failure = new Error('redis unavailable');
      jest.spyOn(rateLimiters.read, 'consume').mockRejectedValue(failure);

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseRateLimitError);

      expect(warn).toHaveBeenCalledWith(failure);
    });

    it('does not log a rate limit rejection', async () => {
      await spendReadBudget();

      await expect(
        client.query({ sql: 'SELECT 1', rowSchema })
      ).rejects.toThrow(ClickHouseRateLimitError);
      expect(warn).not.toHaveBeenCalled();
    });

    it('records a limiter store failure in Prometheus with its operation and budget', async () => {
      jest
        .spyOn(rateLimiters.read, 'consume')
        .mockRejectedValue(new Error('redis unavailable'));

      await client.query({ sql: 'SELECT 1', rowSchema }).catch(() => undefined);

      expect(
        await incrementedMetricValues(
          registry,
          'metering_clickhouse_limiter_errors_total'
        )
      ).toEqual([{ value: 1, labels: { operation: 'query', budget: 'read' } }]);
    });

    it('draws streams from the read budget', async () => {
      await spendReadBudget();

      await expect(
        collect(client.stream({ sql: 'SELECT 1', rowSchema }))
      ).rejects.toThrow(ClickHouseRateLimitError);
    });
  });

  describe('stream', () => {
    interface ReceivedRequest {
      method: string | undefined;
      url: URL;
      headers: IncomingHttpHeaders;
      body: string;
    }

    let server: Server;
    let streamClient: ClickHouseClient;
    let received: ReceivedRequest[];
    let respond: (response: ServerResponse) => void;

    function respondInChunks(chunks: string[], status = 200): void {
      respond = (response) => {
        response.writeHead(status);
        for (const chunk of chunks) {
          response.write(chunk);
        }
        response.end();
      };
    }

    function lastRequest(): ReceivedRequest {
      return received[received.length - 1];
    }

    beforeEach(async () => {
      received = [];
      respondInChunks(['']);
      server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          received.push({
            method: request.method,
            url: new URL(request.url ?? '/', 'http://127.0.0.1'),
            headers: request.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
          respond(response);
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Test server is not listening on a TCP port');
      }
      streamClient = new ClickHouseClient(
        { ...config, url: `http://127.0.0.1:${address.port}` },
        statsd,
        metrics,
        rateLimiters,
        logger
      );
    });

    afterEach(async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    });

    it('yields each row as it arrives, across chunk boundaries', async () => {
      respondInChunks([
        '{"subject":"a","usage":1}\n{"subj',
        'ect":"b","usage":2}\n',
        '{"subject":"c","usage":3}',
      ]);

      await expect(
        collect(streamClient.stream({ sql: 'SELECT 1', rowSchema }))
      ).resolves.toEqual([
        { subject: 'a', usage: 1 },
        { subject: 'b', usage: 2 },
        { subject: 'c', usage: 3 },
      ]);
    });

    it('skips blank lines', async () => {
      respondInChunks(['{"subject":"a","usage":1}\n\n']);

      await expect(
        collect(streamClient.stream({ sql: 'SELECT 1', rowSchema }))
      ).resolves.toEqual([{ subject: 'a', usage: 1 }]);
    });

    it('sends the sql as a POST body', async () => {
      await collect(
        streamClient.stream({ sql: 'SELECT sum(amount) FROM t', rowSchema })
      );

      expect(lastRequest().method).toBe('POST');
      expect(lastRequest().body).toBe('SELECT sum(amount) FROM t');
    });

    it('sends the credentials as ClickHouse headers', async () => {
      await collect(streamClient.stream({ sql: 'SELECT 1', rowSchema }));

      expect(lastRequest().headers).toEqual(
        expect.objectContaining({
          'x-clickhouse-user': 'metering_rw',
          'x-clickhouse-database': 'metering',
          'x-clickhouse-key': 'secret-value',
        })
      );
    });

    it('overrides the configured settings with the per-call settings', async () => {
      await collect(
        streamClient.stream({
          sql: 'SELECT 1',
          rowSchema,
          settings: { max_execution_time: 900 },
        })
      );

      const { searchParams } = lastRequest().url;
      expect(searchParams.get('max_execution_time')).toBe('900');
      expect(searchParams.get('max_memory_usage')).toBe('111000');
      expect(searchParams.get('default_format')).toBe('JSONEachRow');
    });

    it('draws from the requested budget', async () => {
      await collect(
        streamClient.stream({
          sql: 'SELECT 1',
          rowSchema,
          budget: 'usageFallback',
        })
      );

      await expect(
        collect(
          streamClient.stream({
            sql: 'SELECT 1',
            rowSchema,
            budget: 'usageFallback',
          })
        )
      ).rejects.toThrow(ClickHouseRateLimitError);
    });

    it('binds params as param_ search parameters', async () => {
      await collect(
        streamClient.stream({
          sql: 'SELECT 1',
          rowSchema,
          params: { slug: 'chat' },
        })
      );

      expect(lastRequest().url.searchParams.get('param_slug')).toBe('chat');
    });

    it('wraps a non-2xx response in ClickHouseError with the status and body', async () => {
      respondInChunks(['Code: 241. DB::Exception: memory limit'], 500);

      const error = await collect(
        streamClient.stream({ sql: 'SELECT 1', rowSchema })
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ClickHouseError);
      expect(error).toHaveProperty(
        'message',
        'ClickHouse request failed: ClickHouse responded 500: Code: 241. DB::Exception: memory limit'
      );
    });

    it('wraps a connection failure in ClickHouseError', async () => {
      respond = (response) => response.socket?.destroy();

      await expect(
        collect(streamClient.stream({ sql: 'SELECT 1', rowSchema }))
      ).rejects.toThrow(ClickHouseError);
    });

    it('wraps a timeout before the response arrives in ClickHouseError', async () => {
      respond = () => undefined;

      await expect(
        collect(
          streamClient.stream({ sql: 'SELECT 1', rowSchema, timeoutMs: 50 })
        )
      ).rejects.toThrow(ClickHouseError);
    });

    it('wraps a timeout while rows are streaming in ClickHouseError', async () => {
      respond = (response) => {
        response.writeHead(200);
        response.write('{"subject":"a","usage":1}\n');
      };

      await expect(
        collect(
          streamClient.stream({ sql: 'SELECT 1', rowSchema, timeoutMs: 50 })
        )
      ).rejects.toThrow(ClickHouseError);
    });

    it('wraps a row that fails the schema in ClickHouseError', async () => {
      respondInChunks(['{"subject":"a"}\n']);

      await expect(
        collect(streamClient.stream({ sql: 'SELECT 1', rowSchema }))
      ).rejects.toThrow(ClickHouseError);
    });
  });
});

async function collect<T>(rows: AsyncGenerator<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const row of rows) {
    collected.push(row);
  }
  return collected;
}
