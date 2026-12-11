/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { StrapiMeter } from '@entitlements/shared/cms';

export function isClientAuthorizedForMeter(
  meter: Pick<StrapiMeter, 'authorizedClients'>,
  clientId: string
): boolean {
  return meter.authorizedClients.some(
    (authorizedClient) => authorizedClient.clientId === clientId
  );
}
