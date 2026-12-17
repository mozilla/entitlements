import {
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { RootConfigModule } from '../config/config.module';
import {
  ClickHouseClient,
  ClickHouseMetrics,
  ClickHouseRateLimitersProvider,
  MeteringAuthGuard,
  MeteringEventsManager,
  MeteringEventsRepository,
  MeteringExceptionFilter,
  MeteringFirestoreProvider,
  MeteringPubSubClientProvider,
  MeteringPublisherManager,
  MeteringRedisClientProvider,
  MeteringStrapiCacheClientProvider,
  MeteringSweepManager,
  MeteringSweepRepository,
  UsageController,
  UsageCountersManager,
  UsageGrantsController,
  UsageGrantsManager,
  UsageGrantsMetrics,
  UsageGrantsService,
  UsageMetrics,
  UsageService,
  WindowAnchorsController,
  WindowAnchorsManager,
  WindowAnchorsRepository,
  WindowAnchorsService,
} from '@entitlements/metering';
import {
  MeteringConfigurationManager,
  StrapiClient,
} from '@entitlements/shared/cms';
import { FirestoreProvider } from '@entitlements/shared/db/firestore';
import { POSTGRES_DATABASE_PROVIDERS } from '@entitlements/shared/db/postgres';
import {
  PrometheusRegistryProvider,
  PrometheusRouteMiddleware,
  PrometheusServer,
} from '@entitlements/shared/metrics/prometheus';
import {
  StatsDProvider,
  StatsDRouteMiddleware,
} from '@entitlements/shared/metrics/statsd';

@Module({
  imports: [SentryModule.forRoot(), RootConfigModule],
  controllers: [
    AppController,
    UsageController,
    UsageGrantsController,
    WindowAnchorsController,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
    Logger,
    AppService,
    ClickHouseClient,
    ClickHouseRateLimitersProvider,
    FirestoreProvider,
    ...POSTGRES_DATABASE_PROVIDERS,
    MeteringAuthGuard,
    MeteringConfigurationManager,
    MeteringEventsManager,
    MeteringEventsRepository,
    MeteringExceptionFilter,
    MeteringFirestoreProvider,
    MeteringPubSubClientProvider,
    MeteringPublisherManager,
    MeteringRedisClientProvider,
    MeteringSweepManager,
    MeteringSweepRepository,
    ClickHouseMetrics,
    UsageGrantsMetrics,
    UsageMetrics,
    PrometheusRegistryProvider,
    PrometheusServer,
    StatsDProvider,
    StrapiClient,
    MeteringStrapiCacheClientProvider,
    UsageCountersManager,
    UsageGrantsManager,
    UsageGrantsService,
    UsageService,
    WindowAnchorsManager,
    WindowAnchorsRepository,
    WindowAnchorsService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(StatsDRouteMiddleware, PrometheusRouteMiddleware)
      .exclude(
        { path: '__heartbeat__', method: RequestMethod.GET },
        { path: '__lbheartbeat__', method: RequestMethod.GET },
        { path: '__version__', method: RequestMethod.GET }
      )
      .forRoutes('{*splat}');
  }
}
