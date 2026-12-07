/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  activeSubjectsKey,
  dedupeKey,
  isDedupeStoredValue,
  legacyDedupeKey,
} from './redisKeys';

describe('dedupeKey', () => {
  it('hashes the client id and event id hash into 11 base64url characters', () => {
    expect(dedupeKey('vpn', '1234')).toBe('d:DmTi7xC5Qi8');
  });

  it('produces different keys for the same event id hash under two clients', () => {
    expect(dedupeKey('vpn', '1234')).not.toBe(dedupeKey('relay', '1234'));
  });

  it('does not let a separator in the client id collide with another key', () => {
    expect(dedupeKey('a:1', '2')).not.toBe(dedupeKey('a', '1:2'));
  });
});

describe('legacyDedupeKey', () => {
  it('keeps the client id and event id hash in a JSON array', () => {
    expect(legacyDedupeKey('vpn', '1234')).toBe('dedupe:["vpn","1234"]');
  });
});

describe('activeSubjectsKey', () => {
  it('keeps the client id, slug, and day in a JSON array', () => {
    expect(
      activeSubjectsKey({ clientId: 'vpn', slug: 'bandwidth' }, '2026-12-01')
    ).toBe('active-subjects:["vpn","bandwidth","2026-12-01"]');
  });
});

describe('isDedupeStoredValue', () => {
  it.each(['stored', '1'])('treats %s as stored', (value) => {
    expect(isDedupeStoredValue(value)).toBe(true);
  });

  it.each(['0', 'claimed', null])('does not treat %s as stored', (value) => {
    expect(isDedupeStoredValue(value)).toBe(false);
  });
});
