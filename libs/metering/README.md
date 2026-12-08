# metering

Usage metering for entitlements: usage ingest and query endpoints, usage grants, window anchors, the Pub/Sub consumer that writes events to ClickHouse, the threshold sweep that dispatches webhooks, and the metrics job that sends usage gauges to StatsD.

## Running unit tests

Run `nx test-unit metering` to execute the unit tests via [Jest](https://jestjs.io).

## Running integration tests

Run `nx test-integration metering`. The `*.in.spec.ts` suites need ClickHouse, Postgres and Redis from `./dev.sh infra`.

## Running the threshold sweep

`metering-sweep` does one pass over every active meter on `METERING_SWEEP_SCHEDULER_CONFIG__CRON`, every minute by default. `@nestjs/locks` runs it on one instance at a time, with its locks in Redis.

## Usage counters in Redis

The usage endpoint reads usage from counters in Redis, which the subscriber updates as it stores events. When Redis is not fully populated, the endpoint sums usage in ClickHouse instead, up to `maxUsageFallbackReadsPerSecond`, and returns 503 above that.

Run Redis with `maxmemory-policy noeviction`, because a missing counter reads as zero usage.

Each sweep run starts by checking the counters. It rebuilds them from ClickHouse when Redis is empty, after a Redis failover, or when a meter's window changes, and the subscriber pauses while it does.

Sliding windows are counted in whole hours, so their duration must be a multiple of 60 minutes.

Anchored windows use the same day counters as calendar windows.

## Anchored windows

An `anchored` meter gives each subject a monthly window that rolls over at 00:00 UTC on the subject's anchor day. Anchors are kept per meter in the `window_anchors` table in Postgres, and the usage endpoint reads the subject's anchor from there on each request. If Postgres is down, anchored usage reads return 503. A relying party sets one with `PUT /v1/metering/window-anchors/:subject/:slug`. Until a subject has an anchor for the meter, its window is the calendar month. Setting or changing an anchor moves the subject's current window at once, so thresholds already notified can be notified again. Anchors on the 29th to 31st fall back to the last day of shorter months.

## Running the metrics job

`metering-metrics` sends usage gauges for every meter the sweep has seen on `METERING_METRICS_SCHEDULER_CONFIG__CRON`, every 5 minutes by default, on one instance at a time. For each meter it reports the limit and the subjects notified at each threshold in the current window. Each subject of an anchored meter has its own window, so for those meters it counts the subjects notified in the last month.
