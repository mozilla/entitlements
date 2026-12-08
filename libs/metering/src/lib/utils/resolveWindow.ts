/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type {
  MeteringCalendarPeriod,
  MeteringWindow,
} from '@entitlements/shared/cms';

import { HOUR_MS } from '../metering.constants';
import { addMonthsClamped } from './addMonthsClamped';
import { startOfUtcDay } from './usageBuckets';

export interface MeteringWindowBounds {
  windowStart: Date;
  windowEnd: Date;
}

export function resolveWindow(
  window: MeteringWindow,
  now: Date,
  sessionStartOrAnchorDate?: Date
): MeteringWindowBounds {
  switch (window.kind) {
    case 'calendar':
      return resolveCalendarWindow(window.period, now);
    case 'sliding':
      return resolveSlidingWindow(window.durationMs, now);
    case 'session':
      return resolveSessionWindow(
        window.durationMs,
        now,
        sessionStartOrAnchorDate
      );
    case 'anchored':
      return sessionStartOrAnchorDate
        ? resolveAnchoredWindow(now, sessionStartOrAnchorDate)
        : resolveMonthlyWindow(now);
  }
}

function resolveSlidingWindow(
  durationMs: number,
  now: Date
): MeteringWindowBounds {
  const windowEndMs = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS;
  return {
    windowStart: new Date(windowEndMs - durationMs),
    windowEnd: new Date(windowEndMs),
  };
}

export function isSessionOpen(
  sessionStart: Date | undefined,
  durationMs: number,
  now: Date
): sessionStart is Date {
  return (
    sessionStart !== undefined &&
    sessionStart.getTime() + durationMs > now.getTime()
  );
}

export function earliestWindowStart(window: MeteringWindow, now: Date): Date {
  switch (window.kind) {
    case 'session':
      return new Date(now.getTime() - window.durationMs);
    case 'anchored':
      return addMonthsClamped(startOfUtcDay(now), -1);
    case 'calendar':
    case 'sliding':
      return resolveWindow(window, now).windowStart;
  }
}

function resolveAnchoredWindow(now: Date, anchor: Date): MeteringWindowBounds {
  const anchorDay = startOfUtcDay(anchor);
  let months =
    (now.getUTCFullYear() - anchorDay.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    anchorDay.getUTCMonth();
  if (addMonthsClamped(anchorDay, months) > now) {
    months -= 1;
  }
  return {
    windowStart: addMonthsClamped(anchorDay, months),
    windowEnd: addMonthsClamped(anchorDay, months + 1),
  };
}

function resolveSessionWindow(
  durationMs: number,
  now: Date,
  sessionStart?: Date
): MeteringWindowBounds {
  const startMs = isSessionOpen(sessionStart, durationMs, now)
    ? sessionStart.getTime()
    : now.getTime();

  return {
    windowStart: new Date(startMs),
    windowEnd: new Date(startMs + durationMs),
  };
}

function resolveCalendarWindow(
  period: MeteringCalendarPeriod,
  now: Date
): MeteringWindowBounds {
  switch (period) {
    case 'daily':
      return resolveDailyWindow(now);
    case 'weekly':
      return resolveWeeklyWindow(now);
    case 'monthly':
      return resolveMonthlyWindow(now);
  }
}

function resolveDailyWindow(now: Date): MeteringWindowBounds {
  const windowStart = startOfUtcDay(now);
  const windowEnd = new Date(windowStart);
  windowEnd.setUTCDate(windowEnd.getUTCDate() + 1);
  return { windowStart, windowEnd };
}

function resolveWeeklyWindow(now: Date): MeteringWindowBounds {
  const dayOfWeek = now.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const windowStart = startOfUtcDay(now);
  windowStart.setUTCDate(windowStart.getUTCDate() - daysSinceMonday);
  const windowEnd = new Date(windowStart);
  windowEnd.setUTCDate(windowEnd.getUTCDate() + 7);
  return { windowStart, windowEnd };
}

function resolveMonthlyWindow(now: Date): MeteringWindowBounds {
  const windowStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  );
  const windowEnd = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
  );
  return { windowStart, windowEnd };
}
