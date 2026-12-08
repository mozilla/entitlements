/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import {
  PostgresDatabaseClient,
  PostgresError,
  type PostgresDatabase,
  type WindowAnchorRow,
} from '@entitlements/shared/db/postgres';

import type { MeterSubjectKey, SubjectsParams } from './metering.types';
import { toError } from './utils/toError';
import { dayOf } from './utils/usageBuckets';

@Injectable()
export class WindowAnchorsRepository {
  constructor(
    @Inject(PostgresDatabaseClient) private readonly db: PostgresDatabase
  ) {}

  async findAnchors(params: SubjectsParams): Promise<WindowAnchorRow[]> {
    try {
      return await this.db
        .selectFrom('window_anchors')
        .selectAll()
        .where('client_id', '=', params.clientId)
        .where('slug', '=', params.slug)
        .where('subject', 'in', params.subjects)
        .execute();
    } catch (err) {
      throw new PostgresError('findAnchors', toError(err));
    }
  }

  async upsertAnchor(
    key: MeterSubjectKey,
    anchorDate: Date
  ): Promise<WindowAnchorRow> {
    try {
      return await this.db
        .insertInto('window_anchors')
        .values({
          client_id: key.clientId,
          slug: key.slug,
          subject: key.subject,
          anchor_date: dayOf(anchorDate),
        })
        .onConflict((conflict) =>
          conflict.columns(['client_id', 'slug', 'subject']).doUpdateSet({
            anchor_date: dayOf(anchorDate),
            updated_at: sql<Date>`now()`,
          })
        )
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (err) {
      throw new PostgresError('upsertAnchor', toError(err));
    }
  }

  async deleteAnchor(key: MeterSubjectKey): Promise<boolean> {
    try {
      const result = await this.db
        .deleteFrom('window_anchors')
        .where('client_id', '=', key.clientId)
        .where('slug', '=', key.slug)
        .where('subject', '=', key.subject)
        .executeTakeFirst();
      return Number(result.numDeletedRows) > 0;
    } catch (err) {
      throw new PostgresError('deleteAnchor', toError(err));
    }
  }
}
