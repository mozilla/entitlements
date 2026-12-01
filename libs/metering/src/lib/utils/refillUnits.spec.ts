/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MeteringWindow } from '@entitlements/shared/cms';

import { HOUR_MS } from '../metering.constants';
import type { MeterKey } from '../metering.types';
import {
  counterUnits,
  dedupeUnits,
  refillUnitId,
  splitSubjectBounds,
  unitCount,
} from './refillUnits';

const METER: MeterKey & { window: MeteringWindow } = {
  clientId: 'test-rp',
  slug: 'tokens',
  window: { kind: 'calendar', period: 'monthly' },
};
const START_MS = Date.UTC(2026, 11, 1, 10, 0, 0);

describe('unitCount', () => {
  it.each([
    { estimatedRows: 0, expected: 1 },
    { estimatedRows: 4_000_000, expected: 1 },
    { estimatedRows: 12_000_000, expected: 3 },
    { estimatedRows: 900_000_000, expected: 64 },
  ])(
    'splits $estimatedRows rows into $expected units',
    ({ estimatedRows, expected }) => {
      expect(unitCount(estimatedRows, 5_000_000, 64)).toBe(expected);
    }
  );
});

describe('splitSubjectBounds', () => {
  it('returns evenly spaced bounds from the sorted samples', () => {
    expect(
      splitSubjectBounds(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 4)
    ).toEqual(['c', 'e', 'g']);
  });

  it('returns no bounds for a single unit', () => {
    expect(splitSubjectBounds(['a', 'b', 'c'], 1)).toEqual([]);
  });

  it('drops repeated bounds when a subject fills several units', () => {
    expect(splitSubjectBounds(['a', 'a', 'a', 'a', 'a', 'b'], 3)).toEqual([
      'a',
    ]);
  });

  it('returns no bounds when there are no samples', () => {
    expect(splitSubjectBounds([], 4)).toEqual([]);
  });
});

describe('counterUnits', () => {
  it('covers every subject with ranges that meet at each bound', () => {
    expect(counterUnits(METER, ['g', 'p'])).toEqual([
      { kind: 'counters', ...METER, subjectFrom: null, subjectTo: 'g' },
      { kind: 'counters', ...METER, subjectFrom: 'g', subjectTo: 'p' },
      { kind: 'counters', ...METER, subjectFrom: 'p', subjectTo: null },
    ]);
  });

  it('returns one unbounded unit when there are no bounds', () => {
    expect(counterUnits(METER, [])).toEqual([
      { kind: 'counters', ...METER, subjectFrom: null, subjectTo: null },
    ]);
  });
});

describe('dedupeUnits', () => {
  it('splits the range into slices and leaves the last one open', () => {
    expect(dedupeUnits(START_MS, START_MS + 2.5 * HOUR_MS, HOUR_MS)).toEqual([
      { kind: 'dedupe', fromMs: START_MS, toMs: START_MS + HOUR_MS },
      {
        kind: 'dedupe',
        fromMs: START_MS + HOUR_MS,
        toMs: START_MS + 2 * HOUR_MS,
      },
      { kind: 'dedupe', fromMs: START_MS + 2 * HOUR_MS, toMs: null },
    ]);
  });

  it('returns one open slice when the range is empty', () => {
    expect(dedupeUnits(START_MS, START_MS, HOUR_MS)).toEqual([
      { kind: 'dedupe', fromMs: START_MS, toMs: null },
    ]);
  });
});

describe('refillUnitId', () => {
  it('gives each counter range of a meter its own id', () => {
    const [first, second] = counterUnits(METER, ['g']);

    expect(refillUnitId(first)).not.toBe(refillUnitId(second));
  });

  it('gives the same unit the same id', () => {
    const [unit] = dedupeUnits(START_MS, START_MS + HOUR_MS, HOUR_MS);

    expect(refillUnitId(unit)).toBe(`dedupe:${START_MS}`);
  });
});
