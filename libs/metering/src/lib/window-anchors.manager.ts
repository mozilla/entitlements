/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import type { WindowAnchorRow } from '@entitlements/shared/db/postgres';

import { SUBJECT_CHUNK_SIZE } from './metering.constants';
import type {
  MeterSubjectKey,
  SubjectsParams,
  WindowAnchorRecord,
} from './metering.types';
import { WindowAnchorsRepository } from './window-anchors.repository';
import { chunk } from './utils/chunk';
import { fromIsoDate } from './utils/fromIsoDate';

function toWindowAnchorRecord(row: WindowAnchorRow): WindowAnchorRecord {
  return {
    clientId: row.client_id,
    slug: row.slug,
    subject: row.subject,
    anchorDate: fromIsoDate(row.anchor_date),
    updatedAt: row.updated_at,
  };
}

@Injectable()
export class WindowAnchorsManager {
  constructor(
    private readonly windowAnchorsRepository: WindowAnchorsRepository
  ) {}

  async findAnchors(
    params: SubjectsParams
  ): Promise<Map<string, WindowAnchorRecord>> {
    const result = new Map<string, WindowAnchorRecord>();

    for (const subjects of chunk(params.subjects, SUBJECT_CHUNK_SIZE)) {
      const rows = await this.windowAnchorsRepository.findAnchors({
        clientId: params.clientId,
        slug: params.slug,
        subjects,
      });
      for (const row of rows) {
        result.set(row.subject, toWindowAnchorRecord(row));
      }
    }

    return result;
  }

  async findAnchor(key: MeterSubjectKey): Promise<WindowAnchorRecord | null> {
    const anchors = await this.findAnchors({
      clientId: key.clientId,
      slug: key.slug,
      subjects: [key.subject],
    });
    return anchors.get(key.subject) ?? null;
  }

  async setAnchor(
    key: MeterSubjectKey,
    anchorDate: Date
  ): Promise<WindowAnchorRecord> {
    return toWindowAnchorRecord(
      await this.windowAnchorsRepository.upsertAnchor(key, anchorDate)
    );
  }

  async deleteAnchor(key: MeterSubjectKey): Promise<boolean> {
    return this.windowAnchorsRepository.deleteAnchor(key);
  }
}
