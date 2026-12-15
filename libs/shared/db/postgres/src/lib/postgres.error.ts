/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BaseError } from '@entitlements/shared/error';

export class PostgresError extends BaseError {
  constructor(operation: string, cause: Error) {
    super('Postgres request failed', { info: { operation }, cause });
    this.name = 'PostgresError';
  }
}
