/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RefillContext, RefillUnit } from './utils/refillUnits';
import { VError } from 'verror';

import { RefillWorkerError } from './metering.error';
import {
  UsageRefillWorkerPool,
  runUsageRefillWorker,
} from './usage-refill.workers';
import { toError } from './utils/toError';

const mockParentPort: { current: FakePort | null } = { current: null };

jest.mock('node:worker_threads', () => ({
  ...jest.requireActual('node:worker_threads'),
  get parentPort() {
    return mockParentPort.current;
  },
}));

class FakePort extends EventEmitter {
  readonly postMessage = jest.fn();
}

const FAIL_MS = 1;
const EXIT_MS = 2;
const STARTUP_FAILED_MS = 3;

const FIXTURE = `
const { parentPort, threadId } = require('node:worker_threads');
parentPort.on('message', ({ id, unit }) => {
  if (unit.fromMs === ${FAIL_MS}) {
    parentPort.postMessage({ id, ok: false, name: 'ClickHouseError', message: 'timeout' });
    return;
  }
  if (unit.fromMs === ${EXIT_MS}) {
    process.exit(3);
  }
  if (unit.fromMs === ${STARTUP_FAILED_MS}) {
    parentPort.postMessage({ startupFailed: true, name: 'Error', message: 'ECONNREFUSED' });
    return;
  }
  parentPort.postMessage({
    id,
    ok: true,
    counts: { counters: threadId, sessions: 0, dedupeKeys: unit.fromMs },
  });
});
`;

const CONTEXT: RefillContext = {
  nowMs: 1_796_000_000_000,
  touchedSinceMs: null,
};

function dedupe(fromMs: number): RefillUnit {
  return { kind: 'dedupe', fromMs, toMs: null };
}

describe('UsageRefillWorkerPool', () => {
  let dir: string;
  let script: string;
  let pool: UsageRefillWorkerPool;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'refill-workers-'));
    script = join(dir, 'worker.js');
    writeFileSync(script, FIXTURE);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    pool = new UsageRefillWorkerPool(script, 2);
  });

  afterEach(async () => {
    await pool.onApplicationShutdown();
  });

  it('resolves with the counts the worker returns', async () => {
    await expect(pool.run(dedupe(40), CONTEXT)).resolves.toEqual({
      counters: expect.any(Number),
      sessions: 0,
      dedupeKeys: 40,
    });
  });

  it('rejects with a RefillWorkerError when the unit fails in the worker', async () => {
    await expect(pool.run(dedupe(FAIL_MS), CONTEXT)).rejects.toThrow(
      RefillWorkerError
    );
  });

  it('keeps the name and message of the error in the worker', async () => {
    let failure: unknown;
    try {
      await pool.run(dedupe(FAIL_MS), CONTEXT);
    } catch (err) {
      failure = err;
    }

    expect(VError.info(toError(failure))).toEqual({
      errorName: 'ClickHouseError',
      errorMessage: 'timeout',
    });
  });

  it('rejects the unit of a worker that exits', async () => {
    await expect(pool.run(dedupe(EXIT_MS), CONTEXT)).rejects.toThrow(
      'Refill worker exited with code 3'
    );
  });

  it('rejects the unit of a worker whose context cannot start', async () => {
    await expect(pool.run(dedupe(STARTUP_FAILED_MS), CONTEXT)).rejects.toThrow(
      RefillWorkerError
    );
  });

  it('runs later units on a new worker after one cannot start', async () => {
    const failed = await pool.run(dedupe(STARTUP_FAILED_MS), CONTEXT).then(
      (counts) => counts.counters,
      () => null
    );
    const next = await pool.run(dedupe(50), CONTEXT);

    expect(failed).toBeNull();
    expect(next.dedupeKeys).toBe(50);
  });

  it('runs later units on a new worker after one exits', async () => {
    await pool.run(dedupe(EXIT_MS), CONTEXT).catch(() => undefined);

    await expect(pool.run(dedupe(50), CONTEXT)).resolves.toEqual(
      expect.objectContaining({ dedupeKeys: 50 })
    );
  });

  it('runs every unit when there are more units than workers', async () => {
    const results = await Promise.all(
      [10, 20, 30, 40, 50].map((fromMs) => pool.run(dedupe(fromMs), CONTEXT))
    );

    expect(results.map((counts) => counts.dedupeKeys)).toEqual([
      10, 20, 30, 40, 50,
    ]);
  });

  it('starts no more workers than its size', async () => {
    const results = await Promise.all(
      [10, 20, 30, 40, 50].map((fromMs) => pool.run(dedupe(fromMs), CONTEXT))
    );

    expect(new Set(results.map((counts) => counts.counters)).size).toBe(2);
  });

  it('rejects new units once it is shut down', async () => {
    await pool.onApplicationShutdown();

    await expect(pool.run(dedupe(10), CONTEXT)).rejects.toThrow(
      'The refill worker pool is closed'
    );
  });
});

describe('runUsageRefillWorker', () => {
  let port: FakePort;
  let refillUnit: jest.Mock;

  async function settle(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
  }

  beforeEach(() => {
    port = new FakePort();
    mockParentPort.current = port;
    refillUnit = jest
      .fn()
      .mockResolvedValue({ counters: 3, sessions: 0, dedupeKeys: 0 });
  });

  afterEach(() => {
    mockParentPort.current = null;
    jest.restoreAllMocks();
  });

  it('answers a unit with the counts of the refill', async () => {
    runUsageRefillWorker(() =>
      Promise.resolve({ usageRefillManager: { refillUnit } })
    );

    port.emit('message', { id: 7, unit: dedupe(40), context: CONTEXT });
    await settle();

    expect(refillUnit).toHaveBeenCalledWith(dedupe(40), CONTEXT);
    expect(port.postMessage).toHaveBeenCalledWith({
      id: 7,
      ok: true,
      counts: { counters: 3, sessions: 0, dedupeKeys: 0 },
    });
  });

  it('answers a failed unit with the name and message of the error', async () => {
    refillUnit.mockRejectedValue(new RefillWorkerError('Error', 'timeout'));
    runUsageRefillWorker(() =>
      Promise.resolve({ usageRefillManager: { refillUnit } })
    );

    port.emit('message', { id: 7, unit: dedupe(40), context: CONTEXT });
    await settle();

    expect(port.postMessage).toHaveBeenCalledWith({
      id: 7,
      ok: false,
      name: 'RefillWorkerError',
      message: 'Refill unit failed in a worker',
    });
  });

  it('ignores a message that is not a refill request', async () => {
    runUsageRefillWorker(() =>
      Promise.resolve({ usageRefillManager: { refillUnit } })
    );

    port.emit('message', { id: 7, unit: { kind: 'unknown' } });
    await settle();

    expect(refillUnit).not.toHaveBeenCalled();
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it('reports when its context cannot start', async () => {
    runUsageRefillWorker(() => Promise.reject(new Error('ECONNREFUSED')));
    await settle();

    expect(port.postMessage).toHaveBeenCalledWith({
      startupFailed: true,
      name: 'Error',
      message: 'ECONNREFUSED',
    });
  });

  it('throws when it does not run in a worker thread', () => {
    mockParentPort.current = null;

    expect(() =>
      runUsageRefillWorker(() =>
        Promise.resolve({ usageRefillManager: { refillUnit } })
      )
    ).toThrow('runUsageRefillWorker must run in a worker thread');
  });
});
