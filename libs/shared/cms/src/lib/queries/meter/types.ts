/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export const METERING_CALENDAR_PERIODS = [
  'daily',
  'weekly',
  'monthly',
] as const;
export type MeteringCalendarPeriod = (typeof METERING_CALENDAR_PERIODS)[number];

export const METERING_WINDOW_KINDS = [
  'calendar',
  'sliding',
  'session',
  'anchored',
] as const;
export type MeteringWindowKind = (typeof METERING_WINDOW_KINDS)[number];

export const METERING_RETENTION_DAYS = 90;
export const METERING_MAX_WINDOW_DURATION_MINUTES =
  METERING_RETENTION_DAYS * 24 * 60;
export const METERING_SLIDING_WINDOW_STEP_MINUTES = 60;

export type MeteringWindow =
  | { kind: 'calendar'; period: MeteringCalendarPeriod }
  | { kind: 'sliding'; durationMs: number }
  | { kind: 'session'; durationMs: number }
  | { kind: 'anchored' };

export interface StrapiMeterWebhook {
  url: string;
  signingClientId: string;
}

export interface StrapiMeterAuthorizedClient {
  clientId: string;
}

interface StrapiMeterFields {
  slug: string;
  unit: string;
  limit: number;
  notificationThresholds: string | null;
  webhooks: StrapiMeterWebhook[];
  authorizedClients: StrapiMeterAuthorizedClient[];
}

export interface StrapiMeterRaw extends StrapiMeterFields {
  windowKind: MeteringWindowKind;
  windowPeriod: MeteringCalendarPeriod | null;
  windowDurationMinutes: number | null;
}

export interface StrapiMeter extends StrapiMeterFields {
  window: MeteringWindow;
}

export interface MeterBySlugResult {
  meters: StrapiMeterRaw[];
}

export type MeterBySlugVariables = {
  slug: string;
};
