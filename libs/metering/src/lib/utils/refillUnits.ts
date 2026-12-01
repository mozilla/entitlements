/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod';

import type { MeteringWindow } from '@entitlements/shared/cms';

import { meteringWindowSchema } from '../metering.schema';
import type { MeterKey } from '../metering.types';

export const refillUnitSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('counters'),
    clientId: z.string(),
    slug: z.string(),
    window: meteringWindowSchema,
    subjectFrom: z.string().nullable(),
    subjectTo: z.string().nullable(),
  }),
  z.object({
    kind: z.literal('sessions'),
    clientId: z.string(),
    slug: z.string(),
    durationMs: z.number(),
  }),
  z.object({
    kind: z.literal('dedupe'),
    fromMs: z.number(),
    toMs: z.number().nullable(),
  }),
]);

export type RefillUnit = z.infer<typeof refillUnitSchema>;

export const refillContextSchema = z.object({
  nowMs: z.number(),
  touchedSinceMs: z.number().nullable(),
});

export type RefillContext = z.infer<typeof refillContextSchema>;

export const refillModeSchema = z.enum(['refill', 'repair']);

export type RefillMode = z.infer<typeof refillModeSchema>;

export const refillProgressSchema = z.object({
  id: z.string(),
  mode: refillModeSchema,
  runId: z.string(),
  startedAtMs: z.number(),
  touchedSinceMs: z.number().nullable(),
  dedupeSinceMs: z.number(),
  subjectBounds: z.record(z.string(), z.array(z.string())),
  finishedUnits: z.array(z.string()),
});

export type RefillProgress = z.infer<typeof refillProgressSchema>;

export function refillUnitId(unit: RefillUnit): string {
  switch (unit.kind) {
    case 'counters':
      return `counters:${JSON.stringify([unit.clientId, unit.slug, unit.subjectFrom])}`;
    case 'sessions':
      return `sessions:${JSON.stringify([unit.clientId, unit.slug])}`;
    case 'dedupe':
      return `dedupe:${unit.fromMs}`;
  }
}

export function meterBoundsKey(meter: MeterKey): string {
  return JSON.stringify([meter.clientId, meter.slug]);
}

export function unitCount(
  estimatedRows: number,
  rowsPerUnit: number,
  maxUnits: number
): number {
  return Math.min(
    maxUnits,
    Math.max(1, Math.ceil(estimatedRows / rowsPerUnit))
  );
}

export function splitSubjectBounds(
  sortedSamples: string[],
  units: number
): string[] {
  const bounds: string[] = [];
  for (let unit = 1; unit < units; unit += 1) {
    const bound =
      sortedSamples[Math.floor((unit * sortedSamples.length) / units)];
    if (bound !== undefined && bound !== bounds.at(-1)) {
      bounds.push(bound);
    }
  }
  return bounds;
}

export function counterUnits(
  meter: MeterKey & { window: MeteringWindow },
  bounds: string[]
): RefillUnit[] {
  const edges: Array<string | null> = [null, ...bounds, null];
  return edges.slice(0, -1).map((subjectFrom, index) => ({
    kind: 'counters',
    clientId: meter.clientId,
    slug: meter.slug,
    window: meter.window,
    subjectFrom,
    subjectTo: edges[index + 1] ?? null,
  }));
}

export function dedupeUnits(
  sinceMs: number,
  nowMs: number,
  sliceMs: number
): RefillUnit[] {
  const units: RefillUnit[] = [];
  for (let fromMs = sinceMs; fromMs < nowMs; fromMs += sliceMs) {
    const toMs = fromMs + sliceMs;
    units.push({ kind: 'dedupe', fromMs, toMs: toMs >= nowMs ? null : toMs });
  }
  return units.length > 0
    ? units
    : [{ kind: 'dedupe', fromMs: sinceMs, toMs: null }];
}
