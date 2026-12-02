/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isClientAuthorizedForMeter } from './isClientAuthorizedForMeter';

describe('isClientAuthorizedForMeter', () => {
  it('rejects every client when the meter lists no authorized clients', () => {
    expect(
      isClientAuthorizedForMeter({ authorizedClients: [] }, 'test-rp')
    ).toBe(false);
  });

  it('authorizes a client the meter lists', () => {
    expect(
      isClientAuthorizedForMeter(
        {
          authorizedClients: [
            { clientId: 'other-rp' },
            { clientId: 'test-rp' },
          ],
        },
        'test-rp'
      )
    ).toBe(true);
  });

  it('rejects a client the meter does not list', () => {
    expect(
      isClientAuthorizedForMeter(
        { authorizedClients: [{ clientId: 'other-rp' }] },
        'test-rp'
      )
    ).toBe(false);
  });
});
