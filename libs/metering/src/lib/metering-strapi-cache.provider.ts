/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Provider } from '@nestjs/common';
import type { CacheClient } from '@type-cacheable/core';

import { StrapiRemoteCacheClient } from '@entitlements/shared/cms';
import { RedisAdapter } from '@entitlements/shared/db/type-cacheable';

import { MeteringRedisClient } from './metering-redis.provider';
import type { MeteringRedis } from './metering.types';

export const MeteringStrapiCacheClientProvider: Provider<CacheClient> = {
  provide: StrapiRemoteCacheClient,
  useFactory: (redis: MeteringRedis) => new RedisAdapter(redis),
  inject: [MeteringRedisClient],
};
