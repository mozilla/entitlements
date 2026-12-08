import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsOptional,
  ValidateNested,
} from 'class-validator';
import type { LogLevel } from '@nestjs/common';

import { MeteringConfig } from '@entitlements/metering';
import { StrapiClientConfig } from '@entitlements/shared/cms';
import { stringToBoolean } from '@entitlements/shared/config';
import { FirestoreConfig } from '@entitlements/shared/db/firestore';
import { PostgresConfig } from '@entitlements/shared/db/postgres';
import { PrometheusConfig } from '@entitlements/shared/metrics/prometheus';
import { StatsDConfig } from '@entitlements/shared/metrics/statsd';
import { SentryConfig } from './sentry.config';

export const NEST_LOG_LEVELS: Record<string, LogLevel> = {
  verbose: 'verbose',
  debug: 'debug',
  info: 'log',
  log: 'log',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};

export class RootConfig {
  @Type(() => FirestoreConfig)
  @ValidateNested()
  @IsDefined()
  public readonly firestoreConfig!: Partial<FirestoreConfig>;

  @Type(() => PostgresConfig)
  @ValidateNested()
  @IsDefined()
  public readonly postgresConfig!: Partial<PostgresConfig>;

  @Type(() => StatsDConfig)
  @ValidateNested()
  @IsDefined()
  public readonly statsDConfig!: Partial<StatsDConfig>;

  @Type(() => PrometheusConfig)
  @ValidateNested()
  public readonly prometheusConfig: PrometheusConfig = new PrometheusConfig();

  @Type(() => SentryConfig)
  @ValidateNested()
  @IsDefined()
  public readonly sentryConfig!: Partial<SentryConfig>;

  @Type(() => StrapiClientConfig)
  @ValidateNested()
  @IsDefined()
  public readonly strapiClientConfig!: Partial<StrapiClientConfig>;

  @Type(() => MeteringConfig)
  @ValidateNested()
  @IsDefined()
  public readonly meteringConfig!: Partial<MeteringConfig>;

  @Transform(stringToBoolean)
  @IsBoolean()
  @IsDefined()
  public readonly swaggerUi!: boolean;

  @IsOptional()
  @IsIn(Object.keys(NEST_LOG_LEVELS))
  public readonly logLevel?: string;
}
