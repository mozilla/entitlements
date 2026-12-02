/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  MeteringConfigurationManager,
  type StrapiMeter,
} from '@entitlements/shared/cms';

import { MeterNotConfiguredError } from '../metering.error';
import { isClientAuthorizedForMeter } from './isClientAuthorizedForMeter';

export async function requireMeterBySlug(
  meteringConfigurationManager: Pick<
    MeteringConfigurationManager,
    'getMeterBySlug'
  >,
  slug: string,
  clientId: string
): Promise<StrapiMeter> {
  const meter = await meteringConfigurationManager.getMeterBySlug(slug);
  if (!meter || !isClientAuthorizedForMeter(meter, clientId)) {
    throw new MeterNotConfiguredError(slug);
  }
  return meter;
}
