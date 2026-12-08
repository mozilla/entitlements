/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MeteringWindow } from '@entitlements/shared/cms';

import {
  earliestWindowStart,
  isSessionOpen,
  resolveWindow,
} from './resolveWindow';

const ONE_HOUR_MS = 60 * 60 * 1000;
const FIVE_HOURS_MS = 5 * ONE_HOUR_MS;
const THIRTY_DAYS_MS = 30 * 24 * ONE_HOUR_MS;

describe('resolveWindow', () => {
  describe('calendar windows', () => {
    it('anchors daily windows to UTC midnight', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'daily' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-08T00:00:00.000Z');
    });

    it('rolls a daily window across a month boundary at end of day', () => {
      const now = new Date('2026-05-31T23:59:59.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'daily' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-31T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    });

    it('anchors weekly windows to Monday 00:00 UTC', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'weekly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-04T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-11T00:00:00.000Z');
    });

    it('handles Sunday correctly for weekly windows', () => {
      const now = new Date('2026-05-10T23:59:59.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'weekly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-04T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-11T00:00:00.000Z');
    });

    it('keeps the window start on the day when now is itself Monday midnight', () => {
      const now = new Date('2026-05-04T00:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'weekly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-04T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-11T00:00:00.000Z');
    });

    it('rolls a weekly window back across a month and year boundary', () => {
      const now = new Date('2027-01-01T12:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'weekly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-12-28T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2027-01-04T00:00:00.000Z');
    });

    it('anchors monthly windows to the first of the month', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'monthly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-01T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    });

    it('handles year-end roll-over for monthly windows', () => {
      const now = new Date('2026-12-15T00:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'monthly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    });

    it('spans the full month of February in a leap year', () => {
      const now = new Date('2028-02-29T18:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'monthly' },
        now
      );
      expect(windowStart.toISOString()).toBe('2028-02-01T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2028-03-01T00:00:00.000Z');
    });

    it('ignores a sessionStart argument', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'calendar', period: 'daily' },
        now,
        new Date('2026-05-07T09:00:00.000Z')
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-08T00:00:00.000Z');
    });
  });

  describe('sliding windows', () => {
    it('ends at the end of the current hour', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowEnd } = resolveWindow(
        { kind: 'sliding', durationMs: FIVE_HOURS_MS },
        now
      );
      expect(windowEnd.toISOString()).toBe('2026-05-07T16:00:00.000Z');
    });

    it('spans durationMs of whole hours including the current hour', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      const { windowStart } = resolveWindow(
        { kind: 'sliding', durationMs: FIVE_HOURS_MS },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T11:00:00.000Z');
    });

    it('covers only the current hour for a one hour duration', () => {
      const now = new Date('2026-05-07T00:30:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'sliding', durationMs: ONE_HOUR_MS },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T01:00:00.000Z');
    });

    it('moves to the next hour exactly at the top of the hour', () => {
      const now = new Date('2026-05-07T16:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'sliding', durationMs: FIVE_HOURS_MS },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T12:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T17:00:00.000Z');
    });

    it('spans back across a month boundary for long durations', () => {
      const now = new Date('2026-05-07T12:10:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'sliding', durationMs: THIRTY_DAYS_MS },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-04-07T13:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T13:00:00.000Z');
    });

    it('does not mutate the now argument', () => {
      const now = new Date('2026-05-07T15:23:45.000Z');
      resolveWindow({ kind: 'sliding', durationMs: FIVE_HOURS_MS }, now);
      expect(now.toISOString()).toBe('2026-05-07T15:23:45.000Z');
    });
  });

  describe('session windows', () => {
    it('spans durationMs forward from an open session start', () => {
      const now = new Date('2026-05-07T15:00:00.000Z');
      const sessionStart = new Date('2026-05-07T13:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now,
        sessionStart
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T13:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T18:00:00.000Z');
    });

    it('opens a window at now when no session start is given', () => {
      const now = new Date('2026-05-07T15:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T15:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T20:00:00.000Z');
    });

    it('opens a window at now when the previous session has expired', () => {
      const now = new Date('2026-05-07T15:00:00.000Z');
      const sessionStart = new Date('2026-05-07T02:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now,
        sessionStart
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T15:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T20:00:00.000Z');
    });

    it('treats a session ending exactly at now as expired', () => {
      const now = new Date('2026-05-07T15:00:00.000Z');
      const sessionStart = new Date('2026-05-07T10:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now,
        sessionStart
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T15:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T20:00:00.000Z');
    });

    it('keeps a session open one millisecond before it ends', () => {
      const now = new Date('2026-05-07T14:59:59.999Z');
      const sessionStart = new Date('2026-05-07T10:00:00.000Z');
      const { windowStart, windowEnd } = resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now,
        sessionStart
      );
      expect(windowStart.toISOString()).toBe('2026-05-07T10:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-05-07T15:00:00.000Z');
    });

    it('does not mutate the sessionStart argument', () => {
      const now = new Date('2026-05-07T15:00:00.000Z');
      const sessionStart = new Date('2026-05-07T13:00:00.000Z');
      resolveWindow(
        { kind: 'session', durationMs: FIVE_HOURS_MS },
        now,
        sessionStart
      );
      expect(sessionStart.toISOString()).toBe('2026-05-07T13:00:00.000Z');
    });
  });

  describe('isSessionOpen', () => {
    const now = new Date('2026-05-07T15:00:00.000Z');

    it('is open when the session ends after now', () => {
      expect(
        isSessionOpen(new Date('2026-05-07T13:00:00.000Z'), FIVE_HOURS_MS, now)
      ).toBe(true);
    });

    it('is closed when the session ends exactly at now', () => {
      expect(
        isSessionOpen(new Date('2026-05-07T10:00:00.000Z'), FIVE_HOURS_MS, now)
      ).toBe(false);
    });

    it('is closed when there is no session start', () => {
      expect(isSessionOpen(undefined, FIVE_HOURS_MS, now)).toBe(false);
    });
  });

  describe('anchored windows', () => {
    const anchored: MeteringWindow = { kind: 'anchored' };

    it.each([
      {
        name: 'rolls over on the anchor day of the current month',
        anchor: '2026-02-10T00:00:00.000Z',
        now: '2026-05-15T12:00:00.000Z',
        start: '2026-05-10T00:00:00.000Z',
        end: '2026-06-10T00:00:00.000Z',
      },
      {
        name: 'uses the previous month before the anchor day',
        anchor: '2026-02-20T00:00:00.000Z',
        now: '2026-05-15T12:00:00.000Z',
        start: '2026-04-20T00:00:00.000Z',
        end: '2026-05-20T00:00:00.000Z',
      },
      {
        name: 'starts a new window exactly at the anchor day',
        anchor: '2026-02-15T00:00:00.000Z',
        now: '2026-05-15T00:00:00.000Z',
        start: '2026-05-15T00:00:00.000Z',
        end: '2026-06-15T00:00:00.000Z',
      },
      {
        name: 'clamps a 31st anchor to the last day of a short month',
        anchor: '2026-01-31T00:00:00.000Z',
        now: '2026-03-05T00:00:00.000Z',
        start: '2026-02-28T00:00:00.000Z',
        end: '2026-03-31T00:00:00.000Z',
      },
      {
        name: 'returns to the 31st after a short month',
        anchor: '2026-01-31T00:00:00.000Z',
        now: '2026-04-02T00:00:00.000Z',
        start: '2026-03-31T00:00:00.000Z',
        end: '2026-04-30T00:00:00.000Z',
      },
      {
        name: 'clamps to February 29 in a leap year',
        anchor: '2028-01-30T00:00:00.000Z',
        now: '2028-03-01T00:00:00.000Z',
        start: '2028-02-29T00:00:00.000Z',
        end: '2028-03-30T00:00:00.000Z',
      },
      {
        name: 'rolls across a year boundary',
        anchor: '2026-03-18T00:00:00.000Z',
        now: '2027-01-05T00:00:00.000Z',
        start: '2026-12-18T00:00:00.000Z',
        end: '2027-01-18T00:00:00.000Z',
      },
      {
        name: 'contains now when the anchor is in the future',
        anchor: '2026-08-20T00:00:00.000Z',
        now: '2026-05-15T12:00:00.000Z',
        start: '2026-04-20T00:00:00.000Z',
        end: '2026-05-20T00:00:00.000Z',
      },
      {
        name: 'drops the time of day from the anchor',
        anchor: '2026-02-10T17:45:00.000Z',
        now: '2026-05-10T09:00:00.000Z',
        start: '2026-05-10T00:00:00.000Z',
        end: '2026-06-10T00:00:00.000Z',
      },
    ])('$name', ({ anchor, now, start, end }) => {
      const { windowStart, windowEnd } = resolveWindow(
        anchored,
        new Date(now),
        new Date(anchor)
      );
      expect(windowStart.toISOString()).toBe(start);
      expect(windowEnd.toISOString()).toBe(end);
    });

    it('uses the calendar month when the subject has no anchor', () => {
      const { windowStart, windowEnd } = resolveWindow(
        anchored,
        new Date('2026-05-15T12:00:00.000Z')
      );
      expect(windowStart.toISOString()).toBe('2026-05-01T00:00:00.000Z');
      expect(windowEnd.toISOString()).toBe('2026-06-01T00:00:00.000Z');
    });

    it('does not mutate the anchor argument', () => {
      const anchor = new Date('2026-02-10T17:45:00.000Z');
      resolveWindow(anchored, new Date('2026-05-15T12:00:00.000Z'), anchor);
      expect(anchor.toISOString()).toBe('2026-02-10T17:45:00.000Z');
    });
  });
});

describe('earliestWindowStart', () => {
  const now = new Date('2026-03-30T10:15:00.000Z');

  it.each<{ name: string; window: MeteringWindow; start: string }>([
    {
      name: 'starts a calendar window at its period start',
      window: { kind: 'calendar', period: 'monthly' },
      start: '2026-03-01T00:00:00.000Z',
    },
    {
      name: 'starts a sliding window one duration before the end of the current hour',
      window: { kind: 'sliding', durationMs: FIVE_HOURS_MS },
      start: '2026-03-30T06:00:00.000Z',
    },
    {
      name: 'starts a session window one duration before now',
      window: { kind: 'session', durationMs: FIVE_HOURS_MS },
      start: '2026-03-30T05:15:00.000Z',
    },
    {
      name: 'starts an anchored window one month before today at UTC midnight',
      window: { kind: 'anchored' },
      start: '2026-02-28T00:00:00.000Z',
    },
  ])('$name', ({ window, start }) => {
    expect(earliestWindowStart(window, now).toISOString()).toBe(start);
  });
});
