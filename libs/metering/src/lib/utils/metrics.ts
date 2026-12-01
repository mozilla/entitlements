/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  Counter,
  Gauge,
  Histogram,
  type LabelValues,
  type Registry,
} from '@prometheus-io/client';

/** Buckets for job durations, up to the sweep's ~15 minute shutdown grace. */
const JOB_DURATION_BUCKETS = [0.1, 0.5, 1, 5, 15, 30, 60, 120, 300, 600, 900];

/** Lists every member of `T`; the `Record` fails to compile if one is missing. */
export const allOf = <T extends string>(members: Record<T, true>): T[] =>
  Object.keys(members) as T[];

/**
 * Starts each label combination at 0. A series that first appears at 1 hides
 * that increment from `increase()` and `rate()`, so rare events read as none.
 */
export const initialize = <L extends string>(
  metric: Counter<L>,
  combinations: LabelValues<L>[]
): void => {
  for (const labels of combinations) {
    metric.inc(labels, 0);
  }
};

const seriesKey = (labels: LabelValues<string>): string =>
  JSON.stringify(
    Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );

/**
 * Records the gauge series a job run sets, so the run can drop stale series
 * at the end without a scrape ever seeing live ones missing.
 */
export class RunSeries {
  private readonly written = new Map<Gauge<string>, Set<string>>();

  set<L extends string>(
    gauge: Gauge<L>,
    labels: LabelValues<L>,
    value: number
  ): void {
    gauge.set(labels, value);
    const keys = this.written.get(gauge as Gauge<string>) ?? new Set<string>();
    keys.add(seriesKey(labels));
    this.written.set(gauge as Gauge<string>, keys);
  }

  /** Removes every series of `gauges` that this run neither set nor `keep`s. */
  async prune(
    gauges: Gauge<string>[],
    keep: (labels: LabelValues<string>) => boolean
  ): Promise<void> {
    for (const gauge of gauges) {
      const keys = this.written.get(gauge) ?? new Set<string>();
      const { values } = await gauge.get();
      for (const { labels } of values) {
        if (!keys.has(seriesKey(labels)) && !keep(labels)) {
          gauge.remove(labels);
        }
      }
    }
    this.written.clear();
  }
}

export const counter = <L extends string>(
  registry: Registry,
  name: string,
  help: string,
  labelNames: readonly L[] = []
) => new Counter<L>({ name, help, labelNames, registers: [registry] });

export const gauge = <L extends string>(
  registry: Registry,
  name: string,
  help: string,
  labelNames: readonly L[] = []
) => new Gauge<L>({ name, help, labelNames, registers: [registry] });

export const jobHistogram = <L extends string>(
  registry: Registry,
  name: string,
  help: string,
  labelNames: readonly L[] = []
) =>
  new Histogram<L>({
    name,
    help,
    labelNames,
    buckets: JOB_DURATION_BUCKETS,
    registers: [registry],
  });
