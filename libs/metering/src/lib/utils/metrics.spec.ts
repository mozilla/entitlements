/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Registry } from '@prometheus-io/client';

import { gauge, RunSeries } from './metrics';
import { metricValues } from '../../testing';

const NAME = 'test_gauge';

describe('RunSeries', () => {
  let registry: Registry;
  let testGauge: ReturnType<typeof gauge<'slug' | 'unit'>>;
  let series: RunSeries;

  beforeEach(() => {
    registry = new Registry();
    testGauge = gauge(registry, NAME, 'Test gauge', ['slug', 'unit']);
    series = new RunSeries();
  });

  describe('set', () => {
    it('sets the gauge value', async () => {
      series.set(testGauge, { slug: 'tokens' }, 5);

      expect(await metricValues(registry, NAME)).toEqual([
        { value: 5, labels: { slug: 'tokens' } },
      ]);
    });
  });

  describe('prune', () => {
    it('removes a series this run did not set', async () => {
      testGauge.set({ slug: 'stale' }, 1);
      series.set(testGauge, { slug: 'tokens' }, 5);

      await series.prune([testGauge], () => false);

      expect(await metricValues(registry, NAME)).toEqual([
        { value: 5, labels: { slug: 'tokens' } },
      ]);
    });

    it('keeps a series this run overwrote', async () => {
      testGauge.set({ slug: 'tokens' }, 1);
      series.set(testGauge, { slug: 'tokens' }, 5);

      await series.prune([testGauge], () => false);

      expect(await metricValues(registry, NAME)).toEqual([
        { value: 5, labels: { slug: 'tokens' } },
      ]);
    });

    it('matches a set series regardless of label order', async () => {
      series.set(testGauge, { unit: 'tokens', slug: 'tokens' }, 5);

      await series.prune([testGauge], () => false);

      expect(await metricValues(registry, NAME)).toEqual([
        { value: 5, labels: { slug: 'tokens', unit: 'tokens' } },
      ]);
    });

    it('keeps an unset series that keep accepts', async () => {
      testGauge.set({ slug: 'failed' }, 1);

      await series.prune([testGauge], (labels) => labels['slug'] === 'failed');

      expect(await metricValues(registry, NAME)).toEqual([
        { value: 1, labels: { slug: 'failed' } },
      ]);
    });

    it('forgets the series of the previous run', async () => {
      series.set(testGauge, { slug: 'tokens' }, 5);
      await series.prune([testGauge], () => false);

      await series.prune([testGauge], () => false);

      expect(await metricValues(registry, NAME)).toEqual([]);
    });
  });
});
