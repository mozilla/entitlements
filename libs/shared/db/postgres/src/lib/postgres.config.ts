/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Provider } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

import { emptyToUndefined, stringToBoolean } from '@entitlements/shared/config';

export class PostgresConfig {
  @IsString()
  @IsNotEmpty()
  public readonly host!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly port: number = 5432;

  @IsString()
  @IsNotEmpty()
  public readonly database!: string;

  @IsString()
  @IsNotEmpty()
  public readonly user!: string;

  @IsOptional()
  @IsString()
  public readonly password?: string;

  @Transform(stringToBoolean)
  @IsBoolean()
  public readonly ssl: boolean = false;

  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  public readonly sslCa?: string;

  @Transform(stringToBoolean)
  @IsBoolean()
  public readonly sslSkipHostnameCheck: boolean = false;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly maxConnections: number = 10;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly connectionTimeoutMs: number = 2_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly queryTimeoutMs: number = 5_000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  public readonly idleTimeoutMs: number = 30_000;
}

export const MockPostgresConfig = {
  host: '127.0.0.1',
  port: 5433,
  database: 'entitlements',
  user: 'entitlements',
  password: 'local_entitlements_dev',
  ssl: false,
  sslSkipHostnameCheck: false,
  maxConnections: 5,
  connectionTimeoutMs: 2_000,
  queryTimeoutMs: 5_000,
  idleTimeoutMs: 1_000,
} satisfies PostgresConfig;

export const MockPostgresConfigProvider = {
  provide: PostgresConfig,
  useValue: MockPostgresConfig,
} satisfies Provider<PostgresConfig>;
