/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Injectable } from '@nestjs/common';

import {
  MeteringConfigurationManager,
  type StrapiMeter,
} from '@entitlements/shared/cms';

import {
  UsageGrantLifetimeNotSupportedError,
  UsageGrantNotFoundError,
} from './metering.error';
import { UsageGrantsManager } from './usage-grants.manager';
import type { UsageGrantRecord } from './usage-grants.repository';
import {
  type CreateUsageGrantRequest,
  type UsageGrant,
  type UsageGrantLifetime,
} from './usage-grants.schema';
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
    private readonly usageGrantsManager: UsageGrantsManager
  ) {}

  async createGrant(
    params: CreateUsageGrantParams,
    now: Date = new Date()
  ): Promise<UsageGrant> {
    const { request, grantedBy } = params;
    const meter = await requireMeterBySlug(
      this.meteringConfigurationManager,
      request.slug,
      grantedBy
    );
    const expiresAt = this.resolveExpiry(request.lifetime, meter, now);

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
    clientId: string,
    subject: string,
    slug?: string,
    now: Date = new Date()
  ): Promise<UsageGrant[]> {
    const records = await this.usageGrantsManager.listGrants(subject, slug);
    const slugs = [...new Set(records.map((record) => record.slug))];
    const authorized = await Promise.all(
      slugs.map((recordSlug) => this.isSlugAuthorized(clientId, recordSlug))
    );
    const authorizedSlugs = new Set(
      slugs.filter((_, index) => authorized[index])
    );
    return records
      .filter((record) => authorizedSlugs.has(record.slug))
      .map((record) => this.toUsageGrant(record, now));
  }

  async deleteGrant(clientId: string, id: string): Promise<void> {
    const record = await this.usageGrantsManager.getGrant(id);
    if (!(await this.isSlugAuthorized(clientId, record.slug))) {
      throw new UsageGrantNotFoundError(id);
    }
    await this.usageGrantsManager.deleteGrant(id);
  }

  private async isSlugAuthorized(
    clientId: string,
    slug: string
  ): Promise<boolean> {
    const meter = await this.meteringConfigurationManager.getMeterBySlug(slug);
    return meter !== null && isClientAuthorizedForMeter(meter, clientId);
  }

  private resolveExpiry(
    lifetime: UsageGrantLifetime,
    meter: StrapiMeter,
    now: Date
  ): Date | null {
    switch (lifetime.type) {
      case 'unending':
        return null;
      case 'currentWindow':
        if (meter.window.kind !== 'calendar') {
          throw new UsageGrantLifetimeNotSupportedError(
            meter.slug,
            lifetime.type,
            meter.window.kind
          );
        }
        return resolveWindow(meter.window, now).windowEnd;
      case 'expires':
        return new Date(lifetime.expiresAt);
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
