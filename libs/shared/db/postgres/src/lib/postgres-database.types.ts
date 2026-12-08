/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ColumnType, Kysely, Selectable } from 'kysely';

type UpdatedTimestamp = ColumnType<Date, Date | undefined, Date>;

export interface WindowAnchorsTable {
  client_id: string;
  slug: string;
  subject: string;
  anchor_date: string;
  updated_at: UpdatedTimestamp;
}

export interface PostgresDatabaseSchema {
  window_anchors: WindowAnchorsTable;
}

export type PostgresDatabase = Kysely<PostgresDatabaseSchema>;

export type WindowAnchorRow = Selectable<WindowAnchorsTable>;
