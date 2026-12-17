/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import {
  MeteringConfigurationManager,
  type StrapiMeter,
} from '@entitlements/shared/cms';

import {
  ClientNotAuthorizedForMeterError,
  UsageGrantLifetimeNotSupportedError,
  UsageGrantNotFoundError,
} from './metering.error';
import type { MeterSubjectKey } from './metering.types';
import { UsageGrantsManager } from './usage-grants.manager';
import type { UsageGrantRecord } from './usage-grants.repository';
import {
  type CreateUsageGrantRequest,
  type UsageGrant,
  type UsageGrantLifetime,
} from './usage-grants.schema';
import { WindowAnchorsManager } from './window-anchors.manager';
import { isClientAuthorizedForMeter } from './utils/isClientAuthorizedForMeter';
import { isUsageGrantActive } from './utils/isUsageGrantActive';
import { requireMeterBySlug } from './utils/requireMeterBySlug';
import { resolveWindow } from './utils/resolveWindow';
import { toExpiresAtMs } from './utils/toExpiresAtMs';

export interface CreateUsageGrantParams {
  request: CreateUsageGrantRequest;
  grantedBy: string;
}

@Injectable()
export class UsageGrantsService {
  constructor(
    private readonly meteringConfigurationManager: MeteringConfigurationManager,
    private readonly usageGrantsManager: UsageGrantsManager,
    private readonly windowAnchorsManager: WindowAnchorsManager
  ) {}

  async createGrant(
    params: CreateUsageGrantParams,
    now: Date = new Date()
  ): Promise<UsageGrant> {
    const { request, grantedBy } = params;
    const meter = await requireMeterBySlug(
      this.meteringConfigurationManager,
      request.slug
    );
    if (!isClientAuthorizedForMeter(meter, grantedBy)) {
      throw new ClientNotAuthorizedForMeterError(request.slug, grantedBy);
    }
    const expiresAt = await this.resolveExpiry(
      request.lifetime,
      meter,
      { clientId: grantedBy, slug: request.slug, subject: request.subject },
      now
    );

    const record = await this.usageGrantsManager.createGrant({
      subject: request.subject,
      slug: request.slug,
      amount: request.amount,
      grantedBy,
      reason: request.reason,
      expiresAt,
    });

    return this.toUsageGrant(record, now);
  }

  async listGrants(
    subject: string,
    slug?: string,
    now: Date = new Date()
  ): Promise<UsageGrant[]> {
    const records = await this.usageGrantsManager.listGrants(subject, slug);
    return records.map((record) => this.toUsageGrant(record, now));
  }

  async deleteGrant(clientId: string, id: string): Promise<void> {
    const record = await this.usageGrantsManager.getGrant(id);
    const meter = await this.meteringConfigurationManager.getMeterBySlug(
      record.slug
    );
    if (!meter) {
      throw new UsageGrantNotFoundError(id);
    }
    if (!isClientAuthorizedForMeter(meter, clientId)) {
      throw new ClientNotAuthorizedForMeterError(record.slug, clientId);
    }
    await this.usageGrantsManager.deleteGrant(id);
  }

  private async resolveExpiry(
    lifetime: UsageGrantLifetime,
    meter: StrapiMeter,
    key: MeterSubjectKey,
    now: Date
  ): Promise<Date | null> {
    switch (lifetime.type) {
      case 'unending':
        return null;
      case 'currentWindow':
        return this.resolveCurrentWindowEnd(meter, key, now);
      case 'expires':
        return new Date(lifetime.expiresAt);
    }
  }

  private async resolveCurrentWindowEnd(
    meter: StrapiMeter,
    key: MeterSubjectKey,
    now: Date
  ): Promise<Date> {
    switch (meter.window.kind) {
      case 'calendar':
        return resolveWindow(meter.window, now).windowEnd;
      case 'anchored': {
        const anchor = await this.windowAnchorsManager.findAnchor(key);
        return resolveWindow(meter.window, now, anchor?.anchorDate).windowEnd;
      }
      case 'sliding':
      case 'session':
        throw new UsageGrantLifetimeNotSupportedError(
          meter.slug,
          'currentWindow',
          meter.window.kind
        );
    }
  }

  private toUsageGrant(record: UsageGrantRecord, now: Date): UsageGrant {
    return {
      id: record.id,
      subject: record.subject,
      slug: record.slug,
      amount: record.amount,
      grantedBy: record.grantedBy,
      reason: record.reason,
      createdAt: record.createdAt.toDate().toISOString(),
      expiresAt: record.expiresAt
        ? record.expiresAt.toDate().toISOString()
        : null,
      active: isUsageGrantActive(toExpiresAtMs(record.expiresAt), now),
    };
  }
}
