/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Provider } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

export class MeteringUsageCountersConfig {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillTimeoutSeconds: number = 900;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  public readonly ingestPauseSettleMs: number = 20_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly ingestPauseTtlSeconds: number = 300;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  public readonly repairMarginMs: number = 300_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillBatchSize: number = 5_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillRowsPerUnit: number = 5_000_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillMaxUnitsPerMeter: number = 64;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillConcurrencyWhileQueriesUseClickHouse: number = 4;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  public readonly refillWorkers: number = 4;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillConcurrencyWhileQueriesUseRedis: number = 2;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillUnitMaxTries: number = 3;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  public readonly refillRetryBackoffMs: number = 1_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillMaxDurationSeconds: number = 10_800;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly refillProgressTtlSeconds: number = 21_600;
}

export const MockMeteringUsageCountersConfig = {
  refillTimeoutSeconds: 900,
  ingestPauseSettleMs: 0,
  ingestPauseTtlSeconds: 300,
  repairMarginMs: 300_000,
  refillBatchSize: 2,
  refillRowsPerUnit: 5_000_000,
  refillMaxUnitsPerMeter: 64,
  refillConcurrencyWhileQueriesUseClickHouse: 4,
  refillWorkers: 0,
  refillConcurrencyWhileQueriesUseRedis: 2,
  refillUnitMaxTries: 3,
  refillRetryBackoffMs: 0,
  refillMaxDurationSeconds: 10_800,
  refillProgressTtlSeconds: 21_600,
} satisfies MeteringUsageCountersConfig;

export const MockMeteringUsageCountersConfigProvider = {
  provide: MeteringUsageCountersConfig,
  useValue: MockMeteringUsageCountersConfig,
} satisfies Provider<MeteringUsageCountersConfig>;
