/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import { MeteringConfigurationManager } from '@entitlements/shared/cms';

import {
  WindowAnchorNotFoundError,
  WindowAnchorNotSupportedError,
} from './metering.error';
import type { MeterSubjectKey, WindowAnchorRecord } from './metering.types';
import { WindowAnchorsManager } from './window-anchors.manager';
import type { WindowAnchor } from './window-anchors.schema';
import { fromIsoDate } from './utils/fromIsoDate';
import { requireMeterBySlug } from './utils/requireMeterBySlug';
import { dayOf } from './utils/usageBuckets';

@Injectable()
export class WindowAnchorsService {
  constructor(
    private readonly meteringConfigurationManager: MeteringConfigurationManager,
    private readonly windowAnchorsManager: WindowAnchorsManager
  ) {}

  async setAnchor(
    key: MeterSubjectKey,
    anchorDate: string
  ): Promise<WindowAnchor> {
    const meter = await requireMeterBySlug(
      this.meteringConfigurationManager,
      key.slug
    );
    if (meter.window.kind !== 'anchored') {
      throw new WindowAnchorNotSupportedError(key.slug, meter.window.kind);
    }
    const record = await this.windowAnchorsManager.setAnchor(
      key,
      fromIsoDate(anchorDate)
    );
    return this.toWindowAnchor(record);
  }

  async getAnchor(key: MeterSubjectKey): Promise<WindowAnchor> {
    await requireMeterBySlug(this.meteringConfigurationManager, key.slug);
    const anchor = await this.windowAnchorsManager.findAnchor(key);
    if (!anchor) {
      throw new WindowAnchorNotFoundError(key.slug);
    }
    return this.toWindowAnchor(anchor);
  }

  async deleteAnchor(key: MeterSubjectKey): Promise<void> {
    await requireMeterBySlug(this.meteringConfigurationManager, key.slug);
    if (!(await this.windowAnchorsManager.deleteAnchor(key))) {
      throw new WindowAnchorNotFoundError(key.slug);
    }
  }

  private toWindowAnchor(record: WindowAnchorRecord): WindowAnchor {
    return {
      subject: record.subject,
      slug: record.slug,
      anchorDate: dayOf(record.anchorDate),
      updatedAt: record.updatedAt.toISOString(),
    };
  }
}
