/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export const EVENTS_TABLE = 'events';
export const EVENTS_BY_INGEST_TABLE = 'events_by_ingest';
export const EVENTS_INDEX_GRANULARITY = 4096;
export const NOTIFICATIONS_TABLE = 'notifications_sent';
export const SESSIONS_TABLE = 'sessions';
export const WATERMARKS_TABLE = 'sweep_watermarks';

export const SUBJECT_CHUNK_SIZE = 1_000;

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export const SESSION_EXPIRY_GRACE_MS = HOUR_MS;

export const MAX_TIMESTAMP_PAST_MS = 24 * 60 * 60 * 1000;
export const MAX_TIMESTAMP_FUTURE_MS = 5 * 60 * 1000;
export const MIN_DEDUPE_TTL_SECONDS =
  (MAX_TIMESTAMP_PAST_MS + MAX_TIMESTAMP_FUTURE_MS) / 1000;
export const EVENTS_BY_INGEST_RETENTION_MS = 3 * DAY_MS;
export const MAX_DEDUPE_TTL_SECONDS = EVENTS_BY_INGEST_RETENTION_MS / 1000;

export const CATCH_UP_SLICE_MS = 60 * 60 * 1000;
export const DEDUPE_REFILL_SLICE_MS = HOUR_MS;
export const SUBJECT_BOUND_SAMPLES = 10_000;
