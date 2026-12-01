/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { TimeoutError, withTimeout } from './withTimeout';

describe('withTimeout', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves with the value when the promise settles first', async () => {
    await expect(withTimeout(Promise.resolve('done'), 1_000)).resolves.toBe(
      'done'
    );
  });

  it('rejects with the original error when the promise rejects first', async () => {
    const failure = new Error('connection closed');

    await expect(withTimeout(Promise.reject(failure), 1_000)).rejects.toBe(
      failure
    );
  });

  it('rejects with a TimeoutError when the promise does not settle in time', async () => {
    const pending = withTimeout(new Promise<string>(() => undefined), 1_000);
    jest.advanceTimersByTime(1_000);

    await expect(pending).rejects.toThrow(TimeoutError);
  });

  it('clears its timer once the promise settles', async () => {
    await withTimeout(Promise.resolve('done'), 1_000);

    expect(jest.getTimerCount()).toBe(0);
  });
});
