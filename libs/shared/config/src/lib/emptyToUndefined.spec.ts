/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { TransformationType } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';

import { emptyToUndefined } from './emptyToUndefined';

function params(value: unknown): TransformFnParams {
  return {
    value,
    key: 'sslCa',
    obj: {},
    type: TransformationType.PLAIN_TO_CLASS,
    options: {},
  };
}

describe('emptyToUndefined', () => {
  it('turns an empty string into undefined', () => {
    expect(emptyToUndefined(params(''))).toBeUndefined();
  });

  it('leaves a non-empty string unchanged', () => {
    expect(emptyToUndefined(params('ca-cert'))).toBe('ca-cert');
  });
});
