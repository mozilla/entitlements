/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { addMonthsClamped } from './addMonthsClamped';

describe('addMonthsClamped', () => {
  it.each([
    {
      from: '2026-05-10T08:15:30.250Z',
      months: 1,
      expected: '2026-06-10T08:15:30.250Z',
    },
    {
      from: '2026-01-31T00:00:00.000Z',
      months: 1,
      expected: '2026-02-28T00:00:00.000Z',
    },
    {
      from: '2028-01-31T00:00:00.000Z',
      months: 1,
      expected: '2028-02-29T00:00:00.000Z',
    },
    {
      from: '2026-01-31T00:00:00.000Z',
      months: 2,
      expected: '2026-03-31T00:00:00.000Z',
    },
    {
      from: '2026-11-30T00:00:00.000Z',
      months: 3,
      expected: '2027-02-28T00:00:00.000Z',
    },
    {
      from: '2026-03-31T00:00:00.000Z',
      months: -1,
      expected: '2026-02-28T00:00:00.000Z',
    },
    {
      from: '2026-01-15T00:00:00.000Z',
      months: -2,
      expected: '2025-11-15T00:00:00.000Z',
    },
  ])(
    'moves $from by $months months to $expected',
    ({ from, months, expected }) => {
      expect(addMonthsClamped(new Date(from), months).toISOString()).toBe(
        expected
      );
    }
  );
});
