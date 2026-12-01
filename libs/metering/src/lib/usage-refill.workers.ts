/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Worker, parentPort } from 'node:worker_threads';

import type { OnApplicationShutdown } from '@nestjs/common';
import { z } from 'zod';

import { RefillWorkerError } from './metering.error';
import type { RefillCounts, UsageRefillManager } from './usage-refill.manager';
import type { UsageRefillRunner } from './usage-refill.runner';
import {
  refillContextSchema,
  refillUnitSchema,
  type RefillContext,
  type RefillUnit,
} from './utils/refillUnits';
import { toError } from './utils/toError';

const refillCountsSchema = z.object({
  counters: z.number(),
  sessions: z.number(),
  dedupeKeys: z.number(),
});

const workerRequestSchema = z.object({
  id: z.number(),
  unit: refillUnitSchema,
  context: refillContextSchema,
});

const workerResponseSchema = z.discriminatedUnion('ok', [
  z.object({ id: z.number(), ok: z.literal(true), counts: refillCountsSchema }),
  z.object({
    id: z.number(),
    ok: z.literal(false),
    name: z.string(),
    message: z.string(),
  }),
]);

const workerStartupFailedSchema = z.object({
  startupFailed: z.literal(true),
  name: z.string(),
  message: z.string(),
});

type WorkerRequest = z.infer<typeof workerRequestSchema>;
type WorkerResponse = z.infer<typeof workerResponseSchema>;

interface Job {
  request: WorkerRequest;
  resolve: (counts: RefillCounts) => void;
  reject: (err: Error) => void;
}

interface PooledWorker {
  worker: Worker;
  job: Job | null;
}

export class UsageRefillWorkerPool
  implements UsageRefillRunner, OnApplicationShutdown
{
  private readonly workers = new Set<PooledWorker>();
  private readonly queue: Job[] = [];
  private nextId = 0;
  private closed = false;

  constructor(
    private readonly scriptPath: string,
    private readonly size: number
  ) {}

  run(unit: RefillUnit, context: RefillContext): Promise<RefillCounts> {
    if (this.closed) {
      return Promise.reject(new Error('The refill worker pool is closed'));
    }
    return new Promise((resolve, reject) => {
      this.nextId += 1;
      this.queue.push({
        request: { id: this.nextId, unit, context },
        resolve,
        reject,
      });
      this.dispatch();
    });
  }

  async onApplicationShutdown(): Promise<void> {
    this.closed = true;
    for (const job of this.queue.splice(0)) {
      job.reject(new Error('The refill worker pool is closed'));
    }
    await Promise.all(
      Array.from(this.workers, ({ worker }) => worker.terminate())
    );
  }

  private dispatch(): void {
    while (this.queue.length > 0) {
      const pooled = this.idleWorker() ?? this.spawn();
      if (!pooled) {
        return;
      }
      const job = this.queue.shift();
      if (!job) {
        return;
      }
      pooled.job = job;
      pooled.worker.postMessage(job.request);
    }
  }

  private idleWorker(): PooledWorker | undefined {
    for (const pooled of this.workers) {
      if (pooled.job === null) {
        return pooled;
      }
    }
    return undefined;
  }

  private spawn(): PooledWorker | undefined {
    if (this.closed || this.workers.size >= this.size) {
      return undefined;
    }
    const pooled: PooledWorker = {
      worker: new Worker(this.scriptPath),
      job: null,
    };
    pooled.worker.on('message', (message: unknown) =>
      this.settle(pooled, message)
    );
    pooled.worker.on('error', (err: Error) => this.retire(pooled, err));
    pooled.worker.on('exit', (code: number) =>
      this.retire(pooled, new Error(`Refill worker exited with code ${code}`))
    );
    this.workers.add(pooled);
    return pooled;
  }

  private settle(pooled: PooledWorker, message: unknown): void {
    const startupFailed = workerStartupFailedSchema.safeParse(message);
    if (startupFailed.success) {
      this.retire(
        pooled,
        new RefillWorkerError(
          startupFailed.data.name,
          startupFailed.data.message
        )
      );
      return;
    }
    const job = pooled.job;
    const parsed = workerResponseSchema.safeParse(message);
    if (!job || !parsed.success || parsed.data.id !== job.request.id) {
      return;
    }
    pooled.job = null;
    if (parsed.data.ok) {
      job.resolve(parsed.data.counts);
    } else {
      job.reject(new RefillWorkerError(parsed.data.name, parsed.data.message));
    }
    this.dispatch();
  }

  private retire(pooled: PooledWorker, err: Error): void {
    if (!this.workers.delete(pooled)) {
      return;
    }
    pooled.job?.reject(err);
    pooled.job = null;
    pooled.worker.terminate().catch(() => undefined);
    this.dispatch();
  }
}

export interface RefillWorkerContext {
  usageRefillManager: Pick<UsageRefillManager, 'refillUnit'>;
}

export function runUsageRefillWorker(
  createContext: () => Promise<RefillWorkerContext>
): void {
  const port = parentPort;
  if (!port) {
    throw new Error('runUsageRefillWorker must run in a worker thread');
  }
  const context = createContext();
  context.catch((err: unknown) => {
    const error = toError(err);
    port.postMessage({
      startupFailed: true,
      name: error.name,
      message: error.message,
    });
  });
  port.on('message', async (message: unknown) => {
    const parsed = workerRequestSchema.safeParse(message);
    if (!parsed.success) {
      return;
    }
    const { id, unit, context: refillContext } = parsed.data;
    let response: WorkerResponse;
    try {
      const { usageRefillManager } = await context;
      response = {
        id,
        ok: true,
        counts: await usageRefillManager.refillUnit(unit, refillContext),
      };
    } catch (err) {
      const error = toError(err);
      response = { id, ok: false, name: error.name, message: error.message };
    }
    port.postMessage(response);
  });
}
