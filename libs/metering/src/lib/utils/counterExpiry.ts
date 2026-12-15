/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MeteringWindow } from '@entitlements/shared/cms';

import {
  DAY_MS,
  HOUR_MS,
  SESSION_EXPIRY_GRACE_MS,
} from '../metering.constants';
import { startOfNextUtcMonth, startOfUtcDay } from './usageBuckets';

/** How long a calendar window can still read a month's day counters after that month ends. */
const LONGEST_CALENDAR_OVERLAP_MS = 8 * DAY_MS;
/** How long an anchored window can still read a month's day counters after that month ends. */
const LONGEST_ANCHORED_OVERLAP_MS = 32 * DAY_MS;

function toSeconds(timeMs: number): number {
  return Math.ceil(timeMs / 1000);
}

export function dayCountersExpireAt(
  time: Date,
  window: Exclude<MeteringWindow, { kind: 'session' }>
): number {
  const monthEndMs = startOfNextUtcMonth(time).getTime();
  return toSeconds(monthEndMs + keepCountersForMs(window));
}

function keepCountersForMs(
  window: Exclude<MeteringWindow, { kind: 'session' }>
): number {
  switch (window.kind) {
    case 'sliding':
      return window.durationMs + DAY_MS;
    case 'anchored':
      return LONGEST_ANCHORED_OVERLAP_MS;
    case 'calendar':
      return LONGEST_CALENDAR_OVERLAP_MS;
  }
}

export function hourCountersExpireAt(time: Date, durationMs: number): number {
  const dayEndMs = startOfUtcDay(time).getTime() + DAY_MS;
  return toSeconds(dayEndMs + durationMs + HOUR_MS);
}

export function activeSubjectsExpireAt(time: Date): number {
  return toSeconds(startOfUtcDay(time).getTime() + 2 * DAY_MS);
}

export function sessionExpireAt(
  sessionStart: Date,
  durationMs: number
): number {
  return toSeconds(
    sessionStart.getTime() + durationMs + SESSION_EXPIRY_GRACE_MS
  );
}
