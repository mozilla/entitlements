/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod';

import { meterSlugSchema, subjectSchema } from './metering.schema';

export const windowAnchorParamsSchema = z.object({
  subject: subjectSchema.describe('Subject whose window anchor is managed'),
  slug: meterSlugSchema.describe('Anchored meter the window anchor applies to'),
});

export type WindowAnchorParams = z.infer<typeof windowAnchorParamsSchema>;

export const setWindowAnchorRequestSchema = z.object({
  anchorDate: z.iso
    .date()
    .refine((date) => date >= '1900-01-01' && date <= '2299-12-31', {
      message: 'anchorDate must be between 1900-01-01 and 2299-12-31',
    })
    .describe(
      'UTC date (YYYY-MM-DD) the subject’s monthly window rolls over on. Applies from the window that contains now.'
    ),
});

export type SetWindowAnchorRequest = z.infer<
  typeof setWindowAnchorRequestSchema
>;

export const windowAnchorSchema = z.object({
  subject: subjectSchema.describe('Subject the anchor belongs to'),
  slug: meterSlugSchema.describe('Anchored meter the anchor applies to'),
  anchorDate: z.iso
    .date()
    .describe('UTC date the subject’s anchored windows roll over on'),
  updatedAt: z.iso
    .datetime({ offset: true })
    .describe('ISO 8601 time the anchor was last set'),
});

export type WindowAnchor = z.infer<typeof windowAnchorSchema>;
