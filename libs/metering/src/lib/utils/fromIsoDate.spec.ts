/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { fromIsoDate } from './fromIsoDate';

describe('fromIsoDate', () => {
  it('parses a calendar day as UTC midnight', () => {
    expect(fromIsoDate('2026-02-10')).toEqual(
      new Date('2026-02-10T00:00:00.000Z')
    );
  });

  it('returns an invalid date for a string that is not a calendar day', () => {
    expect(Number.isNaN(fromIsoDate('not-a-date').getTime())).toBe(true);
  });
});
