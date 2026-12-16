/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PostgresDatabase } from '@entitlements/shared/db/postgres';
import {
  integrationPostgresDatabase,
  truncatePostgresTables,
} from '@entitlements/shared/db/postgres/testing';

import { SUBJECT_CHUNK_SIZE } from './metering.constants';
import { WindowAnchorsManager } from './window-anchors.manager';
import { WindowAnchorsRepository } from './window-anchors.repository';

const CLIENT_ID = 'vpn';
const SLUG = 'tokens';
const OTHER_SLUG = 'requests';
const KEY = { clientId: CLIENT_ID, slug: SLUG, subject: 'user-1' };
const ANCHOR = new Date('2026-02-10T00:00:00.000Z');

describe('WindowAnchorsManager against a real Postgres', () => {
  let db: PostgresDatabase;
  let manager: WindowAnchorsManager;

  beforeAll(() => {
    db = integrationPostgresDatabase();
    manager = new WindowAnchorsManager(new WindowAnchorsRepository(db));
  });

  afterAll(async () => {
    await db.destroy();
  });

  beforeEach(async () => {
    await truncatePostgresTables(db);
  });

  it('reads back the anchor record that setAnchor returns', async () => {
    const stored = await manager.setAnchor(KEY, ANCHOR);

    await expect(manager.findAnchor(KEY)).resolves.toEqual(stored);
  });

  it('stores the anchor date at UTC midnight', async () => {
    const stored = await manager.setAnchor(
      KEY,
      new Date('2026-02-10T23:30:00.000Z')
    );

    expect(stored.anchorDate).toEqual(ANCHOR);
  });

  it('replaces the anchor when it is set again', async () => {
    await manager.setAnchor(KEY, ANCHOR);
    await manager.setAnchor(KEY, new Date('2026-03-20T00:00:00.000Z'));

    const anchor = await manager.findAnchor(KEY);

    expect(anchor?.anchorDate).toEqual(new Date('2026-03-20T00:00:00.000Z'));
  });

  it('moves the update time forward when the anchor is set again', async () => {
    const first = await manager.setAnchor(KEY, ANCHOR);
    const second = await manager.setAnchor(
      KEY,
      new Date('2026-03-20T00:00:00.000Z')
    );

    expect(second.updatedAt.getTime()).toBeGreaterThanOrEqual(
      first.updatedAt.getTime()
    );
  });

  it('deletes the anchor and reports that it did', async () => {
    await manager.setAnchor(KEY, ANCHOR);

    await expect(manager.deleteAnchor(KEY)).resolves.toBe(true);
    await expect(manager.findAnchor(KEY)).resolves.toBeNull();
  });

  it('reports that there was nothing to delete when the subject has no anchor', async () => {
    await expect(manager.deleteAnchor(KEY)).resolves.toBe(false);
  });

  it('leaves other subjects’ anchors in place when one is deleted', async () => {
    await manager.setAnchor(KEY, ANCHOR);
    await manager.setAnchor({ ...KEY, subject: 'user-2' }, ANCHOR);
    await manager.deleteAnchor(KEY);

    await expect(
      manager.findAnchor({ ...KEY, subject: 'user-2' })
    ).resolves.not.toBeNull();
  });

  it('keeps anchors separate per metering client', async () => {
    await manager.setAnchor({ ...KEY, clientId: 'relay' }, ANCHOR);

    await expect(manager.findAnchor(KEY)).resolves.toBeNull();
  });

  it('keeps anchors separate per meter', async () => {
    await manager.setAnchor({ ...KEY, slug: OTHER_SLUG }, ANCHOR);

    await expect(manager.findAnchor(KEY)).resolves.toBeNull();
  });

  it('finds the anchors of many subjects across chunks', async () => {
    const subjects = Array.from(
      { length: SUBJECT_CHUNK_SIZE + 1 },
      (_, index) => `user-${index}`
    );
    await manager.setAnchor({ ...KEY, subject: 'user-0' }, ANCHOR);
    await manager.setAnchor(
      { ...KEY, subject: `user-${SUBJECT_CHUNK_SIZE}` },
      ANCHOR
    );

    const anchors = await manager.findAnchors({
      clientId: CLIENT_ID,
      slug: SLUG,
      subjects,
    });

    expect([...anchors.keys()].sort()).toEqual([
      'user-0',
      `user-${SUBJECT_CHUNK_SIZE}`,
    ]);
  });
});
