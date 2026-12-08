/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Test } from '@nestjs/testing';

import {
  MeteringConfigurationManager,
  StrapiMeterFactory,
} from '@entitlements/shared/cms';
import { PostgresError } from '@entitlements/shared/db/postgres';

import {
  MeterNotConfiguredError,
  WindowAnchorNotFoundError,
  WindowAnchorNotSupportedError,
} from './metering.error';
import { WindowAnchorRecordFactory } from './metering.factories';
import { WindowAnchorsManager } from './window-anchors.manager';
import { WindowAnchorsService } from './window-anchors.service';

const KEY = { clientId: 'vpn', slug: 'tokens', subject: 'user-1' };

describe('WindowAnchorsService', () => {
  let service: WindowAnchorsService;
  let meteringConfigurationManager: jest.Mocked<
    Pick<MeteringConfigurationManager, 'getMeterBySlug'>
  >;
  let manager: jest.Mocked<
    Pick<WindowAnchorsManager, 'setAnchor' | 'findAnchor' | 'deleteAnchor'>
  >;

  const record = WindowAnchorRecordFactory({
    ...KEY,
    anchorDate: new Date('2026-02-10T00:00:00.000Z'),
    updatedAt: new Date('2026-05-15T12:00:00.000Z'),
  });

  beforeEach(async () => {
    meteringConfigurationManager = {
      getMeterBySlug: jest
        .fn()
        .mockResolvedValue(
          StrapiMeterFactory({ slug: 'tokens', window: { kind: 'anchored' } })
        ),
    };
    manager = {
      setAnchor: jest.fn().mockResolvedValue(record),
      findAnchor: jest.fn().mockResolvedValue(record),
      deleteAnchor: jest.fn().mockResolvedValue(true),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        WindowAnchorsService,
        {
          provide: MeteringConfigurationManager,
          useValue: meteringConfigurationManager,
        },
        { provide: WindowAnchorsManager, useValue: manager },
      ],
    }).compile();

    service = moduleRef.get(WindowAnchorsService);
  });

  describe('setAnchor', () => {
    it('stores the anchor date as UTC midnight for the subject and meter', async () => {
      await service.setAnchor(KEY, '2026-02-10');

      expect(manager.setAnchor).toHaveBeenCalledWith(
        KEY,
        new Date('2026-02-10T00:00:00.000Z')
      );
    });

    it('returns the stored anchor in API form', async () => {
      await expect(service.setAnchor(KEY, '2026-02-10')).resolves.toEqual({
        subject: 'user-1',
        slug: 'tokens',
        anchorDate: '2026-02-10',
        updatedAt: '2026-05-15T12:00:00.000Z',
      });
    });

    it('throws MeterNotConfiguredError and stores nothing for an unknown meter', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await expect(service.setAnchor(KEY, '2026-02-10')).rejects.toThrow(
        MeterNotConfiguredError
      );
      expect(manager.setAnchor).not.toHaveBeenCalled();
    });

    it('throws WindowAnchorNotSupportedError and stores nothing for a meter without anchored windows', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(
        StrapiMeterFactory({
          slug: 'tokens',
          window: { kind: 'calendar', period: 'monthly' },
        })
      );

      await expect(service.setAnchor(KEY, '2026-02-10')).rejects.toThrow(
        WindowAnchorNotSupportedError
      );
      expect(manager.setAnchor).not.toHaveBeenCalled();
    });

    it('propagates a manager failure', async () => {
      manager.setAnchor.mockRejectedValue(
        new PostgresError('upsertAnchor', new Error('timeout'))
      );

      await expect(service.setAnchor(KEY, '2026-02-10')).rejects.toThrow(
        PostgresError
      );
    });
  });

  describe('getAnchor', () => {
    it('returns the anchor in API form', async () => {
      await expect(service.getAnchor(KEY)).resolves.toEqual({
        subject: 'user-1',
        slug: 'tokens',
        anchorDate: '2026-02-10',
        updatedAt: '2026-05-15T12:00:00.000Z',
      });
    });

    it('looks up the anchor for the subject and meter', async () => {
      await service.getAnchor(KEY);

      expect(manager.findAnchor).toHaveBeenCalledWith(KEY);
    });

    it('throws WindowAnchorNotFoundError when the subject has no anchor', async () => {
      manager.findAnchor.mockResolvedValue(null);

      await expect(service.getAnchor(KEY)).rejects.toThrow(
        WindowAnchorNotFoundError
      );
    });

    it('throws MeterNotConfiguredError and reads no anchor for an unknown meter', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await expect(service.getAnchor(KEY)).rejects.toThrow(
        MeterNotConfiguredError
      );
      expect(manager.findAnchor).not.toHaveBeenCalled();
    });
  });

  describe('deleteAnchor', () => {
    it('deletes the existing anchor for the subject and meter', async () => {
      await service.deleteAnchor(KEY);

      expect(manager.deleteAnchor).toHaveBeenCalledWith(KEY);
    });

    it('throws WindowAnchorNotFoundError when the subject has no anchor', async () => {
      manager.deleteAnchor.mockResolvedValue(false);

      await expect(service.deleteAnchor(KEY)).rejects.toThrow(
        WindowAnchorNotFoundError
      );
    });

    it('propagates a manager failure', async () => {
      manager.deleteAnchor.mockRejectedValue(
        new PostgresError('deleteAnchor', new Error('timeout'))
      );

      await expect(service.deleteAnchor(KEY)).rejects.toThrow(PostgresError);
    });

    it('throws MeterNotConfiguredError and deletes nothing for an unknown meter', async () => {
      meteringConfigurationManager.getMeterBySlug.mockResolvedValue(null);

      await expect(service.deleteAnchor(KEY)).rejects.toThrow(
        MeterNotConfiguredError
      );
      expect(manager.deleteAnchor).not.toHaveBeenCalled();
    });
  });
});
