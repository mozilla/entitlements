/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Test } from '@nestjs/testing';

import { PostgresError } from '@entitlements/shared/db/postgres';
import type { WindowAnchorRow } from '@entitlements/shared/db/postgres';

import { SUBJECT_CHUNK_SIZE } from './metering.constants';
import { WindowAnchorsManager } from './window-anchors.manager';
import { WindowAnchorsRepository } from './window-anchors.repository';

const METER = { clientId: 'vpn', slug: 'tokens' };
const KEY = { ...METER, subject: 'user-1' };
const UPDATED_AT = new Date('2026-05-01T09:30:00.000Z');

describe('WindowAnchorsManager', () => {
  let manager: WindowAnchorsManager;
  let repository: jest.Mocked<
    Pick<
      WindowAnchorsRepository,
      'findAnchors' | 'upsertAnchor' | 'deleteAnchor'
    >
  >;

  const row: WindowAnchorRow = {
    client_id: 'vpn',
    slug: 'tokens',
    subject: 'user-1',
    anchor_date: '2026-02-10',
    updated_at: UPDATED_AT,
  };

  beforeEach(async () => {
    repository = {
      findAnchors: jest.fn().mockResolvedValue([]),
      upsertAnchor: jest.fn().mockResolvedValue(row),
      deleteAnchor: jest.fn().mockResolvedValue(true),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        WindowAnchorsManager,
        { provide: WindowAnchorsRepository, useValue: repository },
      ],
    }).compile();

    manager = moduleRef.get(WindowAnchorsManager);
  });

  describe('findAnchors', () => {
    it('maps rows to records keyed by subject, with the anchor date at UTC midnight', async () => {
      repository.findAnchors.mockResolvedValue([row]);

      const anchors = await manager.findAnchors({
        ...METER,
        subjects: ['user-1'],
      });

      expect(anchors.get('user-1')).toEqual({
        ...KEY,
        anchorDate: new Date('2026-02-10T00:00:00.000Z'),
        updatedAt: UPDATED_AT,
      });
    });

    it('reads the anchors of the given meter', async () => {
      await manager.findAnchors({ ...METER, subjects: ['user-1'] });

      expect(repository.findAnchors).toHaveBeenCalledWith({
        ...METER,
        subjects: ['user-1'],
      });
    });

    it('queries subjects in chunks', async () => {
      const subjects = Array.from(
        { length: SUBJECT_CHUNK_SIZE + 1 },
        (_, index) => `user-${index}`
      );

      await manager.findAnchors({ ...METER, subjects });

      expect(repository.findAnchors).toHaveBeenCalledTimes(2);
    });

    it('propagates a repository failure', async () => {
      repository.findAnchors.mockRejectedValue(
        new PostgresError('findAnchors', new Error('timeout'))
      );

      await expect(
        manager.findAnchors({ ...METER, subjects: ['user-1'] })
      ).rejects.toThrow(PostgresError);
    });
  });

  describe('findAnchor', () => {
    it('returns the subject’s stored anchor', async () => {
      repository.findAnchors.mockResolvedValue([row]);

      await expect(manager.findAnchor(KEY)).resolves.toEqual({
        ...KEY,
        anchorDate: new Date('2026-02-10T00:00:00.000Z'),
        updatedAt: UPDATED_AT,
      });
    });

    it('returns null when the subject has no anchor', async () => {
      await expect(manager.findAnchor(KEY)).resolves.toBeNull();
    });

    it('propagates a repository failure', async () => {
      repository.findAnchors.mockRejectedValue(
        new PostgresError('findAnchors', new Error('timeout'))
      );

      await expect(manager.findAnchor(KEY)).rejects.toThrow(PostgresError);
    });
  });

  describe('setAnchor', () => {
    const ANCHOR_DATE = new Date('2026-02-10T17:45:00.000Z');

    it('stores the anchor for the subject and meter', async () => {
      await manager.setAnchor(KEY, ANCHOR_DATE);

      expect(repository.upsertAnchor).toHaveBeenCalledWith(KEY, ANCHOR_DATE);
    });

    it('returns the stored record', async () => {
      await expect(manager.setAnchor(KEY, ANCHOR_DATE)).resolves.toEqual({
        ...KEY,
        anchorDate: new Date('2026-02-10T00:00:00.000Z'),
        updatedAt: UPDATED_AT,
      });
    });

    it('propagates a repository failure', async () => {
      repository.upsertAnchor.mockRejectedValue(
        new PostgresError('upsertAnchor', new Error('timeout'))
      );

      await expect(manager.setAnchor(KEY, ANCHOR_DATE)).rejects.toThrow(
        PostgresError
      );
    });
  });

  describe('deleteAnchor', () => {
    it('reports that the anchor was deleted', async () => {
      await expect(manager.deleteAnchor(KEY)).resolves.toBe(true);
      expect(repository.deleteAnchor).toHaveBeenCalledWith(KEY);
    });

    it('reports when the subject had no anchor to delete', async () => {
      repository.deleteAnchor.mockResolvedValue(false);

      await expect(manager.deleteAnchor(KEY)).resolves.toBe(false);
    });

    it('propagates a repository failure', async () => {
      repository.deleteAnchor.mockRejectedValue(
        new PostgresError('deleteAnchor', new Error('timeout'))
      );

      await expect(manager.deleteAnchor(KEY)).rejects.toThrow(PostgresError);
    });
  });
});
